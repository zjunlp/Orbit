// A benchmark job end to end through the daemon: process-backend solve and verify runs, scoring and
// aggregation. The ASI runner and default Docker inventories are synthetic. No model is needed.
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type OrbitClient, tryConnect } from "../src/client/index.ts";
import { orbitPaths } from "../src/config/paths.ts";
import { type StartedDaemon, startDaemon } from "../src/daemon/server.ts";
import * as docker from "../src/executor/docker.ts";
import { builtinRegistry } from "../src/harness/registry.ts";
import { probeNode } from "../src/resources/probe.ts";

const home = mkdtempSync(join(tmpdir(), "orbit-bench-daemon-"));
// Small state and run data in separate directories, as on a machine with a large data disk.
const paths = orbitPaths({ ORBIT_HOME: join(home, "orbit"), ORBIT_DATA: join(home, "data") });
const asi = join(home, "asi");
let daemon: StartedDaemon;
let client: OrbitClient;

// `python -m ai4sci_bench.cli run|score ...`: `run` records whether a real agent command was given,
// `score` gives 100 to the oracle's results and 0 otherwise.
const FAKE_RUNNER = `#!${process.execPath}
const fs = require("node:fs"), path = require("node:path");
const a = process.argv.slice(2);
const get = (f) => a[a.indexOf(f) + 1];
if (a[2] === "run") {
  const task = get("--tasks"), level = get("--prompt-levels"), out = get("--output-dir");
  const oracle = (get("--agent-cmd") ?? "").includes("/reference");
  fs.mkdirSync(path.join(out, task), { recursive: true });
  const inst = task + "__seed31415";
  fs.writeFileSync(path.join(out, task, inst + "__" + level + ".json"),
    JSON.stringify({ instance_id: inst, prompt_level: level, status: "completed", oracle }));
} else if (a[2] === "score") {
  const dir = get("--results-dir"), results = [];
  for (const t of fs.readdirSync(dir))
    for (const f of fs.readdirSync(path.join(dir, t)).filter((f) => f.endsWith(".json"))) {
      const r = JSON.parse(fs.readFileSync(path.join(dir, t, f), "utf8"));
      results.push({ instance_id: r.instance_id, prompt_level: r.prompt_level, attempt: 1,
        final_score: r.oracle ? 100 : 0, max_score: 100 });
    }
  fs.writeFileSync(get("--output"), JSON.stringify({ results }));
} else process.exit(2);
`;

// An external adapter: process runs; the oracle writes the answer, the verifier copies it to a score.
const EXTERNAL_ADAPTER = `#!${process.execPath}
let input = "";
process.stdin.on("data", (c) => (input += c));
process.stdin.on("end", () => {
  const req = JSON.parse(input);
  const say = (v) => console.log(JSON.stringify(v));
  const editResources = req.benchmark.config.editResources;
  if (req.benchmark.config.broken) { console.error("checkout has no tasks/"); process.exit(1); }
  if (req.op === "tasks")
    return say({
      tasks: [{ id: "t1", title: "one", supported: true, reason: null }],
      metrics: [{ name: "answer", label: "Answer", unit: "pts", primary: true }],
      validateSeedSubmission: editResources ? true : undefined,
      capabilities: req.benchmark.config.gui ? { kind: "browser", methods: ["empty"], conditions: { actionSet: "coord", Environment: req.benchmark.config.image }, scoreKind: "binary", rescore: "evidence" } : undefined,
    });
  if (req.op === "validate-seed-submission" && editResources) {
    require("node:fs").writeFileSync(editResources, JSON.stringify({ version: 1, default: { timeoutMin: 5 } }));
    return say({ ok: true });
  }
  const node = ${JSON.stringify(process.execPath)};
  if (req.op === "solve") {
    const v = req.trial.method.agent === "oracle" ? "7" : "0";
    const release = req.benchmark.config.usageReleaseFile ?? "";
    const wait = release ? 'while [ ! -f "$ORBIT_TEST_USAGE_RELEASE" ]; do sleep 0.05; done; ' : "sleep 0.5; ";
    // An Agent whose only turn ended because Codex could not reach its model.
    const turn = JSON.stringify({ type: "event_msg", payload: { type: "task_complete", error: { message: "workspace routing discovery failed", codex_error_info: "other" } } });
    const fail = req.benchmark.config.agentFail
      ? "; d=$ORBIT_OUTPUT/../agent/codex/sessions/2026/10/13; mkdir -p $d; echo '" + turn + "' > $d/rollout-x.jsonl; exit 1"
      : "";
    return say({ spec: { backend: "process", resources: { cpus: 1, memGB: 1 }, env: { ORBIT_TEST_USAGE_RELEASE: release }, command: ["sh", "-c", wait + "echo " + v + " > $ORBIT_OUTPUT/answer" + fail] } });
  }
  if (req.op === "verify")
    return say({ spec: { backend: "process", command: ["sh", "-c", "cp " + req.solve.output + "/answer $ORBIT_OUTPUT/score"] } });
  const fs = require("node:fs");
  const n = Number(fs.readFileSync(req.verify.output + "/score", "utf8"));
  say({ score: n, maxScore: 7, metrics: { answer: n } });
});
`;

