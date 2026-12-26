import { Command } from "commander";
import { expect, it, vi } from "vitest";
import { jobTimeline, timelineRun } from "../src/bench/timeline.ts";
import { registerBenchJobs } from "../src/cli/bench-jobs.ts";
import { buildProfiles } from "../src/cli/bench-timing.ts";
import { resourceSample } from "../src/cli/resource-samples.ts";
import { OrbitClient } from "../src/client/index.ts";
import {
  BenchJob,
  BenchReport,
  BenchTimeline,
  Ledger,
  Run,
  type RunEvent,
  type SchedulingDecision,
  Trial,
} from "../src/contracts/index.ts";

function fixture() {
  const run = Run.parse({
    id: "r",
    spec: {
      image: "x",
      command: ["true"],
      tags: { phase: "solve" },
      resources: { cpus: 2, memGB: 4 },
    },
    state: "succeeded",
    reason: null,
    exitCode: 0,
    node: "n",
    image: null,
    containerId: null,
    lease: null,
    code: null,
    cleanup: "done",
    note: "",
    createdAt: "2026-12-13T00:00:00.000Z",
    startedAt: "2026-12-13T00:00:12.000Z",
    endedAt: "2026-12-13T00:01:12.000Z",
    usage: { samples: 3, peakMemGB: 0.5, peakCpus: 1.5, meanCpus: 0.5, peakGpuMemGB: null },
  });
  const ev = (seq: number, at: string, kind: string, message: string): RunEvent => ({
    seq,
    runId: "r",
    at: `2026-12-13T00:${at}.000Z`,
    kind,
    message,
  });
  const events = [
    ev(1, "00:00", "submitted", "no snapshot"),
    ev(2, "00:01", "waiting", "waiting for 2 starting run(s)"),
    ev(3, "00:05", "waiting", "waiting for 2 starting run(s)"),
    ev(4, "00:10", "leased", "no GPUs"),
    ev(5, "01:15", "cleanup", "removed 1 service container(s)"),
    ev(6, "01:20", "cleanup", "process and child Docker resources gone, lease released"),
  ];
  const trial = Trial.parse({
    id: "j.1",
    jobId: "j",
    task: "t",
    method: "m",
    seed: 1,
    state: "done",
    solveRunId: "r",
    verifyRunId: null,
    outcome: null,
    createdAt: "2026-12-13T00:00:00.000Z",
    endedAt: null,
  });
  return { run, events, trial, ev };
}

it("derives queueing, start, run and cleanup times from a Run's own records", () => {
  const { run, events, trial } = fixture();
  expect(timelineRun(run, events, [trial])).toMatchObject({
    phase: "solve",
    trials: ["j.1"],
    tasks: ["t"],
    requested: { cpus: 2, memGB: 4, gpus: 0 },
    usage: { peakCpus: 1.5, peakMemGB: 0.5 },
    seconds: { queue: 10, start: 2, run: 60, cleanup: 8 },
    waitedFor: ["waiting for 2 starting run(s)"],
  });
});

const decision: SchedulingDecision = {
  id: "r",
  policy: "lookahead",
  choices: {
    fifo: "a",
    "chain-rr": "a",
    "sjf-cp": "r",
    "ready-best-fit": "a",
    "gap-only": "a",
    "feedback-first": "a",
    "no-feedback": "r",
    lookahead: "r",
  },
  projections: [
    { id: "r", barrierMs: 1000, finishMs: 2500 },
    { id: "a", barrierMs: 1500, finishMs: 3000 },
  ],
  feasibleChains: 2,
  feasibleRuns: 3,
  slots: 1,
  planningMs: 1.25,
  computeMs: 0.5,
};

it("keeps valid scheduling evidence while ignoring corrupt and unrelated events", () => {
  const { run, events, ev } = fixture();
  for (const bad of [
    "{",
    "null",
    JSON.stringify({ ...decision, choices: {} }),
    JSON.stringify({ ...decision, id: "a" }),
  ]) {
    events.push(ev(events.length + 1, "00:10", "scheduling", bad));
    const row = timelineRun(run, events, []);
    expect(row.scheduling).toBeUndefined();
    expect(row.seconds.cleanup).toBe(8);
  }
  events.push(ev(events.length + 1, "00:10", "scheduling", JSON.stringify(decision)));
  expect(timelineRun(run, events, []).scheduling).toEqual(decision);
});

