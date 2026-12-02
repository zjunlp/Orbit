import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { Hono } from "hono";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { handle } from "../src/bench/adapter.ts";
import { catalogEntry } from "../src/bench/catalog.ts";
import { scenarioAdapter } from "../src/bench/scenario-adapter.ts";
import { SCENARIO_RUNTIME } from "../src/bench/scenario-runtime.ts";
import {
  createScenario,
  latestScenarioCalibration,
  previewScenario,
  readScenario,
  registeredScenarioDraft,
  scenarioCalibration,
} from "../src/bench/scenarios.ts";
import { planDigest } from "../src/bench/summary.ts";
import { resolveTaskFile, splitTasks, taskBenchmark } from "../src/bench/task-sets.ts";
import { registerScenarioCommands, scenarioInput } from "../src/cli/scenarios.ts";
import { OrbitClient } from "../src/client/index.ts";
import {
  AdapterRequest,
  AdapterSpecResponse,
  AdapterTasksResponse,
  BenchJob,
  type BenchJobDetail,
  Benchmark,
  BenchmarkInput,
  calibrationReport,
  Run,
  ScoreResult,
  Trial,
} from "../src/contracts/index.ts";
import { ScenarioDraft } from "../src/contracts/scenarios.ts";
import type { AppDeps } from "../src/daemon/app.ts";
import { errorResponse } from "../src/daemon/http.ts";
import { registerScenarioRoutes } from "../src/daemon/routes/scenarios.ts";
import { Store } from "../src/store/index.ts";
import { fixture as gateFixture } from "./fixtures/gate.ts";

let root: string;
const image = `sha256:${"a".repeat(64)}`;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "orbit-scenario-test-"));
});
afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(root, { recursive: true, force: true });
});
const paths = () => ({ home: join(root, "home"), data: join(root, "data") });
const example = () =>
  ScenarioDraft.parse({
    version: 1,
    title: "Join and reconcile records",
    image: "python:3.12-slim",
    tasks: [
      {
        id: "reconcile",
        title: "Reconcile updates",
        instruction: "Use input.json and save the latest record in result.json",
        inputs: [
          {
            path: "input.json",
            content:
              '[{"id":"x","revision":1,"active":true},{"id":"x","revision":2,"active":false}]',
          },
        ],
        expected: [{ path: "result.json", format: "json", content: '{"id":"x","active":false}' }],
      },
    ],
    provenance: { kind: "authored", note: "Explicit development fixture" },
  });
async function create(draft = example()) {
  const preview = previewScenario({ draft });
  return createScenario(
    paths(),
    {
      name: "fixture",
      directory: join(root, "scenario"),
      draft: preview.draft,
      expectedDigest: preview.digest,
    },
    async () => image,
  );
}

it("generates reproducible tasks and changes their content with the generation seed", () => {
  const input = {
    template: { kind: "data-processing", difficulty: "aggregate", tasks: 4, rows: 20, seed: 12 },
  };
  const a = previewScenario(input);
  expect(previewScenario(input)).toEqual(a);
  const b = previewScenario({ template: { ...input.template, seed: 13 } });
  expect(b.digest).not.toBe(a.digest);
  expect(a.taskCount).toBe(4);
  expect(a.draft.tasks[0]?.instruction).toContain("before filtering");
  expect(
    a.draft.tasks.every(
      (task) =>
        Object.keys(JSON.parse(task.expected[0]?.content ?? "")).join() === "north,south,west",
    ),
  ).toBe(true);
});

it("accepts CLI-authored definitions and exported preview envelopes without executing their contents", () => {
  const draft = example();
  draft.description = "中文输入与多行说明\nNo host commands are allowed.";
  const file = join(root, "draft.json");
  writeFileSync(file, JSON.stringify(draft));
  expect(scenarioInput(file, {})).toEqual({ draft });
  writeFileSync(file, JSON.stringify(previewScenario({ draft }), null, 2));
  expect(scenarioInput(file, {})).toEqual({ draft });
  writeFileSync(file, JSON.stringify({ ...draft, command: ["echo", "not allowed"] }));
  expect(() => scenarioInput(file, {})).toThrow();
});

