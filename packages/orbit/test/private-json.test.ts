import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { writePrivateJson } from "../src/lib/private-json.ts";

let root: string;
let home: string;
let file: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "orbit-private-json-"));
  home = join(root, "state");
  mkdirSync(home);
  file = join(home, "state.json");
  writeFileSync(file, "old");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function candidate() {
  const name = readdirSync(home).find((name) => name.endsWith(".tmp"));
  if (!name) throw new Error("Missing candidate");
  return join(home, name);
}

it("publishes private JSON without claiming an existing PID-named temporary file", () => {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, "stale");
  chmodSync(tmp, 0o666);
  writePrivateJson(file, { fixture: true });
  expect(readFileSync(file, "utf8")).toBe('{\n  "fixture": true\n}\n');
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(readFileSync(tmp, "utf8")).toBe("stale");
  expect(statSync(tmp).mode & 0o777).toBe(0o666);
  writePrivateJson(file, { fixture: false }, 0);
  expect(readFileSync(file, "utf8")).toBe('{"fixture":false}\n');
  expect(statSync(file).mode & 0o777).toBe(0o600);
});

it.each([true, false])("keeps replacement directory entries on callback failure=%s", (fail) => {
  const original = join(root, "original");
  const replace = () => {
    const tmp = candidate();
    renameSync(home, original);
    mkdirSync(home);
    writeFileSync(tmp, "unrelated candidate");
    writeFileSync(file, "unrelated destination");
    if (fail) throw new Error("preparation failed");
  };
  expect(() => writePrivateJson(file, {}, 2, replace)).toThrow(
    fail ? "preparation failed" : "changed before publication",
  );
  expect(readFileSync(candidate(), "utf8")).toBe("unrelated candidate");
  expect(readFileSync(file, "utf8")).toBe("unrelated destination");
  expect(readFileSync(join(original, "state.json"), "utf8")).toBe("old");
  if (existsSync("/proc/self/fd")) expect(readdirSync(original)).toEqual(["state.json"]);
});

it("never renames or removes another file installed at the candidate path", () => {
  const replace = () => {
    const tmp = candidate();
    unlinkSync(tmp);
    writeFileSync(tmp, "unrelated");
  };
  expect(() => writePrivateJson(file, {}, 2, replace)).toThrow("changed before publication");
  expect(readFileSync(candidate(), "utf8")).toBe("unrelated");
  expect(readFileSync(file, "utf8")).toBe("old");
});

it("preserves a newer target published during the callback", () => {
  const newer = () => writePrivateJson(file, "newer");
  expect(() => writePrivateJson(file, {}, 2, newer)).toThrow("changed before publication");
  expect(readdirSync(home)).toEqual(["state.json"]);
  expect(JSON.parse(readFileSync(file, "utf8"))).toBe("newer");
});

it("allows a stable directory alias and replaces the final link without writing through it", () => {
  const alias = join(root, "alias");
  symlinkSync(home, alias);
  symlinkSync(file, join(home, "link"));
  writePrivateJson(join(alias, "link"), "new", 2, () => {
    unlinkSync(alias);
    symlinkSync(home, alias);
  });
  expect(readFileSync(file, "utf8")).toBe("old");
  expect(JSON.parse(readFileSync(join(home, "link"), "utf8"))).toBe("new");
});