it("keeps a historical decision with a retired policy and a smaller choice set", () => {
  const { run, events, ev } = fixture();
  const legacy = { ...decision, policy: "retired", choices: { retired: "r" } };
  events.push(ev(7, "00:10", "scheduling", JSON.stringify(legacy)));
  expect(timelineRun(run, events, []).scheduling).toEqual(legacy);
});

function timelineCli(data: BenchTimeline) {
  const client = new OrbitClient({ url: "http://127.0.0.1:7717", token: "fixture", pid: 1 });
  const timeline = vi.spyOn(client, "benchTimeline").mockResolvedValue(data);
  async function invoke(...flags: string[]) {
    const cli = new Command();
    let output: unknown;
    registerBenchJobs(
      cli,
      async () => client,
      (json, value, text) => {
        output = json ? value : text();
      },
    );
    await cli.parseAsync(["timeline", "j", ...flags], { from: "user" });
    return output;
  }
  return { timeline, invoke };
}

it("preserves structure decisions and counts only declared successors for work coverage", async () => {
  const { run, events, ev } = fixture();
  const next = { stage: "train", gate: "generate", solves: 2, separateVerifies: 0 };
  const modes = ["coverage", "rotation", "visible", "work", "work-gap"];
  const runs = modes.map((mode) => {
    const ranked = mode === "work" || mode === "work-gap";
    const referenceId = ranked ? "other" : mode;
    const scheduling = {
      ...decision,
      id: mode,
      policy: "structure-first",
      choices: { "coverage-first": referenceId, "structure-first": mode },
      structure: { mode, referenceId, comparableBatches: ranked ? 2 : 0 },
      projections: [],
      forecast: {
        solveSamples: ranked ? 1 : 0,
        verifySamples: 0,
        workSamples: 0,
        opportunities: 0,
        continuations: 0,
        ...(ranked && { solveMs: 100 }),
        structure: {
          firstSolveLeased: mode !== "coverage",
          ...(mode === "visible" ? { kind: "terminal" } : { kind: "conditional", next }),
          ...(ranked && { workMs: 200 }),
          ...(mode === "work-gap" && { gapMs: 25 }),
        },
      },
    };
    const event = { ...ev(7, "00:10", "scheduling", JSON.stringify(scheduling)), runId: mode };
    const row = timelineRun({ ...run, id: mode }, [...events, event], []);
    expect(row.scheduling).toEqual(scheduling);
    return row;
  });
  const data = BenchTimeline.parse({
    jobId: "j",
    createdAt: run.createdAt,
    endedAt: run.endedAt,
    runs: [...runs, { ...timelineRun(run, events, []), scheduling: decision }],
  });
  const { invoke } = timelineCli(data);
  const summary = await invoke();
  expect(summary).toContain("Structure · 1 first solves · 1 rotations · 2 ranked · 1 visible");
  expect(summary).toContain("structure-first vs coverage-first · differ in 2/5 comparisons");
  expect(summary).toContain("Dispatch estimates · structuralWork 2/4 · solve 2/5 · next 0/5");
  expect(JSON.parse(JSON.stringify(await invoke("--json")))).toEqual(data);
});

