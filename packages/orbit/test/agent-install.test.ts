// An offline npm double and a tiny native Linux program with a real --version response.
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { type AgentInstallPlan, installAgentVersion } from "../src/harness/agent-install.ts";
import { installedVersions, MANIFEST, releaseOf } from "../src/harness/versions.ts";

const cliVersion = (await promisify(execFile)("/usr/bin/true", ["--version"])).stdout.split(
  "\n",
)[0];

const npm = `
const fs = require("node:fs");
const { dirname, join } = require("node:path");
const args = process.argv.slice(2);
const option = (key) => args.includes(key) && args[args.indexOf(key) + 1];
const prefix = option("--prefix");
const cache = option("--cache");
const work = dirname(prefix);
if (args[0] !== "install" || !args.includes("--ignore-scripts") ||
    !cache || dirname(cache) !== work || cache === prefix ||
    (fs.statSync(work).mode & 0o777) !== 0o700) process.exit(71);
fs.mkdirSync(cache);
fs.writeFileSync(join(cache, "package.tgz"), "temporary");
const mode = process.env.ORBIT_TEST_INSTALL;
if (mode === "failed") process.exit(23);
if (mode === "wait") {
  process.on("SIGTERM", () => setTimeout(() => {
    fs.writeFileSync(join(cache, "final-log"), "done");
    fs.writeFileSync(join(process.env.HOME, "stopped"), "");
    process.exit(1);
  }, 50));
  fs.writeFileSync(join(process.env.HOME, "ready"), "");
  setTimeout(() => process.exit(72), 5000);
} else if (mode === "replace") {
  fs.renameSync(work, join(process.env.HOME, "moved"));
  fs.mkdirSync(work);
  fs.writeFileSync(join(work, "unrelated"), "keep");
} else {
  const target = join(prefix, "node_modules/@anthropic-ai/claude-code-fixture/claude");
  fs.mkdirSync(dirname(target), {recursive: true});
  const binary = join(dirname(target), "native");
  fs.copyFileSync("/usr/bin/true", binary);
  fs.symlinkSync(mode === "absolute-link" ? binary : "native", target);
}
`;

let home: string;
let plan: AgentInstallPlan;
let parent: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "orbit-agent-install-"));
  plan = {
    agent: "claude-code",
    package: "@anthropic-ai/claude-code",
    version: releaseOf(cliVersion) as string,
    root: join(home, "agent-versions"),
  };
  parent = join(plan.root, plan.agent);
  const bin = join(home, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "npm"), '#!/bin/sh\nexec "$ORBIT_TEST_NODE" "$HOME/npm.cjs" "$@"\n', {
    mode: 0o700,
  });
  writeFileSync(join(home, "npm.cjs"), npm);
  vi.stubEnv("PATH", bin);
  vi.stubEnv("HOME", home);
  vi.stubEnv("ORBIT_TEST_NODE", process.execPath);
  vi.stubEnv("ORBIT_TEST_INSTALL", "success");
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

it("reuses a working release and leaves old partial directories and the user's cache untouched", async () => {
  const legacy = join(parent, `${plan.version}.partial`);
  mkdirSync(legacy, { recursive: true });
  writeFileSync(join(legacy, "other"), "keep");
  const cache = join(home, ".npm");
  mkdirSync(cache);
  writeFileSync(join(cache, "existing"), "keep");
  const result = await installAgentVersion(plan);
  expect(result).toMatchObject({ path: join(parent, plan.version), cliVersion });
  expect(installedVersions(plan.root, plan.agent)).toEqual([result]);
  vi.stubEnv("ORBIT_TEST_INSTALL", "failed");
  expect(await installAgentVersion(plan)).toEqual(result);
  expect(readFileSync(join(legacy, "other"), "utf8")).toBe("keep");
  expect(readdirSync(parent).sort()).toEqual([plan.version, `${plan.version}.partial`]);
  expect(readdirSync(cache)).toEqual(["existing"]);
});

it.each([
  ["failed", "npm exited with 23"],
  ["wrong-version", "reported"],
  ["absolute-link", "No native"],
])("cleans up after %s and leaves only the next verified release", async (mode, error) => {
  vi.stubEnv("ORBIT_TEST_INSTALL", mode);
  const request = mode === "wrong-version" ? { ...plan, version: "0.0.1" } : plan;
  await expect(installAgentVersion(request)).rejects.toThrow(error);
  expect(readdirSync(parent)).toEqual([]);
  expect(existsSync(join(home, ".npm"))).toBe(false);
  vi.stubEnv("ORBIT_TEST_INSTALL", "success");
  await installAgentVersion(plan);
  expect(readdirSync(parent)).toEqual([plan.version]);
});

it("concurrent installs converge on the same verified release", async () => {
  const results = await Promise.all([installAgentVersion(plan), installAgentVersion(plan)]);
  const saved = JSON.parse(readFileSync(join(parent, plan.version, MANIFEST), "utf8"));
  expect(results).toEqual([saved, saved]);
  expect(readdirSync(parent)).toEqual([plan.version]);
});

it("waits for npm to exit on SIGTERM and removes its cache", async () => {
  const input = join(home, "plan.json");
  writeFileSync(input, JSON.stringify(plan));
  const child = spawn(
    process.execPath,
    [join(import.meta.dirname, "../src/bin.ts"), "__agent-install", input],
    {
      cwd: home,
      env: {
        HOME: home,
        PATH: join(home, "bin"),
        ORBIT_TEST_INSTALL: "wait",
        ORBIT_TEST_NODE: process.execPath,
        ORBIT_OUTPUT: home,
      },
      stdio: "ignore",
    },
  );
  const done = once(child, "close");
  try {
    await vi.waitFor(() => expect(existsSync(join(home, "ready"))).toBe(true), { timeout: 5000 });
  } finally {
    child.kill("SIGTERM");
    await done;
  }
  expect(child.exitCode).toBe(1);
  expect(existsSync(join(home, "stopped"))).toBe(true);
  expect(readdirSync(parent)).toEqual([]);
}, 15_000);

it("preserves pre-existing directories without a matching installation record", async () => {
  const target = join(parent, plan.version);
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, "unrelated"), "keep");
  await expect(installAgentVersion(plan)).rejects.toThrow("without an Orbit manifest");
  expect(readdirSync(target)).toEqual(["unrelated"]);
});

it("never rolls back a previously installed version after a failed probe", async () => {
  const record = await installAgentVersion(plan);
  rmSync(join(record.path, "node_modules/@anthropic-ai/claude-code-fixture/claude"));
  await expect(installAgentVersion(plan)).rejects.toThrow("No native");
  expect(JSON.parse(readFileSync(join(record.path, MANIFEST), "utf8"))).toEqual(record);
});

it("leaves a replacement workspace untouched", async () => {
  vi.stubEnv("ORBIT_TEST_INSTALL", "replace");
  await expect(installAgentVersion(plan)).rejects.toThrow("Installation directory changed");
  const [name] = readdirSync(parent);
  expect(readFileSync(join(parent, name as string, "unrelated"), "utf8")).toBe("keep");
});

it("refuses a linked Agent directory before writing through it", async () => {
  const existing = join(home, "unrelated");
  mkdirSync(existing);
  mkdirSync(plan.root);
  symlinkSync(existing, parent);
  await expect(installAgentVersion(plan)).rejects.toThrow("private directory");
  expect(readdirSync(existing)).toEqual([]);
});
