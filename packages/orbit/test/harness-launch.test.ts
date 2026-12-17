// The profile and store are doubles. The offline CLI prints only its launch settings.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { type PlanningDeps, resolveRevisions } from "../src/bench/planning.ts";
import { toRunSpec } from "../src/bench/run-spec.ts";
import type { RunDirs } from "../src/config/paths.ts";
import {
  AdapterRunSpec,
  AgentDefinition,
  BenchJobSpec,
  Benchmark,
  type Run,
  RunSpec,
} from "../src/contracts/index.ts";
import { agentParts } from "../src/harness/identity.ts";
import { AgentRegistry } from "../src/harness/registry.ts";
import { contentDigest } from "../src/lib/content-digest.ts";
import { prepareRunAgent } from "../src/runs/agent.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "orbit-harness-launch-"));
  dirs.push(root);
  const binary = join(root, "demo");
  writeFileSync(
    binary,
    '#!/bin/sh\nif [ "$1" = --version ]; then echo v0; else echo "$MODEL $MODEL_LABEL $DEFAULT_MODE $1"; fi\n',
    { mode: 0o755 },
  );
  const agents = new AgentRegistry(join(root, "agents.json"));
  const def = agents.put({
    name: "demo",
    install: { kind: "host", binary, mount: "/opt/demo", withNode: true },
    auth: {
      secretEnv: { "api-key": "FIXTURE_DUMMY" },
      modelEnv: "MODEL",
      env: { MODEL_LABEL: "model={model}" },
    },
    env: { DEFAULT_MODE: "offline" },
    command: {
      run: ["demo", "{instruction}"],
      transcript: { format: "codex", glob: "runs/*.jsonl" },
    },
  });
  const profile = {
    name: "fixture",
    harness: "demo",
    kind: "api-key" as const,
    model: "profile-model",
    env: {},
    hostNetwork: false,
  };
  const deps = {
    agents,
    auth: { get: () => ({ profile, secret: "dummy" }) },
    store: { addEvent: () => undefined },
  } as unknown as Parameters<typeof prepareRunAgent>[0];
  const paths = { agent: join(root, "home") } as RunDirs;
  return { def, agents, profile, deps, paths };
}

const bench = Benchmark.parse({
  name: "fixture",
  path: "/unused",
  adapter: "/fixture",
  config: {},
  createdAt: "2026-01-01",
  updatedAt: "2026-01-01",
});
const plan = (
  def: AgentDefinition,
  extra: { model?: string; effort?: string },
  backend: "docker" | "process" = "docker",
) =>
  RunSpec.parse(
    toRunSpec(
      {
        backend,
        ...(backend === "docker" ? { image: "fixture" } : {}),
        agentTask: { instruction: "solve" },
      },
      { agent: def.name, name: "m", auth: "fixture", ...extra },
      bench,
      "solve",
      () => def,
    ),
  );

it.each(["docker", "process"] as const)(
  "carries the selected model into the %s launch environment",
  async (backend) => {
    const { def, agents, profile, deps, paths } = fixture();
    const cli = await agents.host(def);
    if (!cli) throw new Error("fixture missing");
    const spec = plan(def, { model: "override" }, backend);
    spec.agentPin = agentParts(def, cli, profile) as Record<string, string>;
    const prepared = await prepareRunAgent(deps, { id: "r", spec } as Run, paths);
    expect(prepared.transcript).toEqual({
      agent: "demo",
      home: "demo",
      source: def.command.transcript,
    });
    const echoed = execFileSync(cli.hostBin, spec.command.slice(1), {
      env: prepared.env,
      encoding: "utf8",
    });
    expect(echoed.trim()).toBe("override model=override offline solve");
    expect(profile.model).toBe("profile-model");
    const node = prepared.mounts.find((m) => m.source === cli.node);
    expect(node).toMatchObject({ mode: "ro" });
    expect(prepared.pathDirs).toContain(dirname(node?.target ?? ""));
  },
);

it("rejects a queued Run after a same-name Harness is replaced", async () => {
  const { def, agents, profile, deps, paths } = fixture();
  const spec = plan(def, { model: "override" });
  spec.agentPin = agentParts(def, await agents.host(def), profile) as Record<string, string>;
  agents.put({ ...def, command: { run: ["demo", "--revised", "{instruction}"] } });
  await expect(prepareRunAgent(deps, { id: "r", spec } as Run, paths)).rejects.toThrow(
    /changed since submission: definition/,
  );
});