it("summarizes multi-chain comparisons without counting fallbacks or changing JSON", async () => {
  const { run, events } = fixture();
  const row = timelineRun(run, events, []);
  const data = BenchTimeline.parse({
    jobId: "j",
    createdAt: run.createdAt,
    endedAt: run.endedAt,
    runs: [
      { ...row, scheduling: decision },
      {
        ...row,
        runId: "s",
        scheduling: { ...decision, id: "s", projections: [], fallback: "budget" },
      },
      {
        ...row,
        runId: "t",
        scheduling: { ...decision, id: "t", projections: [], feasibleChains: 1 },
      },
      { ...row, runId: "u" },
    ],
  });
  const { timeline, invoke } = timelineCli(data);
  const summary = await invoke();
  expect(summary).toContain("3 decisions · 2 with ≥2 feasible chains");
  expect(summary).toContain("lookahead vs feedback-first · differ in 1/1 comparisons");
  expect(summary).not.toContain("online-lpt");
  expect(summary).not.toContain("caas-adapted");
  expect(summary).not.toContain("Dispatch estimates");
  expect(summary).not.toContain("Adaptive Docker limit");
  expect(summary).toContain("3.75 ms planning total");
  expect(await invoke("--json")).toEqual(data);
  timeline.mockResolvedValue({ ...data, runs: data.runs.slice(1) });
  expect(await invoke()).toContain("no comparable decisions");
  timeline.mockResolvedValue({
    ...data,
    runs: [{ ...row, scheduling: { ...decision, choices: { lookahead: "r" } } }],
  });
  expect(await invoke()).toContain("no comparable decisions");
  const choices = { ...decision.choices, "online-lpt": "r", "caas-adapted": "r" };
  const modern = BenchTimeline.parse({
    ...data,
    runs: [
      {
        ...row,
        scheduling: {
          ...decision,
          policy: "caas-adapted",
          choices: { ...choices, fifo: "r" },
          fallback: "missing-progress",
          fallbacks: { "caas-adapted": "missing-progress" },
        },
      },
      {
        ...row,
        runId: "s",
        scheduling: {
          ...decision,
          id: "s",
          policy: "online-lpt",
          choices: { ...choices, "online-lpt": "s" },
          fallbacks: { lookahead: "budget" },
          projections: [],
        },
      },
      {
        ...row,
        runId: "t",
        scheduling: {
          ...decision,
          id: "t",
          policy: "caas-adapted",
          choices: { "caas-adapted": "t" },
          fallbacks: {},
        },
      },
    ],
  });
  timeline.mockResolvedValue(modern);
  const compared = await invoke();
  expect(compared).toContain("lookahead vs feedback-first · differ in 1/1 comparisons");
  expect(compared).toContain("online-lpt vs fifo · differ in 1/2 comparisons");
  expect(compared).toContain("caas-adapted vs fifo · differ in 1/1 comparisons");
  expect(await invoke("--json")).toEqual(modern);
  const cold = {
    solveSamples: 0,
    verifySamples: 0,
    opportunities: 0,
    continuations: 0,
    workSamples: 0,
  };
  const learned = {
    ...cold,
    solveSamples: 1,
    solveMs: 100,
    opportunities: 2,
    continuations: 1,
    workSamples: 1,
    next: { gapMs: 5, workMs: 300, probability: 0.5 },
  };
  const adaptive = { limit: 4, initial: 4, ceiling: 16, step: 2, windowSec: 120 };
  const online = BenchTimeline.parse({
    ...data,
    runs: [
      {
        ...row,
        scheduling: { ...decision, adaptive, forecast: cold, fallback: "missing-duration" },
      },
      { ...row, runId: "s", scheduling: { ...decision, id: "s", forecast: learned } },
      {
        ...row,
        runId: "v",
        phase: "verify",
        scheduling: {
          ...decision,
          id: "v",
          adaptive: { ...adaptive, limit: 6 },
          forecast: learned,
        },
      },
      { ...row, runId: "u", scheduling: { ...decision, id: "u" } },
    ],
  });
  timeline.mockResolvedValue(online);
  const dispatches = await invoke();
  expect(dispatches).toContain("Dispatch estimates · solve 1/2 · verify 0/1 · next 2/3");
  expect(dispatches).toContain("Adaptive Docker limit at dispatch · 4–6 · 2/4 decisions");
  expect(dispatches).not.toContain("Adaptive inference limit");
  expect(dispatches).not.toContain("Latest window");
  expect(await invoke("--json")).toEqual(online);
  timeline.mockResolvedValue({ ...online, runs: online.runs.slice(0, 1) });
  expect(await invoke()).toContain("Adaptive Docker limit at dispatch · 4 · 1/1 decisions");
  timeline.mockResolvedValue({ ...data, runs: [row] });
  expect(await invoke()).not.toContain("Scheduling");
});

