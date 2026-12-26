import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import { cacheWorkerFile } from "../src/cluster/tunnel.ts";

const payload = "synthetic worker";
const hash = createHash("sha256").update(payload).digest("hex");
let root: string;
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function fixture(kind: "worker.mjs" | "node" = "worker.mjs") {
  root = mkdtempSync(join(tmpdir(), "orbit-worker-cache-"));
  const home = join(root, "remote home");
  const cache = join(home, ".cache/orbit/worker");
  const name = `${hash}-${kind}`;
  const target = join(cache, name);
  const source = join(root, "source");
  mkdirSync(home);
  writeFileSync(source, payload);
  // Only the SSH transport is a double. Run the cache commands in an isolated local shell.
  writeFileSync(
    join(root, "ssh"),
    `#!/bin/sh
set -eu
cd "$FIXTURE"
for cmd do :; done
exec /bin/sh -c "$cmd"
`,
    { mode: 0o700 },
  );
  vi.stubEnv("HOME", home);
  vi.stubEnv("FIXTURE", root);
  vi.stubEnv("PATH", `${root}:/usr/bin:/bin`);
  return { home, cache, name, target, put: () => cacheWorkerFile("fixture", source, kind) };
}

it.each(["node", "worker.mjs"] as const)("publishes and reuses one complete %s", async (kind) => {
  const { cache, name, target, put } = fixture(kind);
  const expected = `"$HOME/.cache/orbit/worker"/${name}`;
  expect(await Promise.all([put(), put(), put()])).toEqual([expected, expected, expected]);
  const initial = statSync(target);
  expect(initial.mode & 0o777).toBe(0o700);
  expect(await put()).toBe(expected);
  expect(statSync(target).ino).toBe(initial.ino);
  if (kind === "node") chmodSync(target, 0o600);
  else writeFileSync(target, "partial");
  await put();
  expect(readFileSync(target, "utf8")).toBe(payload);
  expect(statSync(target).mode & 0o777).toBe(0o700);
  expect(readdirSync(cache)).toEqual([name]);
});

it.each(["directory", "linked directory", "linked file", "pipe"])(
  "leaves a conflicting %s alone across retries",
  async (kind) => {
    const { cache, name, target, put } = fixture();
    const other = join(root, "other");
    mkdirSync(cache, { recursive: true });
    mkdirSync(other);
    writeFileSync(join(other, "keep"), payload);
    if (kind === "directory") mkdirSync(target);
    if (kind === "linked directory") symlinkSync(other, target);
    if (kind === "linked file") symlinkSync(join(other, "keep"), target);
    if (kind === "pipe") await promisify(execFile)("mkfifo", [target]);
    for (let i = 0; i < 2; i++) await expect(put()).rejects.toThrow(name);
    if (kind === "directory") expect(readdirSync(target)).toEqual([]);
    expect(readdirSync(cache)).toEqual([name]);
    expect(readdirSync(other)).toEqual(["keep"]);
    expect(readFileSync(join(other, "keep"), "utf8")).toBe(payload);
  },
);

it("rejects relative homes and linked worker directories before writing", async () => {
  const { home, cache, put } = fixture();
  vi.stubEnv("HOME", "relative");
  await expect(put()).rejects.toThrow("remote HOME");
  expect(existsSync(join(root, "relative"))).toBe(false);
  vi.stubEnv("HOME", home);
  mkdirSync(join(home, ".cache/orbit"), { recursive: true });
  symlinkSync(home, cache);
  await expect(put()).rejects.toThrow("remote HOME");
  expect(readdirSync(home)).toEqual([".cache"]);
});

it("never moves the upload inside a directory that appeared at publication", async () => {
  const { cache, target, name, put } = fixture();
  vi.stubEnv("TARGET", target);
  writeFileSync(join(root, "mv"), '#!/bin/sh\nmkdir "$TARGET"\nexec /bin/mv "$@"\n', {
    mode: 0o700,
  });
  await expect(put()).rejects.toThrow("Cannot cache worker");
  expect(readdirSync(target)).toEqual([]);
  expect(readdirSync(cache)).toEqual([name]);
});

it("cleans the original upload if the cache directory moves during transfer", async () => {
  const { cache, put } = fixture();
  vi.stubEnv("CACHE", cache);
  writeFileSync(
    join(root, "cat"),
    '#!/bin/sh\n/bin/cat\nmv "$CACHE" "$FIXTURE/moved"\nmkdir "$CACHE"\n',
    { mode: 0o700 },
  );
  await expect(put()).rejects.toThrow("Cannot cache worker");
  expect(readdirSync(cache)).toEqual([]);
  expect(readdirSync(join(root, "moved"))).toEqual([]);
});