it("rejects unsafe paths, duplicate identities, malformed references and UTF-8 overflow", () => {
  for (const path of ["../private", "/private", "a/../b", "a//b", "a/./b", "a\\b"])
    expect(() =>
      ScenarioDraft.parse({
        ...example(),
        tasks: [{ ...example().tasks[0], inputs: [{ path, content: "" }] }],
      }),
    ).toThrow();
  expect(() =>
    ScenarioDraft.parse({ ...example(), tasks: [...example().tasks, ...example().tasks] }),
  ).toThrow("unique");
  expect(() =>
    ScenarioDraft.parse({
      ...example(),
      tasks: [
        { ...example().tasks[0], expected: [{ path: "x", format: "json", content: "1e400" }] },
      ],
    }),
  ).toThrow("valid JSON");
  expect(() =>
    ScenarioDraft.parse({
      ...example(),
      tasks: [
        {
          ...example().tasks[0],
          inputs: [
            { path: "x", content: "" },
            { path: "x/y", content: "" },
          ],
        },
      ],
    }),
  ).toThrow("overlap");
  const oversized = {
    ...example(),
    tasks: Array.from({ length: 30 }, (_, index) => ({
      ...example().tasks[0],
      id: `case-${index}`,
      inputs: [{ path: "x", content: "中".repeat(60000) }],
    })),
  };
  expect(() => ScenarioDraft.parse(oversized)).toThrow("UTF-8");
});

it("creates immutable registered inputs and refuses drift, overwrite and symlink sources", async () => {
  const created = await create();
  const calibrate = `orbit bench scenario calibrate 'fixture' --expected-digest ${created.digest}`;
  expect(created.nextSteps).toContain(calibrate);
  expect(readFileSync(join(created.directory, "README.md"), "utf8")).toContain(calibrate);
  expect(BenchmarkInput.parse(created.definition).adapter).toBe("scenario");
  expect(created.image).toBe(image);
  expect(
    readScenario({ path: created.directory, config: { digest: created.digest } }).draft.image,
  ).toBe(image);
  await expect(create()).rejects.toThrow("already exists");
  const original = JSON.parse(readFileSync(join(created.directory, "scenario.json"), "utf8"));
  writeFileSync(
    join(created.directory, "scenario.json"),
    JSON.stringify({ ...original, title: "changed" }),
  );
  expect(() =>
    readScenario({ path: created.directory, config: { digest: created.digest } }),
  ).toThrow("changed");
  writeFileSync(join(created.directory, "scenario.json"), JSON.stringify(original));
  writeFileSync(join(created.directory, "runtime.py"), `${SCENARIO_RUNTIME}\nprint('changed')\n`);
  expect(() =>
    readScenario({ path: created.directory, config: { digest: created.digest } }),
  ).toThrow("trusted runtime");
  const draft = example();
  await expect(
    createScenario(
      paths(),
      { name: "other", directory: join(root, "other"), draft, expectedDigest: "0".repeat(64) },
      async () => image,
    ),
  ).rejects.toThrow("after preview");
  symlinkSync(root, join(root, "linked"));
  await expect(
    createScenario(
      paths(),
      {
        name: "other",
        directory: join(root, "linked", "new"),
        draft,
        expectedDigest: previewScenario({ draft }).digest,
      },
      async () => image,
    ),
  ).rejects.toThrow("symlink");
});

function scenarioListing(created: Awaited<ReturnType<typeof create>>, name = created.name) {
  const benchmark = Benchmark.parse({
    ...created.definition,
    name,
    createdAt: "2026-12-02T00:00:00Z",
    updatedAt: "2026-12-02T00:00:00Z",
  });
  const listing = AdapterTasksResponse.parse(
    handle(scenarioAdapter, { protocol: 1, op: "tasks", benchmark }),
  );
  return { benchmark, listing };
}

it("retains scenario identity, frozen version and taxonomy across the actual adapter contract", async () => {
  const created = await create();
  const { benchmark, listing } = scenarioListing(created);
  expect(listing.capabilities?.identity).toMatchObject({
    name: example().title,
    version: created.digest,
  });
  expect(listing.capabilities?.taxonomy).toMatchObject({
    domains: ["software"],
    taskTypes: ["information-processing"],
    interfaces: ["terminal", "file-edit"],
    scoringMethods: ["rule-check"],
  });
  const entry = catalogEntry(
    benchmark,
    { at: benchmark.createdAt, data: listing, error: null, refreshing: false },
    [],
    [],
  );
  expect(entry.identitySource).toBe("adapter");
  expect(entry.identity.version).toBe(created.digest);
  expect(entry.taxonomy?.domains).toEqual(["software"]);
  expect(taskBenchmark(benchmark, listing, null).identity).toEqual({
    id: entry.identity.id,
    version: created.digest,
    variant: null,
  });
});