it("keeps host and inference ranges independent across mixed dispatch snapshots", async () => {
  const { run, events } = fixture();
  const row = timelineRun(run, events, []);
  const host = { limit: 8, ceiling: 16, initial: 4, step: 2, windowSec: 120 };
  function dual(id: string, at: string, limit: number) {
    const adaptive = {
      ...host,
      version: 4,
      inference: { limit, ceiling: 6, initial: 3 },
      last: {
        at,
        elapsedMs: 120000,
        from: 8,
        to: 8,
        reason: "hold",
        backlogged: true,
        activeDockerRuns: 8,
        validTrials: 1,
        invalidTrials: 0,
        completedRuns: 1,
        ooms: 0,
        cpuPct: 50,
        memoryAvailablePct: 50,
        metric: "trials",
        ratePerMinute: 0.5,
        ioState: "missing",
        inference: {
          from: limit + 1,
          to: limit,
          active: limit + 1,
          completedRuns: 1,
          reason: "rollback",
          blockedMs: 1000,
          drainingMs: 0,
          pressure: ["inference-queue"],
        },
      },
    };
    return { ...row, runId: id, scheduling: { ...decision, id, adaptive } };
  }
  const data = BenchTimeline.parse({
    jobId: "j",
    createdAt: run.createdAt,
    endedAt: run.endedAt,
    runs: [
      dual("latest", "2026-12-13T00:00:12.000Z", 2),
      { ...row, scheduling: { ...decision, adaptive: { ...host, limit: 4 } } },
      dual("older", run.createdAt, 3),
    ],
  });
  const { invoke } = timelineCli(data);
  const summary = await invoke();
  expect(summary).toContain("Adaptive Docker limit at dispatch · 4–8 · 3/3 decisions");
  expect(summary).toContain("Adaptive inference limit at dispatch · 2–3 · 2/3 decisions");
  expect(summary).toContain("Latest window seen at dispatch · 2026-12-13T00:00:12.000Z");
  expect(summary).toContain(
    "Docker 8 → 8 (hold) · I/O missing · Inference 3 → 2 (rollback) · inference pressure inference-queue",
  );
  expect(await invoke("--json")).toEqual(data);
});

it("reports an unknown queue owner and single-slot probe from the same dispatch snapshot", async () => {
  const { run, events } = fixture();
  const row = timelineRun(run, events, []);
  const adaptive = {
    limit: 2,
    ceiling: 16,
    initial: 4,
    step: 2,
    windowSec: 60,
    version: 5,
    attributeQueue: true,
    recoverFloor: true,
    inference: { limit: 3, ceiling: 6, initial: 3 },
    last: {
      at: run.createdAt,
      elapsedMs: 60000,
      from: 1,
      to: 2,
      reason: "probe",
      backlogged: true,
      activeDockerRuns: 1,
      validTrials: 0,
      invalidTrials: 0,
      completedRuns: 0,
      ooms: 0,
      cpuPct: 30,
      memoryAvailablePct: 60,
      metric: "trials",
      ratePerMinute: 0,
      floorWindows: 3,
      floorProbe: true,
      queuePeak: 1,
      waiting: 0,
      inference: {
        from: 3,
        to: 3,
        reason: "hold",
        active: 1,
        completedRuns: 0,
        blockedMs: 0,
        drainingMs: 0,
        queueScope: "unknown",
        queueState: "peak",
      },
    },
  };
  const data = BenchTimeline.parse({
    jobId: "j",
    createdAt: run.createdAt,
    endedAt: run.endedAt,
    runs: [{ ...row, scheduling: { ...decision, adaptive } }],
  });
  const { invoke } = timelineCli(data);
  const summary = await invoke();
  expect(summary).toContain("single-slot windows 3 · single-slot probe");
  expect(summary).toContain("queue state peak · queue ownership unknown");
  expect(summary).not.toContain("external");
  expect(summary).not.toContain("local waiting");
  expect(data.runs[0]?.scheduling?.adaptive).toEqual(adaptive);
  expect(await invoke("--json")).toEqual(data);
});

