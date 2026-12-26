// Real private state files in a fresh home. No Agent, SSH endpoint or webhook is contacted.
import { execFileSync, spawnSync } from "node:child_process";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { AuthStore } from "../src/auth/index.ts";
import { BenchmarkRegistry } from "../src/bench/library/registry.ts";
import { NodeRegistry } from "../src/cluster/registry.ts";
import { PolicyRegistry } from "../src/harness/policies.ts";
import { AgentRegistry } from "../src/harness/registry.ts";
import { UserError } from "../src/lib/errors.ts";
import { NotifyStore } from "../src/notify/index.ts";
import { DatasetRegistry } from "../src/workspace/datasets.ts";

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "orbit-registries-"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const registries = [
  ["profiles", AuthStore],
  ["targets", NotifyStore],
  ["agents", AgentRegistry],
  ["datasets", DatasetRegistry],
  ["nodes", NodeRegistry],
  ["benchmarks", BenchmarkRegistry],
  ["policies", PolicyRegistry],
] as const;

it.each(registries)("keeps %s attached to the original state directory", (key, Registry) => {
  const directory = join(home, "state");
  const moved = join(home, "moved");
  const file = join(directory, "registry.json");
  mkdirSync(directory);
  const registry = new Registry(file);
  writeFileSync(file, JSON.stringify({ [key]: [] }));
  const before = registry.list();
  renameSync(directory, moved);
  expect(() => registry.list()).toThrow("original ORBIT_HOME");
  mkdirSync(directory);
  writeFileSync(file, JSON.stringify({ [key]: [] }));
  expect(() => registry.list()).toThrow("original ORBIT_HOME");
  expect(new Registry(file).list()).toEqual(before);
  renameSync(directory, join(home, "other"));
  renameSync(moved, directory);
  expect(registry.list()).toEqual(before);
});

it.each(registries)("reads only private regular files for %s", (key, Registry) => {
  const file = join(home, "registry.json");
  const registry = new Registry(file);
  const initial = registry.list();
  expect(readdirSync(home)).toEqual([]);
  const valid = JSON.stringify({ [key]: [] });
  writeFileSync(file, valid);
  expect(registry.list()).toEqual(initial);
  const other = join(home, "other");
  linkSync(file, other);
  expect(() => registry.list()).toThrow(UserError);
  rmSync(file);
  symlinkSync(other, file);
  expect(() => registry.list()).toThrow(UserError);
  expect(readFileSync(other, "utf8")).toBe(valid);
  rmSync(other);
  expect(() => registry.list()).toThrow(UserError);
  rmSync(file);
  writeFileSync(file, JSON.stringify({ [key]: [], version: 2 }));
  expect(() => registry.list()).toThrow(`unsupported ${key} registry version`);
  const invalid = Buffer.from(`{"${key}": [], "future": "private-\xff"}`, "latin1");
  writeFileSync(file, invalid);
  expect(() => registry.list()).toThrow(
    `${file}: cannot read registry. Repair or restore the file as valid UTF-8`,
  );
  expect(readFileSync(file)).toEqual(invalid);
  for (const bad of [{}, { [key]: null }, { [key]: [{}] }]) {
    writeFileSync(file, JSON.stringify(bad));
    expect(() => registry.list()).toThrow(`invalid ${key} registry`);
  }
  writeFileSync(file, valid);
  expect(registry.list()).toEqual(initial);
});

it("does not expose a damaged credential or replace the file on update", () => {
  const file = join(home, "auth.json");
  const registry = new AuthStore(file);
  const original = '{"profiles":[fixtureABC]}';
  writeFileSync(file, original);
  const put = () =>
    registry.put({ name: "demo", harness: "codex", kind: "api-key", secret: "synthetic" });
  expect(put).toThrow(`${file}: invalid profiles registry. Repair or restore the file and retry`);
  expect(put).not.toThrow(/fixtureABC/);
  expect(readFileSync(file, "utf8")).toBe(original);
  expect(readdirSync(home)).toEqual(["auth.json"]);
});

it("invalidates cached definitions on replacement and keeps malformed registrations intact", () => {
  const file = join(home, "agents.json");
  const registry = new AgentRegistry(file);
  const agent = {
    name: "demo",
    install: { kind: "host" as const, binary: "/demo", mount: "/opt/demo" },
    command: { run: ["demo", "{instruction}"] },
  };
  const replace = (content: string) => {
    const next = join(home, "replacement");
    writeFileSync(next, content);
    utimesSync(next, 1000, 1000);
    renameSync(next, file);
  };
  replace(JSON.stringify({ agents: [agent] }));
  expect(registry.get("demo")?.name).toBe("demo");
  replace(JSON.stringify({ agents: [{ ...agent, name: "next" }] }));
  expect(registry.get("demo")).toBeNull();
  expect(registry.get("next")?.name).toBe("next");
  const damaged = JSON.stringify({ agents: [agent, {}] });
  replace(damaged);
  expect(() => registry.put(agent)).toThrow(UserError);
  expect(() => registry.remove("demo")).toThrow(UserError);
  expect(readFileSync(file, "utf8")).toBe(damaged);
});

it("refuses a pipe without waiting for a writer", () => {
  const file = join(home, "auth.json");
  execFileSync("mkfifo", [file]);
  // Bound a regression in a separate process. A blocked sync open would freeze the test worker.
  const module = new URL("../src/auth/index.ts", import.meta.url).href;
  const code = `
    import { AuthStore } from ${JSON.stringify(module)};
    try {
      new AuthStore(process.argv[1]).list();
      process.exitCode = 1;
    } catch (e) {
      if (!e.message.includes('cannot read registry')) throw e;
    }`;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", code, file], {
    timeout: 5_000,
    encoding: "utf8",
  });
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
});

it("reads legitimate registries beyond the size of a coordination record", () => {
  const file = join(home, "auth.json");
  const registry = new AuthStore(file);
  const secret = "x".repeat(65537);
  registry.put({ name: "demo", harness: "codex", kind: "api-key", secret });
  expect(registry.mustGet("demo").secret).toBe(secret);
});
