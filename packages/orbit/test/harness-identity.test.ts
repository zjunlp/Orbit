import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { unappliedIdentities } from "../src/cli/bench-jobs.ts";
import type { RunDirs } from "../src/config/paths.ts";
import { AgentDefinition, type BenchJob, Method, Run } from "../src/contracts/index.ts";
import { changedMounts } from "../src/executor/container/launch.ts";
import { agentParts, methodIdentity } from "../src/harness/identity.ts";
import { pathDigest } from "../src/lib/path-digest.ts";
import { prepareRunAgent } from "../src/runs/agent.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function tree() {
  const root = mkdtempSync(join(tmpdir(), "orbit-identity-"));
  dirs.push(root);
  const dep = join(root, "dep");
  mkdirSync(join(dep, "lib"), { recursive: true });
  writeFileSync(join(dep, "lib", "a.py"), "print(1)\n");
  writeFileSync(join(dep, "run"), "#!/bin/sh\n", { mode: 0o755 });
  symlinkSync("lib/a.py", join(dep, "link"));
  return { root, dep };
}

it("identifies content, not location", () => {
  const { root, dep } = tree();
  const moved = join(root, "elsewhere");
  cpSync(dep, moved, { recursive: true, verbatimSymlinks: true });
  const a = pathDigest(dep);
  expect(a.exact).toBe(true);
  expect(pathDigest(moved)).toEqual(a);
  writeFileSync(join(moved, "lib", "a.py"), "print(2)\n");
  expect(pathDigest(moved).digest).not.toBe(a.digest);
  expect(pathDigest(dep, { maxFiles: 1 })).toMatchObject({ exact: false });
});

const def = AgentDefinition.parse({
  name: "rule-agent",
  install: { kind: "host", binary: "rule-agent", mount: "/opt/rule-agent" },
  auth: { kinds: ["api-key"], secretEnv: { "api-key": "KEY" } },
  command: { run: ["rule-agent", "{instruction}"] },
});

it("changes with the command template or the CLI bytes, not with display fields", () => {
  const { dep } = tree();
  const cli = {
    name: "rule-agent",
    source: join(dep, "run"),
    hostBin: join(dep, "run"),
    target: "/opt/rule-agent/rule-agent",
    pathDirs: ["/opt/rule-agent"],
    version: "unknown",
  };
  const method = Method.parse({ name: "rule", agent: "rule-agent", auth: "p" });
  const base = {
    method,
    definition: def,
    cli,
    authKind: "api-key",
    bundleDigest: null,
    model: null,
  };
  const id = methodIdentity(base);
  expect(id.exact).toBe(true);
  expect(
    methodIdentity({ ...base, definition: { ...def, description: "renamed", verified: true } })
      .digest,
  ).toBe(id.digest);
  const template = {
    ...def,
    command: { ...def.command, run: ["rule-agent", "--fast", "{instruction}"] },
  };
  expect(methodIdentity({ ...base, definition: template }).digest).not.toBe(id.digest);
  writeFileSync(cli.source, "#!/bin/sh\necho changed\n");
  expect(methodIdentity(base).digest).not.toBe(id.digest);
  const installer = AgentDefinition.parse({
    ...def,
    install: { kind: "install", script: "npm i -g x", binary: "x" },
  });
  expect(methodIdentity({ ...base, definition: installer, cli: null })).toMatchObject({
    exact: false,
  });
});

it("pins candidate mounts and refuses a run whose pinned source changed", () => {
  const { dep } = tree();
  const method = Method.parse({
    name: "h1",
    agent: "external",
    candidate: {
      source: dep,
      digest: `sha256:${"0".repeat(64)}`,
      command: ["python", "main.py"],
      mounts: [{ source: dep, target: "/orbit-candidate-runtime/venv" }],
    },
  });
  const id = methodIdentity({ method, authKind: null, bundleDigest: null, model: null });
  const pinned = id.parts["mount:/orbit-candidate-runtime/venv"];
  expect(pinned).toBe(pathDigest(dep).digest);
  const run = Run.parse({
    id: "r",
    spec: {
      image: "x",
      command: ["true"],
      mounts: [{ source: dep, target: "/d", mode: "ro", digest: pinned }],
    },
    state: "queued",
    reason: null,
    exitCode: null,
    node: "n",
    image: null,
    containerId: null,
    lease: null,
    code: null,
    cleanup: "pending",
    note: "",
    createdAt: "2026-12-13T00:00:00Z",
    startedAt: null,
    endedAt: null,
  });
  expect(changedMounts(run)).toEqual([]);
  writeFileSync(join(dep, "lib", "a.py"), "print('replaced in place')\n");
  expect(changedMounts(run)).toEqual(["/d"]);
});

it("includes where model calls go, without secrets", () => {
  const method = Method.parse({ name: "rule", agent: "rule-agent", auth: "p" });
  const at = (baseUrl: string, env: Record<string, string> = {}) =>
    methodIdentity({
      method,
      definition: def,
      cli: null,
      authKind: "relay",
      bundleDigest: null,
      model: "m",
      profile: { baseUrl, env, hostNetwork: false },
    }).digest;
  expect(at("https://a.example/v1")).toBe(at("https://a.example/v1"));
  expect(at("https://b.example/v1")).not.toBe(at("https://a.example/v1"));
  expect(at("https://a.example/v1", { HTTPS_PROXY: "http://p:1" })).not.toBe(
    at("https://a.example/v1"),
  );
});

it("does not start an Agent whose pinned parts changed since submission", async () => {
  const { dep } = tree();
  const cli = {
    name: "rule-agent",
    source: join(dep, "run"),
    hostBin: join(dep, "run"),
    target: "/opt/rule-agent/rule-agent",
    pathDirs: ["/opt/rule-agent"],
    version: "unknown",
  };
  const profile = {
    harness: "rule-agent",
    kind: "api-key",
    baseUrl: undefined,
    env: {},
    hostNetwork: false,
  };
  const pin = agentParts(def, cli, profile);
  const deps = {
    auth: { get: () => ({ profile }) },
    agents: { get: () => def, host: async () => cli },
    store: { addEvent: () => undefined },
  } as unknown as Parameters<typeof prepareRunAgent>[0];
  const run = { id: "r", spec: { auth: "p", agentPin: pin } } as unknown as Run;
  const dirs = { agent: join(dep, "home") } as RunDirs;
  writeFileSync(join(dep, "run"), "#!/bin/sh\necho changed\n");
  await expect(prepareRunAgent(deps, run, dirs)).rejects.toThrow(
    "the Agent changed since submission: cli",
  );
  profile.baseUrl = "https://elsewhere.example/v1" as never;
  await expect(prepareRunAgent(deps, run, dirs)).rejects.toThrow(/submission: cli, endpoint/);
});

it("refuses a job an older daemon created without the pinned identity", () => {
  const identity = { digest: "sha256:a", exact: true, parts: {}, inexact: [] };
  const job = (revisions: Record<string, unknown>) => ({ revisions }) as unknown as BenchJob;
  expect(unappliedIdentities(job({ m: { identity } }), { m: "sha256:a" })).toEqual([]);
  expect(unappliedIdentities(job({ m: { revision: "r" } }), { m: "sha256:a" })).toEqual(["m"]);
  expect(
    unappliedIdentities(job({ m: { identity: { ...identity, exact: false } } }), { m: "sha256:a" }),
  ).toEqual(["m"]);
  expect(unappliedIdentities(job({}), {})).toEqual([]);
});