it("groups aliases of one immutable scenario and distinguishes definitions regardless of registration names", async () => {
  const created = await create();
  const names = ["practice", "Practice", `${"a".repeat(55)}-v1`, `${"a".repeat(55)}-v2`];
  const identities = names.map(
    (name) => scenarioListing(created, name).listing.capabilities?.identity,
  );
  expect(identities.every(Boolean)).toBe(true);
  expect(new Set(identities.map((identity) => identity?.id)).size).toBe(1);
  const draft = example();
  draft.description = "A distinct immutable scenario definition";
  const other = await createScenario(
    paths(),
    {
      name: names[2],
      directory: join(root, "other-scenario"),
      draft,
      expectedDigest: previewScenario({ draft }).digest,
    },
    async () => image,
  );
  const original = identities[0];
  const changed = scenarioListing(other, names[3]).listing.capabilities?.identity;
  expect(changed?.id).not.toBe(original?.id);
  expect(changed?.version).not.toBe(original?.version);
  expect(scenarioListing(created).listing.capabilities?.identity).toEqual(original);
});

it("uses frozen scenario versions for gate provenance without inventing a Git commit", async () => {
  const created = await create();
  const { benchmark, listing } = scenarioListing(created);
  const scenarioId = listing.capabilities?.identity?.id;
  expect(scenarioId).toBeTruthy();
  const fixture = gateFixture();
  fixture.policy.gate.benchmark = scenarioId as string;
  for (const job of fixture.evidence.jobs) {
    job.spec.benchmark = benchmark.name;
    job.benchmarkSnapshot = benchmark;
    job.source = null;
    job.capabilities = listing.capabilities;
    const report = fixture.evidence.reports.find((item) => item.jobId === job.id);
    if (report) report.planDigest = planDigest(job);
  }
  expect(fixture.check().checks.find((check) => check.kind === "conditions")?.status).toBe("pass");
  for (const job of fixture.evidence.jobs)
    if (job.capabilities) job.capabilities = { ...job.capabilities, identity: undefined };
  fixture.policy.gate.benchmark = benchmark.name;
  expect(fixture.check().checks.find((check) => check.kind === "conditions")?.status).toBe(
    "insufficient",
  );
});

it("keeps old split evidence immutable and requires a new split after missing metadata is repaired", async () => {
  const created = await create();
  const { benchmark, listing } = scenarioListing(created);
  const legacy = structuredClone(listing);
  if (legacy.capabilities) {
    delete legacy.capabilities.identity;
    delete legacy.capabilities.taxonomy;
  }
  const frozen = splitTasks(
    listing.tasks,
    { evolve: 1, gate: 0, final: 0, seed: 1, out: "/unused" },
    taskBenchmark(benchmark, legacy, null),
  );
  const saved = JSON.stringify(frozen);
  const input = {
    content: frozen.content.evolve,
    sha256: frozen.manifest.files.evolve.sha256,
    frozen: { partition: "evolve" as const, manifest: frozen.manifest },
  };
  expect(() =>
    resolveTaskFile(input, [], listing.tasks, taskBenchmark(benchmark, listing, null)),
  ).toThrow("identity, version or settings differ");
  expect(JSON.stringify(frozen)).toBe(saved);
  const fresh = splitTasks(
    listing.tasks,
    { evolve: 1, gate: 0, final: 0, seed: 1, out: "/unused" },
    taskBenchmark(benchmark, listing, null),
  );
  expect(
    resolveTaskFile(
      {
        content: fresh.content.evolve,
        sha256: fresh.manifest.files.evolve.sha256,
        frozen: { partition: "evolve", manifest: fresh.manifest },
      },
      [],
      listing.tasks,
      taskBenchmark(benchmark, listing, null),
    ).record.frozen?.manifest.benchmark.identity.version,
  ).toBe(created.digest);
});

it("only mounts public inputs to CLI solves and returns standard Orbit contracts", async () => {
  const created = await create();
  const benchmark = {
    name: created.name,
    path: created.directory,
    config: { digest: created.digest },
  };
  const listing = AdapterTasksResponse.parse(
    handle(scenarioAdapter, { protocol: 1, op: "tasks", benchmark }),
  );
  expect(listing.capabilities?.conditions.scenarioDigest).toBe(created.digest);
  const req = AdapterRequest.parse({
    protocol: 1,
    op: "solve",
    benchmark,
    trial: {
      id: "trial",
      task: "reconcile",
      method: { name: "agent", agent: "codex", auth: "explicit-test-profile" },
      seed: 1,
      options: {},
      staging: join(root, "staging"),
      hostNetwork: false,
    },
  });
  const reply = AdapterSpecResponse.parse(handle(scenarioAdapter, req));
  expect(reply.spec.network).toBe(true);
  expect(reply.spec.agentTask?.instruction).not.toContain('"active":false');
  expect(reply.spec.mounts).toEqual([
    { source: join(root, "staging", "scenario-input"), target: "/scenario/input", mode: "ro" },
  ]);
  expect(readFileSync(join(root, "staging", "scenario-input", "input.json"), "utf8")).toBe(
    example().tasks[0]?.inputs[0]?.content,
  );
});

