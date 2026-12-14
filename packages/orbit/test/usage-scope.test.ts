// Explicit frozen Job/Run fixtures; no experiment execution or live resource probe.
import { describe, expect, it } from "vitest";
import { usageRows } from "../src/bench/usage.ts";
import { suggestFragment } from "../src/cli/bench-format.ts";
import { BenchJob, type BenchJobDetail, Run, Trial } from "../src/contracts/index.ts";

const at = (day: number) => `2026-11-${String(day).padStart(2, "0")}T00:00:00.000Z`;
function fixture(id: string, day: number, memGB: number) {
  const job = BenchJob.parse({
    id,
    spec: {
      benchmark: "fixture",
      tasks: ["task"],
      methods: [{ name: "agent", agent: "codex", auth: "synthetic" }],
    },
    benchmarkSnapshot: {
      name: "fixture",
      adapter: "manifest",
      path: "/synthetic/fixture",
      config: {},
      env: {},
      passEnv: [],
      resources: "/synthetic/resources.json",
      createdAt: at(1),
      updatedAt: at(1),
    },
    source: { commit: "a".repeat(40), dirty: false, describe: null },
    createdAt: at(day),
    endedAt: at(day),
    state: "done",
  });
  const run = Run.parse({
    id: `${id}-solve`,
    spec: { image: "synthetic", command: ["true"], resources: { gpus: 0, memGB } },
    state: "succeeded",
    node: "synthetic",
    createdAt: at(day),
    startedAt: at(day),
    endedAt: at(day),
    cleanup: "done",
    reason: null,
    exitCode: 0,
    image: null,
    containerId: null,
    lease: null,
    code: null,
    note: "",
    usage: { samples: 3, peakMemGB: 3, peakCpus: 1, meanCpus: 1, peakGpuMemGB: null },
  });
  const trial = Trial.parse({
    id: `${id}.1`,
    jobId: id,
    task: "task",
    method: "agent",
    seed: 1,
    state: "done",
    solveRunId: run.id,
    verifyRunId: null,
    outcome: null,
    createdAt: at(day),
    endedAt: at(day),
  });
  const detail: BenchJobDetail = { job, trials: [trial], summary: [] };
  return { job, run, trial, detail };
}

describe("benchmark usage scope", () => {
  it.each([
    [
      "registration",
      (job: BenchJob) => {
        job.spec.benchmark = "another-benchmark";
      },
    ],
    [
      "adapter",
      (job: BenchJob) => {
        if (job.benchmarkSnapshot) job.benchmarkSnapshot.adapter = "harbor";
      },
    ],
    [
      "checkout",
      (job: BenchJob) => {
        if (job.benchmarkSnapshot) job.benchmarkSnapshot.path = "/another";
      },
    ],
    [
      "config",
      (job: BenchJob) => {
        if (job.benchmarkSnapshot) job.benchmarkSnapshot.config.image = "different";
      },
    ],
    [
      "environment",
      (job: BenchJob) => {
        if (job.benchmarkSnapshot) job.benchmarkSnapshot.env.MODE = "different";
      },
    ],
    [
      "source",
      (job: BenchJob) => {
        if (job.source) job.source.commit = "b".repeat(40);
      },
    ],
    [
      "options",
      (job: BenchJob) => {
        job.spec.options = { variant: "different" };
      },
    ],
  ])("rejects different %s before reading same-named task runs", (_label, change) => {
    const a = fixture("a", 1, 64),
      b = fixture("b", 2, 16);
    change(b.job);
    let reads = 0;
    expect(() =>
      usageRows([a.detail, b.detail], () => {
        reads++;
        return a.run;
      }),
    ).toThrow(/cannot combine usage.*separately/);
    expect(reads).toBe(0);
  });
  it("allows resource revisions, methods and discovery labels within the same setup", () => {
    const a = fixture("a", 1, 64),
      b = fixture("b", 2, 16);
    if (!b.job.benchmarkSnapshot) throw new Error("missing fixture snapshot");
    b.job.benchmarkSnapshot.resources = "/synthetic/revised-resources.json";
    b.job.benchmarkSnapshot.updatedAt = at(2);
    b.job.benchmarkSnapshot.labels = { identity: { id: "fixture", name: "Renamed display label" } };
    b.job.spec.methods[0] = {
      name: "agent",
      agent: "claude-code",
      auth: "synthetic",
      model: "different-model",
    };
    b.job.resources = { task: { memGB: 16 } };
    const rows = usageRows([a.detail, b.detail], (id) => (id === a.run.id ? a.run : b.run));
    expect(rows[0]?.runs).toBe(2);
    expect(rows[0]?.requested.memGB).toBe(16);
  });
  it("compares passed environment names as a set and ignores Git display descriptions", () => {
    const a = fixture("a", 1, 64),
      b = fixture("b", 2, 16);
    if (!a.job.benchmarkSnapshot || !b.job.benchmarkSnapshot || !b.job.source)
      throw new Error("missing snapshot");
    a.job.benchmarkSnapshot.passEnv = ["FIRST", "SECOND"];
    b.job.benchmarkSnapshot.passEnv = ["SECOND", "FIRST"];
    b.job.source.describe = "same-commit-different-tag";
    expect(usageRows([a.detail, b.detail], (id) => (id === a.run.id ? a.run : b.run))).toHaveLength(
      1,
    );
  });
  it("explains legacy uncertainty without reading today's registration", () => {
    const a = fixture("a", 1, 64),
      b = fixture("b", 2, 16);
    delete a.job.benchmarkSnapshot;
    delete b.job.benchmarkSnapshot;
    const row = usageRows([a.detail, b.detail], (id) => (id === a.run.id ? a.run : b.run))[0];
    expect(row?.notes.join(" ")).toContain("Legacy jobs lack frozen benchmark setup");
    expect(row?.runs).toBe(2);
  });
  it("does not silently mix legacy and frozen setups", () => {
    const a = fixture("a", 1, 64),
      b = fixture("b", 2, 16);
    delete a.job.benchmarkSnapshot;
    expect(() => usageRows([a.detail, b.detail], () => null)).toThrow(/cannot combine usage/);
  });
});