// Subsequent submission guards compare the whole retained list, including reportDue.
async function waitForFinalReport(id: string) {
  await expect
    .poll(async () => (await client.benchJobOnly(id)).state, { timeout: 10_000 })
    .toBe("done");
  await expect
    .poll(async () => (await client.benchJobOnly(id)).reportDue, { timeout: 15_000 })
    .toBeUndefined();
}

beforeAll(async () => {
  // These process fixtures never create containers, networks, volumes or images.
  if (process.env.ORBIT_E2E !== "1") {
    vi.spyOn(docker, "containersWithLabel").mockResolvedValue([]);
    vi.spyOn(docker, "networksWithLabel").mockResolvedValue([]);
    vi.spyOn(docker, "volumesWithLabel").mockResolvedValue([]);
    vi.spyOn(docker, "snapshotImages").mockImplementation(
      async (ids) => new Map(ids.map((id) => [id, []])),
    );
  }
  for (const [task, status] of [
    ["math.a", "final"],
    ["math.b", "final"],
    ["math.draft", "draft"],
  ] as const) {
    const t = join(asi, "tasks", "math", task.slice(5));
    mkdirSync(t, { recursive: true });
    writeFileSync(
      join(t, "task_meta.yaml"),
      `id: ${task}\nstatus: ${status}\ndomain: math\noutput:\n  files:\n    - name: out.txt\n`,
    );
    mkdirSync(join(asi, "bench_runs", "instances_seed31415", `${task}__seed31415`, "reference"), {
      recursive: true,
    });
  }
  const runner = join(home, "fake-python");
  writeFileSync(runner, FAKE_RUNNER);
  chmodSync(runner, 0o755);
  daemon = await startDaemon(paths, {
    port: 0,
    tickMs: 100,
    usageMs: 200,
    self: [process.execPath, fileURLToPath(new URL("../src/bin.ts", import.meta.url))],
    // ASI solve runs lease 8 GB; small CI runners have less, and these runs are tiny fake runners.
    probe: async () => ({
      ...(await probeNode(paths.data, { node: paths.node, gpus: paths.gpus })),
      cpu: { count: 16, load1: 0, busy: 0 },
      memory: { totalGB: 64, availableGB: 64 },
    }),
  });
  const c = await tryConnect(paths);
  if (!c) throw new Error("daemon not reachable");
  client = c;
  await client.benchmarkPut({ name: "asi", adapter: "asi", path: asi, config: { python: runner } });
  const external = join(home, "adapter.cjs");
  writeFileSync(external, EXTERNAL_ADAPTER);
  chmodSync(external, 0o755);
  await client.benchmarkPut({ name: "ext", adapter: external, path: home });
});
afterAll(async () => {
  // Let run cleanup finish before the home directory goes away.
  for (let i = 0; i < 50; i++) {
    const runs = client ? await client.list({ limit: 1000 }) : [];
    if (runs.every((r) => r.cleanup !== "pending")) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  await daemon?.stop();
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

describe("bench jobs", () => {
  it("shares the persistent custom Agent registry with benchmark admission and catalog", async () => {
    const original = builtinRegistry().get("codex");
    if (!original) throw new Error("missing built-in codex");
    const definition = { ...structuredClone(original), name: "custom-admission" };
    definition.capabilities.multiTurn = false;
    await client.agentPut(definition);
    const adapter = join(home, "custom-agent-compatibility.cjs");
    writeFileSync(
      adapter,
      `#!${process.execPath}\nconsole.log(JSON.stringify({tasks:[{id:'one',title:'synthetic',supported:true,reason:null}],capabilities:{methods:['cli'],requires:['multiTurn'],conditions:{},scoreKind:'binary',rescore:'score'}}));`,
    );
    chmodSync(adapter, 0o755);
    await client.benchmarkPut({ name: "custom-agent-bench", adapter, path: home });
    const registrations = await client.benchmarks();
    const jobs = await client.benchJobs();
    const runs = await client.list({ limit: 1000 });
    const targeted = await client.benchCompatibility("custom-agent-bench");
    expect(targeted.agents).toContain(definition.name);
    expect(targeted.rows[0]?.cells[definition.name]).toMatchObject({
      state: "blocked",
      reason: expect.stringContaining("multiTurn"),
    });
    for (let i = 0; i < 100; i++) {
      const catalog = await client.benchCatalog();
      if (catalog.entries.find((e) => e.benchmark.name === "custom-agent-bench")?.capabilities)
        break;
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(
      (await client.benchCompatibility()).rows.find((r) => r.benchmark === "custom-agent-bench")
        ?.cells[definition.name]?.state,
    ).toBe("blocked");
    expect(
      (await client.agentCatalog()).agents.find((a) => a.definition.name === definition.name)
        ?.capabilities.multiTurn.declared,
    ).toBe(false);
    definition.capabilities.multiTurn = true;
    await client.agentPut(definition);
    expect(
      (await client.benchCompatibility("custom-agent-bench")).rows[0]?.cells[definition.name]
        ?.state,
    ).toBe("needs-auth");
    expect(
      (await client.benchCompatibility()).rows.find((r) => r.benchmark === "custom-agent-bench")
        ?.cells[definition.name]?.state,
    ).toBe("needs-auth");
    expect(
      (await client.agentCatalog()).agents.find((a) => a.definition.name === definition.name)
        ?.capabilities.multiTurn.declared,
    ).toBe(true);
    expect(await client.benchmarks()).toEqual(registrations);
    expect(await client.benchJobs()).toEqual(jobs);
    expect(await client.list({ limit: 1000 })).toEqual(runs);
    await client.benchmarkRemove("custom-agent-bench");
    await client.agentRemove(definition.name);
  });

  it("checks fresh targeted compatibility without cached fallback or state writes", async () => {
    const adapter = join(home, "fresh-compatibility.cjs");
    const caps = join(home, "fresh-capabilities.json");
    writeFileSync(
      adapter,
      `#!${process.execPath}\nconst fs=require('node:fs');let input='';process.stdin.on('data', c=>input+=c);process.stdin.on('end',()=>{const value=JSON.parse(fs.readFileSync(${JSON.stringify(caps)}, 'utf8'));if(value.error){console.error(value.error);process.exit(1);}console.log(JSON.stringify({tasks:[{id:'a',title:'fixture',supported:true,reason:null}],...(value.caps?{capabilities:value.caps}:{})}));});`,
    );
    chmodSync(adapter, 0o755);
    const original = {
      methods: ["cli"],
      conditions: {},
      scoreKind: "binary",
      rescore: "score",
      requires: [],
    };
    writeFileSync(caps, JSON.stringify({ caps: original }));
    await client.benchmarkPut({ name: "fresh", adapter, path: home });
    // Warm the old bulk catalog, then change source capabilities without waiting for its TTL.
    for (let i = 0; i < 100; i++) {
      const catalog = await client.benchCatalog();
      if (catalog.entries.find((e) => e.benchmark.name === "fresh")?.capabilities) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const registrations = await client.benchmarks();
    const runs = await client.list({ limit: 1000 });
    const jobs = await client.benchJobs();
    const before = await client.benchCompatibility("fresh");
    expect(before.rows).toHaveLength(1);
    expect(before.checked).toEqual({ benchmark: "fresh", at: expect.any(String) });
    expect((await client.benchCompatibility()).checked).toBeUndefined();
    expect(before.rows[0]?.cells.codex?.state).toBe("needs-auth");
    writeFileSync(caps, JSON.stringify({ caps: { ...original, methods: ["empty"] } }));
    const blocked = await client.benchCompatibility("fresh");
    expect(blocked.rows[0]?.cells.codex).toMatchObject({ state: "blocked" });
    expect(
      (await client.benchCompatibility()).rows.find((r) => r.benchmark === "fresh")?.cells.codex
        ?.state,
    ).toBe("needs-auth");
    writeFileSync(caps, JSON.stringify({}));
    expect((await client.benchCompatibility("fresh")).rows[0]?.cells.codex?.state).toBe("unknown");
    writeFileSync(caps, JSON.stringify({ error: "fresh listing failed" }));
    await expect(client.benchCompatibility("fresh")).rejects.toThrow("fresh listing failed");
    await expect(client.benchCompatibility("missing-name")).rejects.toMatchObject({ status: 404 });
    await expect(client.benchCompatibility("")).rejects.toMatchObject({ status: 400 });
    expect(await client.benchmarks()).toEqual(registrations);
    expect(await client.list({ limit: 1000 })).toEqual(runs);
    expect(await client.benchJobs()).toEqual(jobs);
    await client.benchmarkRemove("fresh");
  });

  it("previews definitions through HTTP without registration or runs and protects create-only", async () => {
    const input = { name: "preview-http", adapter: join(home, "adapter.cjs"), path: home };
    const registrations = await client.benchmarks();
    const runs = await client.list({ limit: 1000 });
    const jobs = await client.benchJobs();
    const invalidQuery = await fetch(`${client.info.url}/api/v1/benchmarks?createOnly=invalid`, {
      method: "POST",
      headers: { authorization: `Bearer ${client.info.token}`, "content-type": "application/json" },
      body: JSON.stringify(input),
    });
    expect(invalidQuery.status).toBe(400);
    const preview = await client.benchmarkCheck(input);
    expect(preview).toMatchObject({
      existing: false,
      definition: { config: {}, env: {}, passEnv: [] },
      coverage: { total: 1, supported: 1 },
      metrics: [{ name: "answer" }],
    });
    expect(await client.benchmarks()).toEqual(registrations);
    expect(await client.list({ limit: 1000 })).toEqual(runs);
    expect(await client.benchJobs()).toEqual(jobs);
    await expect(client.benchmarkCheck({ ...input, config: { broken: "1" } })).rejects.toThrow(
      "checkout has no tasks",
    );
    const registered = await client.benchmarkPut(input, { createOnly: true });
    expect((await client.benchmarkCheck(input)).existing).toBe(true);
    await expect(
      client.benchmarkPut({ ...input, config: { changed: "1" } }, { createOnly: true }),
    ).rejects.toThrow("already registered");
    expect((await client.benchmarks()).find((b) => b.name === input.name)).toEqual(registered);
    const replacement = await client.benchmarkPut({ ...input, config: { changed: "1" } });
    expect(replacement.config).toEqual({ changed: "1" });
    await client.benchmarkRemove(input.name);
  });

  it("exposes optional adapter capabilities without changing the tasks-only client", async () => {
    const registration = await client.benchmarkPut({
      name: "gui",
      adapter: join(home, "adapter.cjs"),
      path: home,
      config: { gui: "1" },
    });
    const info = await client.benchInfo(registration.name);
    expect(info.capabilities).toEqual({
      methods: ["empty"],
      conditions: { actionSet: "coord" },
      scoreKind: "binary",
      rescore: "evidence",
      requires: [],
    });
    expect(info.metrics[0]?.name).toBe("answer");
    expect(await client.benchTasks(registration.name)).toEqual(info.tasks);
    await expect(
      client.benchSubmit({
        benchmark: registration.name,
        methods: [{ name: "oracle", agent: "oracle" }],
      }),
    ).rejects.toThrow("does not support oracle");
    await client.benchmarkRemove(registration.name);
    expect((await client.benchInfo("ext")).capabilities).toBeUndefined();
  });

  it("checks the reviewed environment against the registration frozen for the job", async () => {
    const oldImage = `sha256:${"a".repeat(64)}`;
    const newImage = `sha256:${"b".repeat(64)}`;
    const input = {
      name: "reviewed-environment",
      adapter: join(home, "adapter.cjs"),
      path: home,
      config: { gui: "1", image: oldImage },
    };
    const resources = join(home, "reviewed-resources.json");
    writeFileSync(resources, JSON.stringify({ version: 1, default: { timeoutMin: 20 } }));
    const registration = await client.benchmarkPut({ ...input, resources });
    const original = await client.benchInfo(input.name);
    expect(original.registration).toEqual(registration);
    expect(original.capabilities?.conditions.Environment).toBe(oldImage);
    expect(original.benchmarkDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
    await client.benchLabel(input.name, { identity: { id: "reviewed", name: "Reviewed" } });
    expect((await client.benchInfo(input.name)).benchmarkDigest).toBe(original.benchmarkDigest);

    const updated = await client.benchmarkPut({
      ...input,
      config: { ...input.config, image: newImage },
    });
    const submission = {
      benchmark: input.name,
      methods: [{ name: "empty", agent: "empty" as const }],
    };
    const jobs = await client.benchJobs();
    await expect(
      client.benchSubmit({ ...submission, expectedBenchmarkDigest: original.benchmarkDigest }),
    ).rejects.toThrow(/environment changed since review/);
    expect(await client.benchJobs()).toEqual(jobs);

    const refreshed = await client.benchInfo(input.name);
    expect(refreshed.registration).toEqual(updated);
    expect(refreshed.capabilities?.conditions.Environment).toBe(newImage);
    expect(refreshed.benchmarkDigest).not.toBe(original.benchmarkDigest);
    const job = await client.benchSubmit({
      ...submission,
      expectedBenchmarkDigest: refreshed.benchmarkDigest,
    });
    expect(job.benchmarkSnapshot).toEqual(updated);
    expect(job.resources).toBeNull();
    expect(job.spec).not.toHaveProperty("expectedBenchmarkDigest");
    await waitForFinalReport(job.id);
    await client.benchmarkRemove(input.name);
  }, 30_000);

  it("checks edits to the same resource file and saves the values checked at submission", async () => {
    const resources = join(home, "reviewed-task-limits.json");
    const name = "reviewed-task-limits";
    writeFileSync(resources, JSON.stringify({ version: 1, default: { timeoutMin: 20 } }));
    await client.benchmarkPut({
      name,
      adapter: join(home, "adapter.cjs"),
      path: home,
      resources,
      config: { editResources: resources },
    });
    const reviewed = await client.benchInfo(name);
    expect(reviewed.resourceOverrides).toEqual({ t1: { timeoutMin: 20 } });
    writeFileSync(
      resources,
      JSON.stringify(
        { default: { note: "Reviewed by a maintainer", timeoutMin: 20 }, version: 1 },
        null,
        2,
      ),
    );
    expect((await client.benchInfo(name)).benchmarkDigest).toBe(reviewed.benchmarkDigest);

    writeFileSync(resources, JSON.stringify({ version: 1, tasks: { typo: { timeoutMin: 1 } } }));
    const invalid = await client.benchInfo(name);
    expect(invalid.tasks).toEqual(reviewed.tasks);
    expect(invalid.resourceError).toContain("unknown tasks: typo");
    expect(invalid.benchmarkDigest).toBeUndefined();

    writeFileSync(resources, JSON.stringify({ version: 1, default: { timeoutMin: 1 } }));
    const submission = { benchmark: name, methods: [{ name: "empty", agent: "empty" as const }] };
    const jobs = await client.benchJobs();
    await expect(
      client.benchSubmit({ ...submission, expectedBenchmarkDigest: reviewed.benchmarkDigest }),
    ).rejects.toThrow(/environment changed since review/);
    expect(await client.benchJobs()).toEqual(jobs);

    const refreshed = await client.benchInfo(name);
    expect(refreshed.resourceOverrides).toEqual({ t1: { timeoutMin: 1 } });
    const job = await client.benchSubmit({
      ...submission,
      expectedBenchmarkDigest: refreshed.benchmarkDigest,
    });
    // The fixture adapter edits the file during seed validation, after the digest check.
    expect((await client.benchInfo(name)).resourceOverrides).toEqual({ t1: { timeoutMin: 5 } });
    expect(job.resources).toEqual({ t1: { timeoutMin: 1 } });
    await waitForFinalReport(job.id);
    await client.benchmarkRemove(name);
  }, 30_000);

  it("accepts external policy methods without CLI auth through the HTTP client", async () => {
    const method = {
      name: "policy",
      agent: "external" as const,
      entrypoint: "fixture:make_agent",
      model: "fixture",
      config: { test: "yes" },
      passEnv: ["ORBIT_TEST_MODEL_KEY"],
    };
    const job = await client.benchSubmit({ benchmark: "ext", methods: [method] });
    let detail = await client.benchJob(job.id);
    for (let i = 0; i < 300 && detail.job.state === "running"; i++) {
      await new Promise((r) => setTimeout(r, 100));
      detail = await client.benchJob(job.id);
    }
    expect(detail.job.state).toBe("done");
    expect(detail.job.spec.methods).toEqual([method]);
    const trial = detail.trials[0];
    expect(trial?.outcome).toMatchObject({ evaluation: "valid", score: 0 });
    if (!trial?.solveRunId || !trial.verifyRunId) throw new Error("missing runs");
    const solve = await client.get(trial.solveRunId);
    expect(solve.spec.passEnv).toEqual(method.passEnv);
    expect(solve.spec.auth).toBeUndefined();
    expect((await client.get(trial.verifyRunId)).spec.passEnv).toEqual([]);
  }, 45_000);

  it("retains benchmark input defaults and rejects malformed registrations", async () => {
    const registered = await client.benchmarkPut({
      name: "defaults",
      adapter: join(home, "adapter.cjs"),
      path: home,
    });
    try {
      expect(registered).toMatchObject({ config: {}, env: {}, passEnv: [] });
      expect(registered.resources).toBeUndefined();
      await expect(
        client.benchmarkPut({ name: "bad/path", adapter: join(home, "adapter.cjs"), path: home }),
      ).rejects.toMatchObject({ status: 400 });
      expect((await client.benchmarks()).some((b) => b.name === "bad/path")).toBe(false);
    } finally {
      await client.benchmarkRemove("defaults");
    }
  });

  it("lists tasks and rejects unsupported ones and bad methods", async () => {
    const tasks = await client.benchTasks("asi");
    expect(tasks.map((t) => [t.id, t.supported])).toEqual([
      ["math.a", true],
      ["math.b", true],
      ["math.draft", false],
    ]);
    await expect(
      client.benchSubmit({
        benchmark: "asi",
        tasks: ["math.draft"],
        methods: [{ name: "oracle", agent: "oracle" }],
      }),
    ).rejects.toThrow(/not supported/);
    await expect(
      client.benchSubmit({
        benchmark: "asi",
        methods: [{ name: "c", agent: "codex", auth: "nope" }],
      }),
    ).rejects.toThrow(/auth profile not found/);
    // ASI's native runner launches only the Agents it declares.
    for (const agent of ["kimi-cli", "external"] as const)
      await expect(
        client.benchSubmit({
          benchmark: "asi",
          methods: [
            { name: "x", agent, ...(agent === "external" ? { entrypoint: "a:b" } : { auth: "p" }) },
          ],
        }),
      ).rejects.toThrow(`asi does not support ${agent} methods`);
  }, 30_000);

  // Four solve/verify pairs need the full 30 s job wait on slower CI runners.
  it("runs oracle and empty as separate solve and verify runs and aggregates valid scores", async () => {
    const job = await client.benchSubmit({
      name: "smoke",
      benchmark: "asi",
      methods: [
        { name: "oracle", agent: "oracle" },
        { name: "empty", agent: "empty" },
      ],
    });
    let d = await client.benchJob(job.id);
    for (let i = 0; i < 300 && d.job.state === "running"; i++) {
      await new Promise((r) => setTimeout(r, 100));
      d = await client.benchJob(job.id);
    }
    expect(d.job.state).toBe("done");
    expect(d.trials).toHaveLength(4);
    for (const t of d.trials) {
      expect(t.outcome?.evaluation, JSON.stringify(t.outcome)).toBe("valid");
      expect(t.solveRunId).not.toBe(t.verifyRunId);
    }
    expect(d.summary.map((s) => [s.method, s.metrics.score?.mean, s.valid])).toEqual([
      ["oracle", 100, 2],
      ["empty", 0, 2],
    ]);
    const verify = await client.get(d.trials[0]?.verifyRunId ?? "");
    expect(verify.spec.priority).toBe(1);
    expect(verify.spec.tags).toMatchObject({ bench: "asi", job: job.id, phase: "verify" });
    const trace = await client.benchScheduleTrace({ jobIds: [job.id] });
    expect(trace.runs).toHaveLength(8);
    expect(trace.runs.find((r) => r.id === verify.id)).toMatchObject({
      jobId: job.id,
      phase: "verify",
      trialIds: [d.trials[0]?.id],
      leasedMs: Date.parse(verify.lease?.createdAt ?? ""),
    });
    await expect(client.benchScheduleTrace({ jobIds: [job.id, job.id] })).rejects.toMatchObject({
      status: 400,
    });
    await expect(client.benchScheduleTrace({ jobIds: [job.id, "missing"] })).rejects.toMatchObject({
      status: 404,
    });
    // The final trial also releases the empty directory reserved at submission.
    expect(existsSync(join(paths.bench, job.id))).toBe(false);

    const c = await client.benchCompare([job.id]);
    expect(c.metrics.map((m) => m.name)).toEqual(["score", "fullMarks"]);
    const cols = c.stats.score?.columns;
    expect([cols?.oracle?.paired?.mean, cols?.empty?.paired?.mean]).toEqual([100, 0]);
    expect(cols?.empty?.diff).toMatchObject({ mean: -100, tasks: 2 });
    expect((await client.benchJobs()).map((j) => j.id)).toContain(job.id);
  }, 45_000);

  it("runs an external adapter and refuses to register one that fails", async () => {
    const adapter = join(home, "adapter.cjs");
    await expect(
      client.benchmarkPut({ name: "bad", adapter, path: home, config: { broken: "1" } }),
    ).rejects.toThrow(/adapter tasks: exit 1: checkout has no tasks/);
    await expect(client.benchmarkPut({ name: "bad", adapter: home, path: home })).rejects.toThrow(
      /not an executable file/,
    );
    expect((await client.benchmarks()).map((b) => b.name)).toEqual(["asi", "ext"]);

    const job = await client.benchSubmit({
      benchmark: "ext",
      methods: [
        { name: "oracle", agent: "oracle" },
        { name: "empty", agent: "empty" },
      ],
    });
    let d = await client.benchJob(job.id);
    for (let i = 0; i < 300 && d.job.state === "running"; i++) {
      await new Promise((r) => setTimeout(r, 100));
      d = await client.benchJob(job.id);
    }
    expect(d.job.state).toBe("done");
    expect(d.trials.map((t) => [t.method, t.outcome?.evaluation, t.outcome?.score])).toEqual([
      ["oracle", "valid", 7],
      ["empty", "valid", 0],
    ]);
    expect(d.job.metrics.map((m) => [m.name, m.primary])).toEqual([
      ["score", false],
      ["answer", true],
    ]);
    expect(d.summary.map((s) => [s.method, s.metrics.score?.mean, s.metrics.answer?.mean])).toEqual(
      [
        ["oracle", 100, 7],
        ["empty", 0, 0],
      ],
    );
    // The trial's metrics are also a line of its verify run's metrics.
    const oracle = d.trials.find((t) => t.method === "oracle");
    expect((await client.metrics(oracle?.verifyRunId ?? "")).summary).toEqual({
      "bench/score": 100,
      "bench/answer": 7,
    });
  }, 30_000);

  it("files jobs in folders with their runs, keeps data out of home and exports a folder", async () => {
    expect(paths.runs).toBe(join(home, "data", "runs"));
    await expect(
      client.benchSubmit({ benchmark: "ext", methods: [{ name: "o", agent: "oracle" }] }, "../x"),
    ).rejects.toThrow(/folder must be/);
    const job = await client.benchSubmit(
      { benchmark: "ext", methods: [{ name: "oracle", agent: "oracle" }] },
      "rcb/noskills",
    );
    let d = await client.benchJob(job.id);
    for (
      let i = 0;
      i < 300 &&
      (d.job.state === "running" ||
        d.trials.some((t) => !t.outcome || t.outcome.cleanup === "pending"));
      i++
    ) {
      await new Promise((r) => setTimeout(r, 100));
      d = await client.benchJob(job.id);
    }
    const ids = d.trials.flatMap((t) => [t.solveRunId, t.verifyRunId]).filter(Boolean) as string[];
    expect(ids).toHaveLength(2);
    expect(existsSync(join(home, "data", "runs", ids[0] as string))).toBe(true);
    expect(existsSync(join(home, "orbit", "runs"))).toBe(false);
    expect((await client.list({ folder: "rcb" })).map((r) => r.id).sort()).toEqual([...ids].sort());
    // Moving one of its runs moves the whole job.
    const r = await client.move([ids[0] as string], "rcb/archive");
    expect(r.jobs).toEqual([job.id]);
    expect((await client.benchJob(job.id)).job.folder).toBe("rcb/archive");
    expect((await client.list({ folder: "rcb/noskills" })).length).toBe(0);
    let fs = await client.folders();
    for (let i = 0; i < 50 && !fs.find((f) => f.path === "rcb/archive" && f.sizeBytes > 0); i++) {
      await new Promise((r) => setTimeout(r, 100));
      fs = await client.folders();
    }
    expect(fs.find((f) => f.path === "rcb/archive")).toMatchObject({ runs: 2, jobs: 1, active: 0 });
    expect(fs.find((f) => f.path === "rcb/archive")?.sizeBytes).toBeGreaterThan(0);

    const dest = join(home, "export");
    const x = await client.exportFolder("rcb", dest);
    expect(x).toMatchObject({ runs: 2, jobs: 1, skipped: [] });
    expect(existsSync(join(dest, "runs", ids[0] as string, "run.json"))).toBe(true);
    expect(existsSync(join(dest, "jobs", `${job.id}.json`))).toBe(true);
    await expect(client.exportFolder("rcb", dest)).rejects.toThrow(/not empty/);
    await expect(client.exportFolder("none", join(home, "e2"))).rejects.toThrow(
      /empty or does not exist/,
    );
    await client.move([job.id], "");
    expect(await client.folders()).toEqual([]);
  }, 30_000);

  it("applies a resources file to solve runs, records usage and suggests from it", async () => {
    const adapter = join(home, "adapter.cjs");
    const res = join(home, "resources.json");
    writeFileSync(res, JSON.stringify({ version: 1, tasks: { nope: { memGB: 2 } } }));
    await expect(
      client.benchmarkPut({ name: "res", adapter, path: home, resources: res }),
    ).rejects.toThrow(/unknown tasks: nope/);
    writeFileSync(
      res,
      JSON.stringify({
        version: 1,
        default: { cpus: 2, memGB: 3, timeoutMin: 5 },
        tasks: { t1: { memGB: 4, evidence: "measured", confidence: "high" } },
      }),
    );
    const release = join(home, "usage-sampled");
    await client.benchmarkPut({
      name: "res",
      adapter,
      path: home,
      resources: res,
      config: { usageReleaseFile: release },
    });
    const job = await client.benchSubmit({
      benchmark: "res",
      methods: [{ name: "oracle", agent: "oracle" }],
    });
    expect(job.resources).toEqual({ t1: { cpus: 2, memGB: 4, timeoutMin: 5 } });
    // A fixed sleep can end before Docker discovery and the first real process sample on CI.
    try {
      await expect
        .poll(
          async () => {
            const detail = await client.benchJob(job.id);
            const id = detail.trials[0]?.solveRunId;
            return id ? ((await client.get(id)).usage?.peakMemGB ?? 0) : 0;
          },
          { timeout: 15_000, interval: 100 },
        )
        .toBeGreaterThan(0);
    } finally {
      writeFileSync(release, "sampled");
    }
    let d = await client.benchJob(job.id);
    for (let i = 0; i < 300 && d.job.state === "running"; i++) {
      await new Promise((r) => setTimeout(r, 100));
      d = await client.benchJob(job.id);
    }
    const solve = await client.get(d.trials[0]?.solveRunId ?? "");
    expect(solve.spec.resources).toMatchObject({ cpus: 2, memGB: 4 });
    expect(solve.spec.timeoutMin).toBe(5);
    expect(solve.usage?.peakMemGB).toBeGreaterThan(0);
    // The verify run keeps the adapter's own resources.
    const verify = await client.get(d.trials[0]?.verifyRunId ?? "");
    expect(verify.spec.resources.memGB).not.toBe(4);
    // Oracle runs say nothing about what a task needs: they are left out of the suggestions.
    expect((await client.benchUsage([job.id])).rows).toEqual([]);
  }, 30_000);

  it("deletes finished runs and whole jobs, and refuses what is not finished or belongs to a job", async () => {
    const run = await client.submit({
      backend: "process",
      snapshot: false,
      resources: { cpus: 1, memGB: 1 },
      command: ["sh", "-c", "echo hi > $ORBIT_OUTPUT/x; sleep 1"],
    });
    await expect(client.deleteRuns([run.id])).rejects.toThrow(/cancel it and wait/);
    let r = await client.wait(run.id, 30);
    for (let i = 0; i < 50 && r.cleanup === "pending"; i++) r = await client.wait(run.id, 5);
    expect(existsSync(join(paths.runs, run.id))).toBe(true);
    expect(await client.deleteRuns([run.id])).toEqual({ deleted: [run.id], leftovers: [] });
    expect(existsSync(join(paths.runs, run.id))).toBe(false);
    await expect(client.get(run.id)).rejects.toThrow(/not found/);
    await expect(client.deleteRuns([run.id])).rejects.toThrow(/not found/);

    const job = (await client.benchJobs()).find((j) => j.spec.benchmark === "ext");
    if (!job) throw new Error("ext job missing");
    const d = await client.benchJob(job.id);
    const ids = d.trials.flatMap((t) => [t.solveRunId, t.verifyRunId]).filter(Boolean) as string[];
    await expect(client.deleteRuns([ids[0] as string])).rejects.toThrow(/delete the job instead/);
    const out = await client.benchDeleteJob(job.id);
    expect(out.deleted.sort()).toEqual([...ids].sort());
    for (const id of ids) expect(existsSync(join(paths.runs, id))).toBe(false);
    await expect(client.benchJob(job.id)).rejects.toThrow(/not found/);
  }, 30_000);

  it("does not verify a solve whose Agent could not reach its model, unless rescored", async () => {
    await client.benchmarkPut({
      name: "ext-down",
      adapter: join(home, "adapter.cjs"),
      path: home,
      config: { agentFail: "1" },
    });
    const job = await client.benchSubmit({
      benchmark: "ext-down",
      methods: [{ name: "empty", agent: "empty" }],
    });
    const settled = async (ok: (d: Awaited<ReturnType<typeof client.benchJob>>) => boolean) => {
      let d = await client.benchJob(job.id);
      for (let i = 0; i < 300 && !ok(d); i++) {
        await new Promise((r) => setTimeout(r, 100));
        d = await client.benchJob(job.id);
      }
      return d;
    };
    const d = await settled((x) => x.job.state === "done" && !x.job.reportDue);
    expect(await client.benchReport(job.id)).toMatchObject({ revision: 1, deliverable: true });
    const t = d.trials[0];
    expect(t).toMatchObject({ verifyRunId: null });
    expect(t?.outcome).toMatchObject({ execution: "failed", evaluation: "invalid", score: null });
    expect(t?.outcome?.issues).toEqual([
      "Agent stopped: model_unreachable (workspace routing discovery failed)",
      "verify skipped",
    ]);
    expect(d.summary[0]?.valid).toBe(0);
    // An explicit rescore still verifies; the score is kept but not trusted.
    await client.benchRescore(job.id, {});
    const r = await settled((x) => !x.job.reportDue && x.trials.every((y) => y.state === "done"));
    expect(await client.benchReport(job.id)).toMatchObject({ revision: 2, deliverable: true });
    expect(r.trials[0]?.verifyRunId).toBeTruthy();
    expect(r.trials[0]?.outcome).toMatchObject({ evaluation: "invalid", score: 0 });
  }, 30_000);

  it("rescores finished trials from the saved solve output and keeps the earlier scoring", async () => {
    const job = await client.benchSubmit({
      benchmark: "ext",
      methods: [{ name: "oracle", agent: "oracle" }],
    });
    await expect(client.benchRescore(job.id, {})).rejects.toThrow(/is running/);
    const settled = async (ok: (d: Awaited<ReturnType<typeof client.benchJob>>) => boolean) => {
      let d = await client.benchJob(job.id);
      for (let i = 0; i < 300 && !ok(d); i++) {
        await new Promise((r) => setTimeout(r, 100));
        d = await client.benchJob(job.id);
      }
      return d;
    };
    const first = await settled(
      (d) => d.job.state === "done" && d.trials.every((t) => t.outcome?.cleanup === "done"),
    );
    const before = first.trials[0];
    if (!before?.solveRunId || !before.verifyRunId) throw new Error("trial without runs");
    expect(before.outcome?.score).toBe(7);
    const staging = join(paths.bench, job.id);
    expect(existsSync(staging)).toBe(false);

    const rescoreUrl = `${client.info.url}/api/v1/bench/jobs/${job.id}/rescore`;
    for (const [query, body, reason] of [
      ["?trials=nope", undefined, /JSON body/],
      ["", '{"trials":[', /invalid JSON/],
      ["", JSON.stringify({ trial: [before.id] }), /Unrecognized key/],
      ["", JSON.stringify({ methods: ["oracle"], task: ["nope"] }), /Unrecognized key/],
    ] as const) {
      const response = await fetch(rescoreUrl + query, {
        method: "POST",
        headers: {
          authorization: `Bearer ${client.info.token}`,
          "content-type": "application/json",
        },
        body,
      });
      const error = await response.json();
      expect(response.status).toBe(400);
      expect(error).toMatchObject({ error: expect.stringMatching(reason) });
    }
    expect((await client.benchJob(job.id)).trials).toEqual(first.trials);
    await expect(client.benchRescore(job.id, { tasks: ["nope"] })).rejects.toThrow(
      /not in job .*: task nope/,
    );
    expect(existsSync(staging)).toBe(false);
    symlinkSync(home, staging);
    await expect(client.benchRescore(job.id, {})).rejects.toThrow(/directory without symlinks/);
    expect((await client.benchJob(job.id)).trials).toEqual(first.trials);
    renameSync(staging, join(home, "redirected-staging"));
    // A changed grader, as seen through the solve output it reads.
    writeFileSync(join(paths.runs, before.solveRunId, "orbit", "output", "answer"), "5\n");
    const r = await client.benchRescore(job.id, { methods: ["oracle"] });
    expect(r).toEqual({ trials: [before.id], skipped: [] });
    const d = await settled((x) =>
      x.trials.every((t) => t.state === "done" && t.outcome?.cleanup === "done"),
    );
    const after = d.trials[0];
    expect(d.job.state).toBe("done");
    expect(after?.solveRunId).toBe(before.solveRunId);
    expect(after?.verifyRunId).not.toBe(before.verifyRunId);
    expect(after?.outcome).toMatchObject({ evaluation: "valid", score: 5 });
    expect(after?.history).toEqual([
      { verifyRunId: before.verifyRunId, outcome: before.outcome, endedAt: before.endedAt },
    ]);
    expect(d.summary[0]?.metrics.answer?.mean).toBe(5);
    expect(existsSync(staging)).toBe(false);

    // The earlier verify run still belongs to the job and goes with it.
    await expect(client.deleteRuns([before.verifyRunId])).rejects.toThrow(/delete the job instead/);
    for (let i = 0; i < 50; i++) {
      const runs = await client.list({ group: `bench-${job.id}` });
      if (runs.every((x) => x.cleanup !== "pending")) break;
      await new Promise((res) => setTimeout(res, 100));
    }
    const earlier = [before.solveRunId, before.verifyRunId];
    const current = [...earlier, after?.verifyRunId as string];
    for (const expected of [
      { expectedRuns: earlier },
      { expectedRuns: [...earlier, "different"] },
      { expectedRuns: [...earlier, before.solveRunId] },
      { expectedRuns: [...current, "extra"] },
      { expectedRuns: current, expectedTrials: d.trials.length + 1 },
    ]) {
      await expect(client.benchDeleteJob(job.id, expected)).rejects.toMatchObject({
        status: 409,
        message: expect.stringContaining("changed since confirmation"),
      });
    }
    await expect(client.benchDeleteJob(job.id, { expectedRuns: [""] })).rejects.toMatchObject({
      status: 400,
    });
    expect((await client.benchJob(job.id)).trials).toEqual(d.trials);
    for (const id of current) expect(existsSync(join(paths.runs, id))).toBe(true);
    const out = await client.benchDeleteJob(job.id, {
      expectedRuns: [current[2] as string, ...earlier],
      expectedTrials: d.trials.length,
    });
    expect(out.deleted.sort()).toEqual(current.sort());
  }, 30_000);
});