it("the real Python grader rejects wrong, missing, malformed, typed-different and linked outputs", async () => {
  const created = await create();
  const benchmark = {
    name: created.name,
    path: created.directory,
    config: { digest: created.digest },
  };
  const solve = join(root, "solve");
  const verify = join(root, "verify");
  mkdirSync(solve);
  mkdirSync(verify);
  const privateFile = join(root, "private.json");
  writeFileSync(
    privateFile,
    JSON.stringify({
      scenarioDigest: created.digest,
      task: "reconcile",
      expected: example().tasks[0]?.expected,
    }),
  );
  const run = (mode: string, output: string) => {
    const result = spawnSync(
      "python3",
      [join(created.directory, "runtime.py"), mode, privateFile, solve],
      { env: { ...process.env, ORBIT_OUTPUT: output }, encoding: "utf8" },
    );
    expect(result.status, result.stderr).toBe(0);
  };
  const grade = () => {
    run("verify", verify);
    return JSON.parse(readFileSync(join(verify, "result.json"), "utf8"));
  };
  expect(grade().score).toBe(0);
  run("wrong", solve);
  expect(grade().score).toBe(0);
  run("oracle", solve);
  expect(grade().score).toBe(1);
  writeFileSync(join(solve, "result.json"), '{"active":false,"id":"x"}');
  expect(grade().score).toBe(1);
  writeFileSync(join(solve, "result.json"), '{"active":0,"id":"x"}');
  expect(grade().score).toBe(0);
  writeFileSync(join(solve, "result.json"), Buffer.from([255, 254]));
  expect(grade().score).toBe(0);
  writeFileSync(join(solve, "result.json"), "x".repeat(2 * 1024 * 1024 + 1));
  expect(grade().score).toBe(0);
  rmSync(join(solve, "result.json"));
  symlinkSync(privateFile, join(solve, "result.json"));
  expect(grade().score).toBe(0);
  const req = {
    protocol: 1 as const,
    op: "score" as const,
    benchmark,
    trial: {
      id: "trial",
      task: "reconcile",
      method: { name: "oracle", agent: "oracle" },
      options: {},
      seed: 1,
      staging: join(root, "staging"),
      hostNetwork: false,
    },
    solve: { output: solve },
    verify: { output: verify },
  };
  expect(ScoreResult.parse(handle(scenarioAdapter, req as never))).toMatchObject({
    score: 0,
    invalid: false,
  });
  writeFileSync(join(verify, "result.json"), JSON.stringify({ ...grade(), task: "other" }));
  expect(ScoreResult.parse(handle(scenarioAdapter, req as never))).toMatchObject({
    score: null,
    invalid: true,
  });
});

it("compares JSON numbers by value while retaining boolean and container types", async () => {
  const draft = example();
  if (draft.tasks[0]?.expected[0])
    draft.tasks[0].expected[0].content = '{"count":1,"active":false}';
  const created = await create(draft);
  const solve = join(root, "solve");
  const verify = join(root, "verify");
  mkdirSync(solve);
  mkdirSync(verify);
  const payload = join(root, "private.json");
  writeFileSync(
    payload,
    JSON.stringify({
      scenarioDigest: created.digest,
      task: "reconcile",
      expected: draft.tasks[0]?.expected,
    }),
  );
  for (const [content, score] of [
    ['{"active":false,"count":1.0}', 1],
    ['{"active":0,"count":true}', 0],
    ['{"active":false,"count":NaN}', 0],
  ] as const) {
    writeFileSync(join(solve, "result.json"), content);
    const run = spawnSync(
      "python3",
      [join(created.directory, "runtime.py"), "verify", payload, solve],
      { env: { ...process.env, ORBIT_OUTPUT: verify }, encoding: "utf8" },
    );
    expect(run.status, run.stderr).toBe(0);
    expect(JSON.parse(readFileSync(join(verify, "result.json"), "utf8")).score).toBe(score);
  }
});