it("rejects changes to frozen adapter execution conditions", () => {
  const a = fixture("a", 1, 64),
    b = fixture("b", 2, 16);
  a.job.capabilities = {
    methods: ["external"],
    conditions: { mode: "one" },
    scoreKind: "binary",
    rescore: "none",
    requires: [],
  };
  b.job.capabilities = { ...a.job.capabilities, conditions: { mode: "two" } };
  expect(() => usageRows([a.detail, b.detail], () => null)).toThrow(/cannot combine usage/);
});

describe("repeatable resource advice", () => {
  it("uses the newest finished solve request regardless of job order or duplicate IDs", () => {
    const a = fixture("a", 1, 64),
      b = fixture("b", 2, 4);
    const read = (id: string) => (id === a.run.id ? a.run : b.run);
    const forward = usageRows([a.detail, b.detail], read);
    const reverse = usageRows([b.detail, a.detail, b.detail], read);
    expect(reverse).toEqual(forward);
    expect(forward[0]?.requested.memGB).toBe(4);
    expect(forward[0]?.suggest.memGB).toBeUndefined();
    expect(forward[0]?.notes.join(" ")).toContain(b.run.id);
    expect(
      suggestFragment({ jobs: [a.job.id, b.job.id], rows: forward }).tasks.task,
    ).toBeUndefined();
  });
  it("uses Run creation time when an older job contains a newer retry", () => {
    const a = fixture("a", 1, 64),
      b = fixture("b", 2, 16);
    a.run.createdAt = at(3);
    const rows = usageRows([a.detail, b.detail], (id) => (id === a.run.id ? a.run : b.run));
    expect(rows[0]?.requested.memGB).toBe(64);
  });
  it("uses a stable Run ID tie break for simultaneous requests", () => {
    const a = fixture("a", 1, 64),
      b = fixture("b", 1, 16);
    const read = (id: string) => (id === a.run.id ? a.run : b.run);
    expect(usageRows([b.detail, a.detail], read)).toEqual(usageRows([a.detail, b.detail], read));
    expect(usageRows([a.detail, b.detail], read)[0]?.requested.memGB).toBe(16);
  });
  it("ignores traversal order within retries and trials, counts unique Runs once", () => {
    const a = fixture("a", 1, 64),
      b = fixture("b", 2, 16),
      c = fixture("c", 3, 8);
    a.trial.solveRunId = c.run.id;
    a.trial.priorAttempts = [
      { solveRunId: a.run.id, verifyRunId: null, outcome: null, history: [] },
    ];
    a.detail.trials.push({ ...b.trial, jobId: a.job.id });
    const runs = new Map([a.run, b.run, c.run].map((run) => [run.id, run]));
    const read = (id: string) => runs.get(id) ?? null;
    const forward = usageRows([a.detail], read);
    a.detail.trials.reverse();
    expect(usageRows([a.detail], read)).toEqual(forward);
    expect(forward[0]?.requested.memGB).toBe(8);
    expect(forward[0]?.runs).toBe(3);
  });
  it("retains the finished baseline while a later attempt is running", () => {
    const a = fixture("a", 1, 64),
      b = fixture("b", 2, 4);
    b.run.state = "running";
    expect(
      usageRows([a.detail, b.detail], (id) => (id === a.run.id ? a.run : b.run))[0]?.requested
        .memGB,
    ).toBe(64);
  });
});