it("reports delivery estimates separately from historical successor coverage", async () => {
  const { run, events, ev } = fixture();
  const rows = ["delivery-fraction", "delivery-work", "first-due", "measurement"].map((mode) => {
    const scheduling = {
      ...decision,
      policy: "delivery-first",
      id: mode,
      choices: { "structure-first": "old", "delivery-first": mode },
      structure: {
        mode,
        comparableBatches: 2,
        referenceId: "old",
        delivery: {
          solves: 2,
          separateVerifies: 3,
          total: 4,
          measurement: 0,
          direct: true,
          ...(mode === "delivery-work" && { remainingMs: 210 }),
        },
      },
    };
    const event = { ...ev(8, "00:10", "scheduling", JSON.stringify(scheduling)), runId: mode };
    const row = timelineRun({ ...run, id: mode }, [...events, event], []);
    expect(row.scheduling).toEqual(scheduling);
    return row;
  });
  const { invoke } = timelineCli(
    BenchTimeline.parse({ jobId: "j", createdAt: run.createdAt, endedAt: run.endedAt, runs: rows }),
  );
  const result = await invoke();
  expect(result).toContain(
    "Delivery · 1 first solves due · 1 by measurement · 1 by fraction · 1 by work",
  );
  expect(result).toContain("delivery-first vs structure-first · differ in 4/4 comparisons");
  expect(result).toContain("deliveryWork 1/2");
});

const instant = (s: number) => new Date(s * 1000).toISOString();
function sampleTrace() {
  const job = BenchJob.parse({
    id: "job",
    spec: { benchmark: "fixture", methods: [{ name: "m", agent: "empty" }] },
    state: "done",
    createdAt: instant(0),
    endedAt: instant(29),
  });
  const row = (
    id: string,
    phase: string,
    queued: number,
    leased: number,
    end: number,
    release: number,
  ) =>
    Run.parse({
      id,
      spec: { image: "x", command: ["true"], tags: { phase } },
      state: "succeeded",
      reason: null,
      exitCode: 0,
      node: "n",
      image: null,
      containerId: null,
      code: null,
      lease: {
        id,
        runId: id,
        node: "n",
        gpuIds: [],
        cpus: 1,
        memGB: 1,
        state: "released",
        createdAt: instant(leased),
        releasedAt: instant(release),
      },
      cleanup: "done",
      note: "",
      createdAt: instant(queued),
      startedAt: instant(leased + 2),
      endedAt: instant(end),
      usage: {
        samples: 0,
        memorySamples: 1,
        peakMemGB: 0.4,
        peakCpus: 0,
        meanCpus: 0,
        peakGpuMemGB: null,
        ioReadBytes: 0,
        ioWriteBytes: 42,
        ioSamples: 1,
      },
      phases: [{ name: "collect", state: "failed", reason: "sensitive text" }],
    });
  const trials = ["a", "b"].map((id) =>
    Trial.parse({
      id,
      jobId: job.id,
      task: id,
      method: "m",
      seed: 1,
      state: "done",
      solveRunId: "s",
      verifyRunId: id,
      outcome: {
        execution: "succeeded",
        evaluation: id === "a" ? "valid" : "invalid",
        score: null,
        maxScore: 1,
        issues: [],
        cleanup: "done",
      },
      createdAt: instant(0),
      endedAt: instant(29),
    }),
  );
  const report = BenchReport.parse({
    jobId: job.id,
    revision: 1,
    createdAt: instant(32),
    reason: "finished",
    deliverable: true,
    planDigest: "x",
    aggregator: "mean",
    metric: "score",
    official: null,
    methods: [],
  });
  const runs = [
    row("s", "solve", 0, 5, 12, 16),
    row("a", "verify", 13, 13, 18, 20),
    row("b", "verify", 13, 20, 29, 30),
  ];
  const events = (runId: string) =>
    runId === "s"
      ? [
          {
            seq: 1,
            runId,
            at: instant(1),
            kind: "waiting",
            message: "waiting for memory (1/2 GB free)",
          },
          {
            seq: 2,
            runId,
            at: instant(2),
            kind: "waiting",
            message: "waiting for memory (0/2 GB free)",
          },
          {
            seq: 3,
            runId,
            at: instant(4),
            kind: "waiting",
            message: "waiting for 4 starting run(s)",
          },
          { seq: 4, runId, at: instant(6), kind: "leased", message: "no GPUs" },
          { seq: 5, runId, at: instant(11), kind: "command", message: "not exported" },
        ]
      : [];
  return {
    runs,
    job,
    report,
    trials,
    build: () => BenchTimeline.parse(jobTimeline(job, runs, events, trials, () => report)),
  };
}