function calibrationFixture() {
  // Synthetic durable Run/Trial evidence; no Docker or model is involved in these regressions.
  const createdAt = "2026-01-01T00:00:00Z";
  const endedAt = "2026-01-01T00:01:00Z";
  const job = BenchJob.parse({
    id: "job",
    benchmarkSnapshot: {
      name: "fixture",
      adapter: "scenario",
      path: root,
      config: { digest: "a".repeat(64) },
      createdAt,
      updatedAt: createdAt,
    },
    spec: {
      benchmark: "fixture",
      tasks: ["task"],
      seeds: 2,
      options: { scenarioControl: "v1" },
      calibration: { rescore: true },
      methods: [
        { name: "empty", agent: "empty" },
        { name: "wrong", agent: "empty" },
        { name: "oracle", agent: "oracle" },
      ],
    },
    state: "done",
    createdAt,
    endedAt,
    rescore: { state: "done" },
  });
  const runs = new Map<string, Run>();
  const trials = job.spec.methods.flatMap(({ name: method }) =>
    [1, 2].map((seed) => {
      const id = `${method}-${seed}`;
      const solveRunId = `solve-${id}`;
      const original = `verify-original-${id}`;
      const verifyRunId = `verify-rescore-${id}`;
      for (const runId of [solveRunId, original, verifyRunId])
        runs.set(runId, cleanScenarioRun(runId));
      const outcome = {
        execution: "succeeded",
        evaluation: "valid",
        score: method === "oracle" ? 1 : 0,
        maxScore: 1,
        cleanup: "done",
        issues: [],
      };
      return Trial.parse({
        id,
        jobId: job.id,
        task: "task",
        method,
        seed,
        state: "done",
        solveRunId,
        verifyRunId,
        outcome,
        history: [{ verifyRunId: original, outcome, endedAt }],
        createdAt,
        endedAt,
      });
    }),
  );
  const detail: BenchJobDetail = { job, trials, summary: [] };
  const report = () => {
    const calibration = calibrationReport(detail.job, detail.trials);
    return scenarioCalibration(
      { ...detail, ...(calibration ? { calibration } : {}) },
      (id) => runs.get(id) ?? null,
    );
  };
  const first = trials[0] as Trial;
  const second = trials[1] as Trial;
  const history = first.history[0] as Trial["history"][number];
  const outcome = first.outcome as NonNullable<Trial["outcome"]>;
  const originalRun = runs.get(history.verifyRunId as string) as Run;
  const latestRun = runs.get(first.verifyRunId as string) as Run;
  const originalLease = originalRun.lease as NonNullable<Run["lease"]>;
  return {
    detail,
    runs,
    report,
    first,
    second,
    history,
    outcome,
    originalRun,
    latestRun,
    originalLease,
  };
}

function cleanScenarioRun(id: string): Run {
  const createdAt = "2026-01-01T00:00:00Z";
  const endedAt = "2026-01-01T00:01:00Z";
  return Run.parse({
    id,
    spec: { image, command: ["true"] },
    state: "succeeded",
    reason: null,
    exitCode: 0,
    node: "local",
    image,
    containerId: null,
    code: null,
    note: "",
    createdAt,
    startedAt: createdAt,
    endedAt,
    cleanup: "done",
    lease: {
      id: `lease-${id}`,
      runId: id,
      node: "local",
      gpuIds: [],
      cpus: 1,
      memGB: 1,
      state: "released",
      createdAt,
      releasedAt: endedAt,
    },
  });
}

it("requires the complete scenario control matrix and successful independent rescores", () => {
  const { detail, report } = calibrationFixture();
  expect(report()).toMatchObject({ passed: true, phase: "done" });
  expect(
    report().checks.find((check) => check.name === "all scenario controls independently rescored"),
  ).toMatchObject({ result: "passed" });
  const complete = [...detail.trials];
  for (const incomplete of [
    [],
    complete.filter((t) => t.method !== "oracle"),
    complete.filter((t) => t.seed === 1),
    [...complete.slice(1), complete[1] as Trial],
  ]) {
    detail.trials = incomplete;
    expect(report().passed).toBe(false);
    expect(
      report().checks.find((check) => check.name === "complete scenario control matrix")?.result,
    ).toBe("failed");
  }
});

