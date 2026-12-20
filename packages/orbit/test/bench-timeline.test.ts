import { expect, it } from "vitest";
import { jobTimeline, timelineRun } from "../src/bench/timeline.ts";
import { buildProfiles } from "../src/cli/bench-timing.ts";
import { resourceSample } from "../src/cli/resource-samples.ts";
import {
  BenchJob,
  BenchReport,
  BenchTimeline,
  Ledger,
  Run,
  type RunEvent,
  Trial,
} from "../src/contracts/index.ts";

it("derives queueing, start, run and cleanup times from a Run's own records", () => {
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
    build: () => BenchTimeline.parse(jobTimeline(job, runs, events, trials, report)),
  };
}

it("measures shared work once, distinguishes wall time, queue segments, outcomes and publication", () => {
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
  const profiles = buildProfiles([trace]);
  expect(profiles.profiles[0]).toMatchObject({
    shared: true,
    runs: 1,
    peakCpus: { n: 0, p50: null, p95: null },
    peakMemGB: { n: 1, p50: 0.4 },
    ioReadBytes: { p95: 0 },
    queueReasons: { unattributed: 1, memory: 3, startup: 1 },
  });
  expect(() => buildProfiles([trace, trace])).toThrow("Duplicate Run");
});

it("withholds full timing and goodput for open leases, remote work or imported samples", () => {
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
  expect(buildProfiles([trace]).excluded).toBe(1);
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
