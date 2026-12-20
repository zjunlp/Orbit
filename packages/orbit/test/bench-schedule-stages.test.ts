import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { attachHarborStages, enrichScheduleRun } from "../src/bench/schedule-stages.ts";
import { BenchJob, Run, type RunEvent, type ScheduleRun, Trial } from "../src/contracts/index.ts";
import { validateScheduleTrace } from "../src/contracts/schedule-trace.ts";

const iso = (n: number) => new Date(n).toISOString();
const interval = (start: number, end: number) => ({
  started_at: iso(start),
  finished_at: iso(end),
});
const row = (): ScheduleRun => ({
  id: "run",
  state: "succeeded",
  result: "succeeded",
  trialIds: ["j.1"],
  phase: "solve",
  submittedMs: 1,
  leasedMs: 10,
  releasedMs: 90,
  spans: [
    { kind: "start", startMs: 10, endMs: 20 },
    { kind: "solve", startMs: 20, endMs: 85, label: "Runner (includes verification)" },
    { kind: "cleanup", startMs: 85, endMs: 90 },
  ],
});
const check = (r: ScheduleRun) =>
  validateScheduleTrace({
    format: "orbit.schedule",
    version: 3,
    title: "test",
    startMs: 0,
    endMs: 100,
    runs: [r],
  });
const job = BenchJob.parse({
  id: "j",
  spec: { benchmark: "b", tasks: ["t"], methods: [{ name: "candidate", agent: "empty" }] },
  state: "done",
  createdAt: iso(0),
  endedAt: iso(90),
});
function run(overrides: Partial<Run> = {}) {
  return Run.parse({
    id: "run",
    spec: {
      image: "image",
      command: ["test"],
      workload: {
        chain: "mock_GEPA.a",
        batch: "gepa-1-screen",
        progress: { rounds: 0, sumMs: 0, releasedAtMs: 0 },
      },
    },
    state: "succeeded",
    reason: null,
    exitCode: 0,
    node: "node",
    image: null,
    containerId: null,
    lease: null,
    code: null,
    cleanup: "done",
    note: "",
    createdAt: iso(1),
    startedAt: iso(20),
    endedAt: iso(85),
    ...overrides,
  });
}
function event(t: number, message: string, kind = "waiting"): RunEvent {
  return { runId: "run", seq: t, at: iso(t), kind, message };
}
it("uses recorded progress and decisions and clips the actual gate changes to the queue", () => {
  const r = row();
  const decision = {
    id: "run",
    policy: "caas",
    choices: { caas: "run" },
    projections: [],
    feasibleRuns: 1,
    feasibleChains: 1,
    slots: 1,
    planningMs: 0,
  };
  enrichScheduleRun(
    r,
    run(),
    [
      event(0, "waiting for CPUs (stale)"),
      event(2, "waiting for 8 starting run(s) (at most 8 start at once; ORBIT_MAX_STARTING)"),
      event(3, "waiting for 8 starting run(s)"),
      event(5, "waiting for CPUs (private)"),
      event(4, "waiting for Docker concurrency (36/36 active; includes cleanup)"),
      event(6, "waiting for static-split chain PRIVATE memory quota"),
      event(7, "waiting for GPUs (0/1)"),
      event(8, "private"),
      event(8, "waiting for memory (private)"),
      event(9, "private"),
      event(10, "waiting for CPUs (private)"),
      event(11, "{invalid", "scheduling"),
      event(12, JSON.stringify(decision), "scheduling"),
    ],
    [],
    job,
    100,
  );
  expect(r).toMatchObject({ benchmark: "b", method: "GEPA", policy: "caas", round: 0 });
  expect(r.waits?.map((w) => [w.startMs, w.endMs, w.reason])).toEqual([
    [2, 4, "starting"],
    [4, 5, "concurrency"],
    [5, 6, "cpu"],
    [6, 7, "quota"],
    [7, 8, "gpu"],
    [8, 9, "memory"],
    [9, 10, "other"],
  ]);
  expect(JSON.stringify(check(r))).not.toMatch(/private/i);
});

it("does not backfill unobserved queue changes or infer a method from a substring", () => {
  for (const cancelledMs of [undefined, 6]) {
    const r: ScheduleRun = { id: "run", phase: "solve", submittedMs: 1, cancelledMs, spans: [] };
    const request = run({ state: cancelledMs ? "cancelled" : "queued" });
    request.spec.workload = { chain: "notgepa", batch: "r3" };
    enrichScheduleRun(r, request, [event(2, "waiting for GPU memory (private)")], [], job, 9);
    expect(r.method).toBeUndefined();
    expect(r.round).toBeUndefined();
    expect(r.policy).toBeUndefined();
    expect(r.waits).toEqual([{ startMs: 2, endMs: cancelledMs ?? 9, reason: "gpu" }]);
    check(r);
  }
});
it("matches the correct attempt and scoring and keeps execution state separate", () => {
  const invalid = {
    execution: "succeeded",
    evaluation: "invalid",
    score: null,
    maxScore: 1,
    issues: [],
    cleanup: "done",
  };
  const trial = Trial.parse({
    id: "j.1",
    jobId: "j",
    task: "t",
    method: "candidate",
    seed: 1,
    state: "done",
    solveRunId: "current",
    verifyRunId: null,
    outcome: { ...invalid, evaluation: "valid", score: 0 },
    createdAt: iso(1),
    endedAt: iso(90),
    priorAttempts: [
      {
        solveRunId: "run",
        verifyRunId: null,
        outcome: invalid,
        history: [{ verifyRunId: "old", outcome: invalid, endedAt: iso(85) }],
      },
    ],
  });
  const r = row();
  enrichScheduleRun(r, run(), [], [trial], job, 100);
  expect(r).toMatchObject({ state: "succeeded", result: "invalid" });
  const old = row();
  old.id = "old";
  enrichScheduleRun(old, run({ id: "old" }), [], [trial], job, 100);
  expect(old.result).toBe("invalid");
  const timeout = row();
  enrichScheduleRun(
    timeout,
    run({ state: "failed", stopRequested: "timeout" }),
    [],
    [trial],
    job,
    100,
  );
  expect(timeout.result).toBe("timeout");
});