it.each([
  [
    "all rescores refused",
    (fixture: ReturnType<typeof calibrationFixture>) => {
      fixture.detail.job.rescore = { state: "done", note: "rescore refused: solve output is gone" };
      for (const trial of fixture.detail.trials) trial.history = [];
    },
    "rescore refused",
  ],
  [
    "one rescore missing",
    (fixture: ReturnType<typeof calibrationFixture>) => {
      fixture.first.history = [];
    },
    "No completed rescore",
  ],
  [
    "skipped rescore",
    (fixture: ReturnType<typeof calibrationFixture>) => {
      fixture.detail.job.rescore = {
        state: "done",
        note: "1 trial(s) not rescored: is not finished",
      };
    },
    "not rescored",
  ],
  [
    "disabled rescore",
    (fixture: ReturnType<typeof calibrationFixture>) => {
      fixture.detail.job.spec.calibration = { noOracle: [], rescore: false };
    },
    "must request rescoring",
  ],
  [
    "reference excluded",
    (fixture: ReturnType<typeof calibrationFixture>) => {
      fixture.detail.job.spec.calibration = { noOracle: ["task"], rescore: true };
    },
    "must check every reference",
  ],
  [
    "initial evaluation invalid",
    (fixture: ReturnType<typeof calibrationFixture>) => {
      fixture.history.outcome.evaluation = "invalid";
    },
    "not a valid",
  ],
  [
    "latest evaluation invalid",
    (fixture: ReturnType<typeof calibrationFixture>) => {
      fixture.outcome.evaluation = "invalid";
    },
    "not a valid",
  ],
  [
    "initial score changed",
    (fixture: ReturnType<typeof calibrationFixture>) => {
      fixture.history.outcome.score = 1;
    },
    "expected control score",
  ],
  [
    "wrong score scale",
    (fixture: ReturnType<typeof calibrationFixture>) => {
      fixture.history.outcome.maxScore = 2;
    },
    "expected control score",
  ],
  [
    "missing completion",
    (fixture: ReturnType<typeof calibrationFixture>) => {
      fixture.history.endedAt = null;
    },
    "no completion record",
  ],
  [
    "same verifier reused",
    (fixture: ReturnType<typeof calibrationFixture>) => {
      fixture.first.verifyRunId = fixture.history.verifyRunId;
    },
    "own independent verification",
  ],
  [
    "solve used as verifier",
    (fixture: ReturnType<typeof calibrationFixture>) => {
      fixture.first.verifyRunId = fixture.first.solveRunId;
    },
    "own independent verification",
  ],
  [
    "verifier shared across cells",
    (fixture: ReturnType<typeof calibrationFixture>) => {
      fixture.second.verifyRunId = fixture.first.verifyRunId;
    },
    "own independent verification",
  ],
  [
    "missing original Run",
    (fixture: ReturnType<typeof calibrationFixture>) => {
      fixture.runs.delete(fixture.history.verifyRunId as string);
    },
    "is missing",
  ],
  [
    "failed verifier",
    (fixture: ReturnType<typeof calibrationFixture>) => {
      fixture.latestRun.state = "failed";
    },
    "did not succeed",
  ],
  [
    "failed cleanup",
    (fixture: ReturnType<typeof calibrationFixture>) => {
      fixture.originalRun.cleanup = "failed";
    },
    "cleanup failed",
  ],
  [
    "missing lease",
    (fixture: ReturnType<typeof calibrationFixture>) => {
      fixture.latestRun.lease = null;
    },
    "lease missing",
  ],
] as const)(
  "refuses scenario calibration with %s and explains the gap",
  (_name, change, reason) => {
    const fixture = calibrationFixture();
    change(fixture);
    const result = fixture.report();
    expect(result).toMatchObject({ passed: false, phase: "done" });
    expect(
      result.checks.find((check) => check.name === "all scenario controls independently rescored"),
    ).toMatchObject({ result: "failed", detail: expect.stringContaining(reason) });
  },
);

it("reports the frozen scenario version and distinguishes a missing legacy digest", () => {
  const fixture = calibrationFixture();
  expect(fixture.report().digest).toBe("a".repeat(64));
  const snapshot = fixture.detail.job.benchmarkSnapshot;
  if (!snapshot) throw new Error("missing fixture benchmark snapshot");
  snapshot.config = {};
  expect(fixture.report().digest).toBeNull();
  snapshot.config = { digest: "legacy-invalid-digest" };
  expect(fixture.report().digest).toBeNull();
});

