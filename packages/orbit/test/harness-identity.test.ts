import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { afterEach, expect, it, vi } from "vitest";
import { registerBench } from "../src/cli/bench.ts";
import { OrbitClient } from "../src/client/index.ts";
import { orbitPaths, type RunDirs, runDirs } from "../src/config/paths.ts";
import {
  AgentDefinition,
  type AuthProfile,
  CHECK_EXPECTED_IDENTITIES,
  Method,
  Run,
} from "../src/contracts/index.ts";
import { changedMounts, containerSpec } from "../src/executor/container/launch.ts";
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

function pinnedCandidate(dep: string) {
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
  const identify = () =>
    methodIdentity({ method, authKind: null, bundleDigest: null, model: null });
  const id = identify();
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
  return { run, id, identify };
}

it.each(["direct", "symlink"])("detects changes inside a %s candidate mount", (kind) => {
  const { root, dep } = tree();
  const source = kind === "direct" ? dep : join(root, "current");
  if (source !== dep) symlinkSync(dep, source);
  const { run, id, identify } = pinnedCandidate(source);
  expect(id.exact).toBe(true);
  expect(pathDigest(source)).toEqual(pathDigest(dep));
  expect(changedMounts(run)).toEqual([]);
  writeFileSync(join(dep, "lib", "a.py"), "print('replaced in place')\n");
  expect(identify().digest).not.toBe(id.digest);
  expect(changedMounts(run)).toEqual(["/d"]);
});

it("binds the checked file and detects a retargeted or broken link on the next launch", () => {
  const { root, dep } = tree();
  const source = join(root, "current");
  const original = join(dep, "run");
  symlinkSync(original, source);
  const { run, id, identify } = pinnedCandidate(source);
  const ctx = { homeLabel: "fixture", gpuMode: "gpus" } as Parameters<typeof containerSpec>[0];
  const dirs = runDirs(orbitPaths({ ORBIT_HOME: root }), run.id);
  const build = () => containerSpec(ctx, run, dirs, "x");
  const checked = build();
  expect(run.spec.mounts[0]?.source).toBe(source);
  rmSync(source);
  symlinkSync(join(dep, "lib", "a.py"), source);
  expect(checked.mounts.find((m) => m.target === "/d")?.source).toBe(original);
  expect(identify().digest).not.toBe(id.digest);
  expect(build).toThrow("mounted content changed since submission: /d");
  rmSync(join(dep, "lib", "a.py"));
  expect(identify().exact).toBe(false);
  expect(build).toThrow("mounted content changed since submission: /d");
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
      profile: { kind: "relay", baseUrl, env, hostNetwork: false },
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
    kind: "api-key" as AuthProfile["kind"],
    baseUrl: undefined as string | undefined,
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

it("does not start when the profile's default model or credential kind changed after submission", async () => {
  const profile = {
    harness: "rule-agent",
    kind: "api-key" as AuthProfile["kind"],
    model: "model-a",
    baseUrl: undefined as string | undefined,
    env: {},
    hostNetwork: false,
  };
  const pin = agentParts(def, null, profile);
  const deps = {
    auth: { get: () => ({ profile }) },
    agents: { get: () => def, host: async () => null },
    store: { addEvent: () => undefined },
  } as unknown as Parameters<typeof prepareRunAgent>[0];
  const run = { id: "r", spec: { auth: "p", agentPin: pin } } as unknown as Run;
  const dirs = { agent: join(tree().root, "home") } as RunDirs;
  // Queued with model A; the profile now says B: the Agent would run B under A's identity.
  profile.model = "model-b";
  await expect(prepareRunAgent(deps, run, dirs)).rejects.toThrow(
    /changed since submission: endpoint/,
  );
  profile.model = "model-a";
  profile.kind = "relay";
  await expect(prepareRunAgent(deps, run, dirs)).rejects.toThrow(
    /changed since submission: endpoint/,
  );
});

it("refuses a pinned submission to a daemon that would not check it, before submitting", async () => {
  const client = new OrbitClient({ url: "http://unused", token: "fixture", pid: 0 });
  const health = { ok: true as const, version: "0.2.1", pid: 1, startedAt: "x" };
  const submit = vi.spyOn(client, "benchSubmit").mockRejectedValue(new Error("submitted"));
  const program = new Command();
  registerBench(program, async () => client, vi.fn());
  const run = () =>
    program.parseAsync(
      [
        "bench",
        "run",
        "b",
        "-m",
        "r=rule-agent,auth=p",
        "--expect-identity",
        `r=sha256:${"a".repeat(64)}`,
      ],
      { from: "user" },
    );
  vi.spyOn(client, "health").mockResolvedValue(health);
  await expect(run()).rejects.toThrow(/does not check --expect-identity.*Nothing was submitted/);
  expect(submit).not.toHaveBeenCalled();
  vi.spyOn(client, "health").mockResolvedValue({ ...health, checks: [CHECK_EXPECTED_IDENTITIES] });
  await expect(run()).rejects.toThrow("submitted");
  expect(submit).toHaveBeenCalledOnce();
  expect(submit.mock.calls[0]?.[0]).toMatchObject({
    expectedIdentities: { r: `sha256:${"a".repeat(64)}` },
  });
});