const record = {
  trial_name: "j.1",
  environment_setup: interval(22, 25),
  agent_setup: interval(25, 29),
  agent_execution: interval(30, 65),
  verifier: interval(67, 80),
};
const meta = {
  schema: "orbit.harbor-trial/1",
  trialName: "j.1",
  agentCollections: [{ startMs: 55, endMs: 62, copied: true }],
};
function fixture(onTestFinished: (callback: () => void) => unknown) {
  const root = mkdtempSync(join(tmpdir(), "schedule-stages-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "harbor", "j.1");
  mkdirSync(dir, { recursive: true });
  const put = (value: unknown, filename = "result.json") =>
    writeFileSync(join(dir, filename), JSON.stringify(value));
  return { root, dir, put };
}

it("splits only measured Harbor intervals and preserves the original lease", async ({
  onTestFinished,
}) => {
  const { root, put } = fixture(onTestFinished);
  const r = row();
  r.trialIds = ["new.2"];
  r.timing = "complete";
  r.calls = [
    {
      kind: "model",
      callId: "a".repeat(32),
      startMs: 42,
      endMs: 54,
      durationMs: 12,
      outcome: "ok",
    },
  ];
  put({
    ...record,
    config: { instruction: "private" },
    exception_info: { exception_type: "AgentTimeoutError", exception_message: "private" },
  });
  put(meta, "orbit-harbor.json");
  await attachHarborStages(r, root, "j.1");
  expect(r.result).toBe("timeout");
  expect(r.spans.map((s) => [s.kind, s.startMs, s.endMs])).toEqual([
    ["start", 10, 20],
    ["unknown", 20, 22],
    ["setup", 22, 25],
    ["setup", 25, 29],
    ["unknown", 29, 30],
    ["solve", 30, 55],
    ["collect", 55, 62],
    ["finish", 62, 65],
    ["unknown", 65, 67],
    ["verify", 67, 80],
    ["unknown", 80, 85],
    ["cleanup", 85, 90],
  ]);
  expect(JSON.stringify(check(r))).not.toContain("private");
});

it("separates a failed home transfer from execution and evaluation", async ({ onTestFinished }) => {
  const { root, put } = fixture(onTestFinished);
  put(record);
  put(
    { ...meta, agentCollections: [{ startMs: 55, endMs: 62, copied: false }] },
    "orbit-harbor.json",
  );
  const r = row();
  r.timingIssue = "No timing file";
  await attachHarborStages(r, root);
  expect(r.spans.find((s) => s.kind === "collect")?.label).toContain("failed");
  expect(r.timingIssue).toBe("Agent home transfer failed");
  expect(r.result).toBe("succeeded");
  expect(r.timing).toBeUndefined();
  check(r);
});

it("handles historical Harbor multi-step results without a transfer measurement", async ({
  onTestFinished,
}) => {
  const { root, put } = fixture(onTestFinished);
  const r = row();
  put({
    trial_name: "j.1",
    step_results: [
      { agent_execution: interval(20, 30), verifier: interval(30, 40) },
      { agent_execution: interval(40, 68), verifier: interval(68, 85) },
    ],
  });
  await attachHarborStages(r, root);
  expect(r.spans.map((s) => s.kind)).toEqual([
    "start",
    "solve",
    "verify",
    "solve",
    "verify",
    "cleanup",
  ]);
  check(r);
});

it("retains the coarse runner when records are unavailable or incompatible", async ({
  onTestFinished,
}) => {
  const { root, dir, put } = fixture(onTestFinished);
  const r = row();
  await attachHarborStages(r, root);
  expect(r).toEqual(row());
  symlinkSync(dir, join(root, "harbor", "link"));
  for (const invalid of [
    { trial_name: "other" },
    { agent_execution: interval(26, 32) },
    { agent_execution: { started_at: iso(50) } },
    { verifier: interval(78, 99) },
  ]) {
    put({ ...record, ...invalid });
    await attachHarborStages(r, root);
    expect(r).toEqual(row());
  }
  put({ ...record, trial_name: "link" });
  await attachHarborStages(r, root, "link");
  expect(r).toEqual(row());
  put(record);
  put(meta, "orbit-harbor.json");
  const outside = { kind: "tool" as const, callId: "b".repeat(32), startMs: 60 };
  r.pending = [outside];
  await attachHarborStages(r, root);
  expect(r.spans).toEqual(row().spans);
  delete r.pending;
  r.calls = [{ ...outside, startMs: 50, endMs: 59, durationMs: 9, outcome: "ok" }];
  await attachHarborStages(r, root);
  expect(r.spans).toEqual(row().spans);
});