it("keeps ordinary optional-rescore calibration semantics unchanged", () => {
  const fixture = calibrationFixture();
  for (const trial of fixture.detail.trials) trial.history = [];
  fixture.detail.job.rescore = { state: "done", note: "rescore refused: solve output is gone" };
  expect(calibrationReport(fixture.detail.job, fixture.detail.trials)?.calibrated).toBe(true);
  expect(fixture.report().passed).toBe(false);
});

it("uses live Run cleanup and leases without changing historical scoring snapshots", () => {
  const fixture = calibrationFixture();
  const history = fixture.history;
  const run = fixture.originalRun;
  history.outcome.cleanup = "pending";
  const saved = structuredClone(history);
  run.cleanup = "pending";
  fixture.originalLease.state = "active";
  expect(fixture.report()).toMatchObject({ passed: false, phase: "running" });
  run.cleanup = "done";
  expect(fixture.report()).toMatchObject({ passed: false, phase: "running" });
  fixture.originalLease.state = "released";
  expect(fixture.report()).toMatchObject({ passed: true, phase: "done" });
  expect(history).toEqual(saved);
  history.outcome.cleanup = "failed";
  expect(fixture.report().passed).toBe(true);
  history.outcome.evaluation = "invalid";
  expect(fixture.report().passed).toBe(false);
});

it("reopens only intact scenario registrations without changing the frozen source", async () => {
  const created = await create();
  const original = readFileSync(join(created.directory, "scenario.json"), "utf8");
  const benchmark = { ...created.definition, name: created.name };
  const bench = {
    benchmark: () =>
      Benchmark.parse({
        ...benchmark,
        createdAt: "2026-12-01T00:00:00Z",
        updatedAt: "2026-12-01T00:00:00Z",
      }),
  };
  const reopened = registeredScenarioDraft(bench, created.name);
  expect(reopened.digest).toBe(created.digest);
  expect(reopened.draft.image).toBe(image);
  expect(reopened.draft.tasks[0]?.expected).toEqual(example().tasks[0]?.expected);
  expect(readFileSync(join(created.directory, "scenario.json"), "utf8")).toBe(original);
  expect(() =>
    registeredScenarioDraft(
      { benchmark: () => ({ ...bench.benchmark(), adapter: "manifest" }) },
      created.name,
    ),
  ).toThrow("registered scenario");
  writeFileSync(
    join(created.directory, "scenario.json"),
    original.replace("Join and reconcile", "Changed and reconcile"),
  );
  expect(() => registeredScenarioDraft(bench, created.name)).toThrow(
    "Cannot reopen this frozen scenario",
  );
});

