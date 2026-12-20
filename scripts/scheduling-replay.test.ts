import { describe, expect, it } from "vitest";
import { replayTimeline } from "./scheduling-replay.ts";

const limits = { leases: 2, starting: 1 };
const at = (seconds: number) => new Date(seconds * 1000).toISOString();

function run(
  runId: string,
  trials: string[],
  phase: "solve" | "verify",
  [submit, grant, start, end, release]: [number, number, number, number, number],
) {
  return {
    runId,
    trials,
    phase,
    method: "candidate",
    tasks: trials,
    backend: "docker",
    state: "succeeded",
    requested: { cpus: 1, memGB: 2, gpus: 0 },
    usage: null,
    waitedFor: [],
    seconds: { queue: null, start: null, run: null, cleanup: null },
    at: {
      submitted: at(submit),
      leased: at(grant),
      imageReady: null,
      containerStart: null,
      started: at(start),
      ended: at(end),
      released: at(release),
    },
  };
}

const trace = (...runs: unknown[]) => ({ jobId: "j", createdAt: at(-10), endedAt: at(60), runs });

describe("offline scheduling replay", () => {
  it("counts one shared solve lease and keeps standalone solve and failed Run costs", () => {
    const shared = run("a", ["x", "y"], "solve", [0, 0, 2, 9, 10]);
    const failed = run("b", ["z"], "solve", [0, 2, 5, 9, 10]);
    failed.state = "failed";
    const result = replayTimeline(trace(failed, shared), limits, "observed");
    expect(result).toMatchObject({
      trials: 3,
      runs: 2,
      measured: {
        wallSeconds: 10,
        peakLeases: 2,
        peakStarting: 1,
        meanLeases: 1.8,
        queueRunSeconds: 2,
        referencedTrialsPerHour: 1080,
      },
    });
    expect(result.simulations).toEqual([
      { policy: "observed", ...result.measured, absoluteErrorPct: 0 },
    ]);
  });

  it("retimes verify submission with solve completion and holds leases through overlapping cleanup", () => {
    const solve = run("s", ["x"], "solve", [0, 2, 3, 6, 11]);
    const verify = run("v", ["x"], "verify", [7, 7, 8, 12, 13]);
    const result = replayTimeline(trace(verify, solve), limits, "fifo");
    expect(result.measured.wallSeconds).toBe(13);
    expect(result.simulations[0]).toMatchObject({ wallSeconds: 11, peakLeases: 2 });
    expect(result.simulations[0]?.absoluteErrorPct).toBeCloseTo(200 / 13);
    const serial = replayTimeline(trace(solve, verify), { leases: 1, starting: 1 });
    expect(serial.simulations[0]).toMatchObject({ wallSeconds: 15, peakLeases: 1 });
  });

  it("compares policies using only ready work, independent of JSON row order", () => {
    const rows = [
      run("a", ["x"], "solve", [0, 0, 1, 2, 2]),
      run("b", ["y"], "solve", [0, 7, 8, 11, 11]),
      run("c", ["x"], "verify", [2, 2, 3, 7, 7]),
      run("d", ["y"], "verify", [21, 21, 21, 22, 22]),
    ];
    const cap = { leases: 1, starting: 1 };
    const result = replayTimeline(trace(...rows), cap);
    expect(replayTimeline(trace(...rows.reverse()), cap)).toEqual(result);
    expect(result.simulations).toMatchObject([
      { policy: "observed", wallSeconds: 22, absoluteErrorPct: 0 },
      { policy: "fifo", wallSeconds: 17 },
      { policy: "verify-first", wallSeconds: 22, absoluteErrorPct: 0 },
    ]);
  });

  it("preserves root submission delays, including idle windows", () => {
    const a = run("a", ["x"], "solve", [0, 0, 0, 2, 2]);
    const b = run("b", ["y"], "solve", [10, 10, 10, 11, 11]);
    const r = replayTimeline(trace(a, b), limits);
    expect(r.measured).toMatchObject({ wallSeconds: 11, peakLeases: 1, peakStarting: 0 });
    expect(r.simulations.every((s) => s.wallSeconds === 11 && s.queueRunSeconds === 0)).toBe(true);
  });

  it("checks v2 measurement quality and prevents incomplete, remote and imported trials from entering replay", () => {
    const measurement = {
      remote: false,
      cleanup: "done",
      timedOut: false,
      usage: null,
      tokens: null,
      at: {
        mountsReady: null,
        networkStart: null,
        networkReady: null,
        agentPrepare: null,
        agentReady: null,
        containerCreated: null,
        containerRunning: null,
        installEnded: null,
        commandEnded: null,
      },
      install: null,
      seconds: {
        image: null,
        mounts: null,
        network: null,
        agentPrepare: null,
        containerStart: null,
        agentInstall: null,
        command: null,
        postCommand: null,
        lease: 2,
      },
      waits: [],
      after: null,
      phases: [],
    };
    const trial = {
      id: "x",
      state: "done",
      evaluation: "invalid",
      imported: false,
      solveRunId: "s",
      verifyRunId: null,
      priorAttempts: 0,
      priorScorings: 0,
      releasedAt: at(2),
    };
    const analysis = {
      asOf: at(60),
      benchmark: "test",
      benchmarkDigest: null,
      methods: {},
      report: null,
      complete: true,
      trialCount: 1,
      validExecuted: 0,
      measuredRuns: 0,
      peakLeases: 1,
      meanLeases: 1,
      executionSeconds: 2,
      lastTrialSeconds: 2,
      publicationSeconds: null,
      validPerHour: 0,
      trials: [trial],
    };
    const job = {
      ...trace({ ...run("s", ["x"], "solve", [0, 0, 1, 2, 2]), measurement }),
      schemaVersion: 2,
      analysis,
    };
    expect(replayTimeline(job, limits).measured.wallSeconds).toBe(2);
    analysis.complete = false;
    expect(() => replayTimeline(job, limits)).toThrow(/incomplete timeline/);
    analysis.complete = true;
    measurement.remote = true;
    expect(() => replayTimeline(job, limits)).toThrow(/remote/);
    measurement.remote = false;
    trial.imported = true;
    expect(() => replayTimeline(job, limits)).toThrow(/imports/);
  });

  it("rejects missing boundaries, live jobs, malformed clocks, unsupported graphs and bad flags", () => {
    const s = run("s", ["x", "y"], "solve", [0, 0, 1, 5, 6]);
    const v = run("v", ["x"], "verify", [5, 6, 7, 9, 9]);
    const cases = [
      [trace(), /no Runs/],
      [{ ...trace(s), endedAt: null }, /not ended/],
      [trace({ ...s, at: { ...s.at, released: null } }), /released/],
      [trace({ ...s, at: { ...s.at, leased: "invalid" } }), /leased/],
      [trace({ ...s, at: { ...s.at, started: at(7) } }), /non-monotone/],
      [trace(v), /without solve/],
      [trace(s, { ...v, at: { ...v.at, submitted: at(3) } }), /before solve/],
      [trace(s, { ...v, trials: ["x", "y"] }), /shared verification/],
      [trace(s, s), /duplicate Run/],
      [trace(s, v, { ...v, runId: "v2" }), /multiple verify/],
      [trace({ ...s, phase: "unknown" }), /unsupported phase/],
    ] as const;
    for (const [input, reason] of cases)
      expect(() => replayTimeline(input, limits)).toThrow(reason);
    expect(() => replayTimeline(trace(s), limits, "unknown")).toThrow(/unknown policy/);
    expect(() => replayTimeline(trace(s), { ...limits, starting: 0 })).toThrow(/starting/);
    expect(() => replayTimeline(trace(s), { ...limits, leases: 1.5 })).toThrow(/leases/);
  });
});