it("honors image PATH directories and the profile model on ordinary Runs", async () => {
  const { def, agents, deps, paths } = fixture();
  agents.put({ ...def, install: { kind: "image", binary: "demo", pathDirs: ["/image/bin"] } });
  const spec = RunSpec.parse({ image: "fixture", command: ["demo"], auth: "fixture" });
  const prepared = await prepareRunAgent(deps, { id: "r", spec } as Run, paths);
  expect(prepared.pathDirs).toEqual(["/image/bin"]);
  expect(prepared.env.MODEL).toBe("profile-model");
});

it("rejects ignored options for agentTask while allowing adapter-managed commands", () => {
  const { def } = fixture();
  const plain = AgentDefinition.parse({
    ...def,
    auth: { secretEnv: { "api-key": "FIXTURE_DUMMY" } },
  });
  expect(() => plan(plain, { model: "lost" })).toThrow(/model/);
  expect(() => plan(def, { effort: "low" })).toThrow(/effort/);
  const cmd = ["benchmark-runner", "--model", "owned"];
  const spec = toRunSpec(
    { image: "fixture", command: cmd },
    { name: "m", auth: "fixture", agent: "demo", model: "owned" },
    bench,
    "solve",
    () => plain,
  );
  expect(spec.command).toEqual(cmd);
  expect(spec.agentOptions).toBeUndefined();
  expect(
    AdapterRunSpec.safeParse({ image: "fixture", command: cmd, agentOptions: { model: "extra" } })
      .success,
  ).toBe(false);
});

it.each(["codex", "claude-code"])(
  "uses one model for %s argv and profile configuration",
  async (name) => {
    const { agents, profile, paths, deps } = fixture();
    const def = agents.get(name);
    if (!def) throw new Error("missing builtin");
    profile.harness = name;
    agents.host = async () => ({
      name,
      source: "/fixture",
      target: "/opt/fixture",
      hostBin: "/fixture",
      version: "fixture",
      pathDirs: ["/opt"],
    });
    const spec = plan(def, { model: "override", effort: "low" });
    const prepared = await prepareRunAgent(deps, { id: "r", spec } as Run, paths);
    expect(spec.command).toContain("override");
    expect(spec.command.join(" ")).toContain("low");
    if (name === "codex")
      expect(readFileSync(join(paths.agent, "codex", "config.toml"), "utf8")).toContain(
        'model = "override"',
      );
    else expect(prepared.env.ANTHROPIC_MODEL).toBe("override");
  },
);

it("checks the exact parent when a template edit keeps the legacy revision", async () => {
  const { agents, def, deps } = fixture();
  const spec = BenchJobSpec.parse({
    benchmark: "fixture",
    methods: [{ agent: "demo", name: "m", auth: "fixture" }],
  });
  const planning = deps as unknown as PlanningDeps;
  const revisions = await resolveRevisions(planning, spec, {});
  const original = revisions.m;
  if (!original?.identity?.exact) throw new Error("fixture must have an exact identity");
  Object.assign(planning.store, {
    getJob: (job: string) => (job === "first" ? { spec, revisions } : undefined),
  });
  const parentRef = { job: "first", method: "m", identity: original.identity.digest };
  const child = { ...spec, lineage: { m: { parentRef, informedBy: [] } } };
  const check = () => resolveRevisions(planning, child, {});
  await expect(check()).rejects.toThrow(/distinct exact identity/);
  agents.put({ ...def, command: { ...def.command, run: ["demo", "--improved", "{instruction}"] } });
  const next = (await check()).m;
  expect(next?.revision).toBe(original.revision);
  expect(next?.identity?.digest).not.toBe(parentRef.identity);
  parentRef.job = "unknown";
  await expect(check()).rejects.toThrow(/parent job/);
  parentRef.job = "first";
  parentRef.method = "other";
  await expect(check()).rejects.toThrow(/parent job/);
  parentRef.method = "m";
  parentRef.identity = contentDigest("wrong");
  await expect(check()).rejects.toThrow(/parent job/);
});