it("finds the latest calibration for the exact version beyond the global history window", async () => {
  // Synthetic controls and jobs; real SQLite selection, calibration logic, route, client and CLI.
  const created = await create();
  const store = new Store(join(root, "history.sqlite"));
  const benchmark = Benchmark.parse({ ...created.definition, createdAt: "", updatedAt: "" });
  const bench = {
    benchmark: () => benchmark,
    latestScenarioCalibrationJob: (name: string, digest: string) =>
      store.latestScenarioCalibrationJob(name, digest),
    job: (id: string): BenchJobDetail => {
      const job = store.getJob(id);
      if (!job) throw new Error("Missing fixture job");
      const trials = store.trials(id);
      const calibration = calibrationReport(job, trials);
      return { job, trials, summary: [], ...(calibration ? { calibration } : {}) };
    },
  };
  try {
    expect(latestScenarioCalibration(bench, created.name, cleanScenarioRun)).toEqual({
      benchmark: created.name,
      digest: created.digest,
      latest: null,
    });
    const job = BenchJob.parse({
      id: "old-passed",
      spec: {
        benchmark: created.name,
        tasks: ["reconcile"],
        seeds: 2,
        methods: [
          { name: "empty", agent: "empty" },
          { name: "wrong", agent: "empty" },
          { name: "oracle", agent: "oracle" },
        ],
        options: { scenarioControl: "v1" },
        calibration: { noOracle: [], rescore: true },
      },
      benchmarkSnapshot: benchmark,
      state: "done",
      createdAt: "2026-01-01T00:00:00Z",
      endedAt: "2026-01-01T00:01:00Z",
      rescore: { state: "done" },
    });
    store.putJob(job);
    for (const method of job.spec.methods)
      for (const seed of [1, 2]) {
        const outcome = {
          execution: "succeeded",
          evaluation: "valid",
          score: method.name === "oracle" ? 1 : 0,
          maxScore: 1,
          issues: [],
          cleanup: "done",
        };
        store.putTrial(
          Trial.parse({
            id: `${method.name}-${seed}`,
            jobId: job.id,
            task: "reconcile",
            method: method.name,
            seed,
            state: "done",
            solveRunId: `solve-${method.name}-${seed}`,
            verifyRunId: `rescore-${method.name}-${seed}`,
            outcome,
            history: [
              { verifyRunId: `original-${method.name}-${seed}`, outcome, endedAt: job.endedAt },
            ],
            createdAt: job.createdAt,
            endedAt: job.endedAt,
          }),
        );
      }
    store.tx(() => {
      for (let index = 0; index < 10001; index++)
        store.putJob({
          ...job,
          id: `unrelated-${index}`,
          createdAt: "2026-02-01T00:00:00Z",
          spec: { ...job.spec, benchmark: "unrelated" },
        });
    });
    expect(store.listJobs().some((item) => item.id === job.id)).toBe(false);
    expect(latestScenarioCalibration(bench, created.name, cleanScenarioRun).latest).toMatchObject({
      job: job.id,
      passed: true,
      phase: "done",
    });
    const newer = { ...job, createdAt: "2026-03-01T00:00:00Z" };
    store.putJob({
      ...newer,
      id: "other-version",
      benchmarkSnapshot: { ...benchmark, config: { digest: "b".repeat(64) } },
    });
    store.putJob({
      ...newer,
      id: "other-adapter",
      benchmarkSnapshot: { ...benchmark, adapter: "manifest" },
    });
    store.putJob({ ...newer, id: "ordinary-evaluation", spec: { ...job.spec, options: {} } });
    store.putJob({
      ...newer,
      id: "without-calibration",
      spec: { ...job.spec, calibration: undefined },
    });
    expect(latestScenarioCalibration(bench, created.name, cleanScenarioRun).latest?.job).toBe(
      job.id,
    );
    store.putJob({ ...newer, id: "newer-a", state: "running", endedAt: null });
    expect(latestScenarioCalibration(bench, created.name, cleanScenarioRun).latest).toMatchObject({
      job: "newer-a",
      phase: "running",
      passed: false,
    });
    store.putJob({ ...newer, id: "newer-z", state: "cancelled" });
    expect(latestScenarioCalibration(bench, created.name, cleanScenarioRun).latest).toMatchObject({
      job: "newer-z",
      phase: "done",
      passed: false,
    });
    const app = new Hono();
    registerScenarioRoutes(app, { bench, runs: { get: cleanScenarioRun } } as unknown as AppDeps);
    app.onError((error, c) => errorResponse(c, error));
    const response = await app.request(`/bench/scenarios/${created.name}/calibration`);
    expect(response.headers.get("cache-control")).toBe("no-store");
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) =>
      app.request(String(url).replace("/api/v1", ""), init),
    );
    const client = new OrbitClient({ url: "http://orbit.test", token: "fixture", pid: 0 });
    expect((await client.scenarioLatestCalibration(created.name)).latest?.job).toBe("newer-z");
    const command = new Command();
    const print = vi.fn();
    registerScenarioCommands(command, async () => client, print);
    await command.parseAsync(["scenario", "latest", created.name, "--json"], { from: "user" });
    expect(print.mock.calls[0]?.[1]).toMatchObject({
      digest: created.digest,
      latest: { job: "newer-z", passed: false },
    });
    expect(store.getJob("newer-z")).toEqual({ ...newer, id: "newer-z", state: "cancelled" });
    writeFileSync(join(created.directory, "scenario.json"), "{}");
    await expect(client.scenarioLatestCalibration(created.name)).rejects.toThrow(
      "Cannot reopen this frozen scenario",
    );
  } finally {
    store.close();
  }
});

it("refuses to save a derived draft over its frozen parent and leaves the package unchanged", async () => {
  const parent = await create();
  const originals = new Map(
    parent.files.map((file) => [file, readFileSync(join(parent.directory, file))]),
  );
  const original = readScenario({
    path: parent.directory,
    config: { digest: parent.digest },
  }).draft;
  const draft = {
    ...original,
    title: "Derived practice",
    provenance: { ...original.provenance, parentDigest: parent.digest },
  };
  await expect(
    createScenario(
      paths(),
      {
        name: "derived",
        directory: parent.directory,
        draft,
        expectedDigest: previewScenario({ draft }).digest,
      },
      async () => image,
    ),
  ).rejects.toThrow("already exists");
  for (const [file, content] of originals)
    expect(readFileSync(join(parent.directory, file))).toEqual(content);
});