it("measures shared work once, distinguishes wall time, queue segments, outcomes and publication", async () => {
  const trace = sampleTrace().build();
  expect(trace.analysis).toMatchObject({
    complete: true,
    executionSeconds: 30,
    peakLeases: 2,
    meanLeases: 28 / 30,
    lastTrialSeconds: 10,
    publicationSeconds: 2,
    measuredRuns: 3,
    validExecuted: 1,
    validPerHour: 112.5,
  });
  const solve = trace.runs[0];
  expect(solve?.measurement?.waits).toMatchObject([
    { category: "unattributed", seconds: 1 },
    { category: "memory", seconds: 3 },
    { category: "startup", seconds: 1 },
  ]);
  expect(solve?.measurement?.seconds).toMatchObject({ lease: 11, command: 4, postCommand: 1 });
  expect(JSON.stringify(trace)).not.toContain("sensitive text");
  const profiles = await buildProfiles([trace]);
  expect(profiles.profiles[0]).toMatchObject({
    shared: true,
    runs: 1,
    peakCpus: { n: 0, p50: null, p95: null },
    peakMemGB: { n: 1, p50: 0.4 },
    ioReadBytes: { p95: 0 },
    queueReasons: { unattributed: 1, memory: 3, startup: 1 },
  });
  await expect(buildProfiles([trace, trace])).rejects.toThrow("Duplicate Run");
});

it("withholds full timing and goodput for open leases, remote work or imported samples", async () => {
  const { runs, job, build, trials } = sampleTrace();
  const first = runs[0];
  if (!first?.lease || !trials[0]) throw new Error("missing fixture");
  first.remote = true;
  expect(build().analysis?.complete).toBe(false);
  first.remote = false;
  trials[0].source = { jobId: "another", trialId: "source" };
  expect(build().analysis?.validExecuted).toBe(0);
  expect(build().analysis?.validPerHour).toBeNull();
  delete trials[0].source;
  trials[0].state = "solving";
  expect(build().analysis?.report).toBeNull();
  trials[0].state = "done";
  job.reportDue = { reason: "rescore" };
  expect(build().analysis?.report).toBeNull();
  first.cleanup = "pending";
  first.lease.state = "active";
  first.lease.releasedAt = null;
  const trace = build();
  expect(trace.analysis).toMatchObject({
    complete: false,
    executionSeconds: null,
    peakLeases: null,
    lastTrialSeconds: null,
    measuredRuns: 2,
  });
  expect((await buildProfiles([trace])).excluded).toBe(1);
  first.lease.createdAt = instant(-1);
  expect(build().runs[0]?.seconds.queue).toBeNull();
});

it("projects sampled capacity and run usage without filesystem and process diagnostics", () => {
  const { runs } = sampleTrace();
  const sample = resourceSample(
    Ledger.parse({
      resources: {
        node: "n",
        probedAt: instant(5),
        gpus: [],
        gpuError: "sensitive text",
        cpu: { count: 4, load1: 1, busy: 1, usedByRunCpus: { s: 0 } },
        memory: { totalGB: 8, availableGB: 6 },
        disk: { totalGB: 12, freeGB: 10, path: "sensitive text" },
      },
      leases: [{ ...runs[0]?.lease, state: "active", releasedAt: null }],
      queued: [{ runId: "v", reason: "sensitive text" }],
    }),
  );
  expect(sample).toMatchObject({
    probedAt: instant(5),
    queued: ["v"],
    gpuProbeFailed: true,
    leases: [{ runId: "s", observedCpus: 0, observedAnonGB: null }],
  });
  expect(JSON.stringify(sample)).not.toContain("sensitive text");
});
