import { describe, expect, it } from "vitest";
import { fitContention, serviceWork } from "./scheduling-contention.ts";
import { type DispatchState, dispatch, startupTarget } from "./scheduling-policy.ts";
import { compareSchedules } from "./scheduling-study.ts";
import { workload } from "./scheduling-timeline.ts";

const iso = (t: number) => new Date(t).toISOString();
function trace(id: string, at = 0, start = 0, run = 1000, cleanup = 0, task = id) {
  const end = at + start + run;
  return {
    jobId: id,
    createdAt: iso(at),
    endedAt: iso(end + cleanup),
    runs: [
      {
        runId: `run-${id}`,
        trials: [task],
        phase: "solve",
        method: "v1",
        tasks: [task],
        backend: "docker",
        state: "succeeded",
        requested: { cpus: 1, memGB: 2, gpus: 0 },
        usage: null,
        waitedFor: [],
        seconds: { queue: null, start: null, run: null, cleanup: null },
        at: {
          submitted: iso(at),
          leased: iso(at),
          started: iso(at + start),
          ended: iso(end),
          released: iso(end + cleanup),
          imageReady: null,
          containerStart: null,
        },
      },
    ],
  };
}
const job = (timeline: string, estimateMs = 1000) => ({ timeline, estimateMs });
const chain = (id: string, ...ids: string[]) => ({
  id,
  batches: [{ jobs: ids.map((x) => job(x)) }],
});
const limits = { leases: 4, starting: 4, jobs: 1 };
function edge(id: string, delayMs: number, hint = delayMs) {
  return {
    id,
    batches: [
      { jobs: [job(id)], next: { delayMs, forecast: { delayMs: hint, serviceMs: 1000 } } },
      { jobs: [job(`${id}2`)] },
    ],
  };
}
const read = (id: string) => trace(id);

describe("multi-job replay", () => {
  it("compares the same work and dynamically releases feedback, independently of manifest chain order", () => {
    const chains = [edge("a", 1000), edge("b", 10000)];
    const result = compareSchedules({ limits, chains }, read);
    expect(compareSchedules({ limits, chains: [...chains].reverse() }, read)).toEqual(result);
    expect(result).toMatchObject({ trials: 4, runs: 4, validExecuted: null });
    expect(result.simulations).toMatchObject([
      { policy: "fifo", makespanMs: 13000, validPerHour: null },
      { policy: "round-robin" },
      { policy: "feedback-first", makespanMs: 12000 },
      { policy: "reservation" },
      { policy: "adaptive" },
      { policy: "joint", makespanMs: 12000 },
    ]);
    for (const s of result.simulations) {
      expect(new Set(s.jobs.map((j) => j.id)).size).toBe(4);
      expect(s.jobs.every((j) => j.submittedAt >= j.readyAt)).toBe(true);
    }
  });
  it("uses a barrier after the last cleanup and publication, including simultaneous arrivals", () => {
    const chains = [
      {
        id: "a",
        arrivalMs: 100,
        batches: [
          { jobs: [{ ...job("a"), deliveryMs: 300 }, job("b")], next: { delayMs: 0 } },
          { jobs: [job("c")] },
        ],
      },
      edge("z", 5000),
    ];
    const input = { limits: { ...limits, jobs: 3 }, chains };
    const s = compareSchedules(input, (x) => trace(x, 0, 0, 1000, x === "a" ? 500 : 0), "fifo")
      .simulations[0];
    expect(s?.jobs.find((j) => j.id === "c")).toMatchObject({ readyAt: 1900, deliveredAt: 2900 });
    expect(s?.jobs.find((j) => j.id === "z2")).toMatchObject({ readyAt: 6000 });
  });
  it("rotates chains and takes equal-time FIFO ties from the manifest, never measured Job IDs", () => {
    const input = { limits, chains: [chain("a", "z", "a"), chain("b", "b", "c")] };
    const result = compareSchedules(input, read);
    expect(result.simulations[0]?.jobs.map((j) => j.id)).toEqual(["z", "a", "b", "c"]);
    expect(result.simulations[1]?.jobs.map((j) => j.id)).toEqual(["z", "b", "a", "c"]);
  });
  it("cannot see future durations or delays and wakes after an inaccurate reservation", () => {
    function replay(actual: number, hidden: number) {
      const chains = [
        edge("a", actual, 2000),
        { id: "z", batches: [{ jobs: [job("long", 8000)] }] },
      ];
      return compareSchedules(
        { limits, chains },
        (x) => trace(x, 0, 0, x === "long" ? hidden : 1000),
        "joint",
      ).simulations[0];
    }
    const a = replay(7000, 10000),
      b = replay(9000, 5000);
    for (const s of [a, b]) {
      expect(s?.jobs[1]).toMatchObject({ id: "long", submittedAt: 3000 });
      expect(s?.reservedMs).toBe(2000);
    }
    expect(replay(500, 3000)?.jobs[1]).toMatchObject({
      id: "a2",
      reason: "resume",
      submittedAt: 1500,
    });
  });
  it("holds all requested resources through cleanup and avoids head-of-line blocking", () => {
    for (const [key, cap] of [
      ["cpus", 1],
      ["memGB", 2],
      ["gpus", 1],
    ] as const) {
      const s = compareSchedules(
        { limits: { ...limits, jobs: 3, [key]: cap }, chains: [chain("a", "a", "b", "c")] },
        (x) => {
          const t = trace(x, 0, 0, 1000, 500);
          for (const r of t.runs) r.requested[key] = x === "c" ? 0 : cap;
          return t;
        },
        "fifo",
      ).simulations[0];
      expect(s).toMatchObject({
        makespanMs: 3000,
        leases: { peakLeases: 2, queueRunSeconds: 1.5 },
      });
      expect(s?.jobs.map((j) => j.deliveredAt)).toEqual([1500, 3000, 1500]);
    }
  });
  it("rejects ambiguous graphs, training leakage, unsupported options and infeasible requests", () => {
    const input = { limits, chains: [chain("a", "a")] };
    expect(() => compareSchedules({ ...input, training: ["a"] }, read)).toThrow(/duplicate Job/);
    expect(() =>
      compareSchedules({ ...input, training: ["b"] }, (id) => ({ ...trace("same"), jobId: id })),
    ).toThrow(/duplicate Run/);
    expect(() =>
      compareSchedules(
        { ...input, training: ["b"], model: { startup: 1, solve: 0, verify: 0 } },
        read,
      ),
    ).toThrow(/either/);
    expect(() =>
      compareSchedules({ ...input, chains: [...input.chains, ...input.chains] }, read),
    ).toThrow(/duplicate chain/);
    expect(() =>
      compareSchedules(
        { ...input, chains: [{ id: "a", batches: [{ jobs: [job("a")] }, { jobs: [job("b")] }] }] },
        read,
      ),
    ).toThrow(/next/);
    expect(() => compareSchedules({ ...input, limits: { ...limits, memGB: 1 } }, read)).toThrow(
      /memGB/,
    );
    expect(() => compareSchedules({ ...input, runOrder: "observed" }, read)).toThrow();
    expect(() => compareSchedules(input, read, "observed")).toThrow(/unknown/);
  });
});

function measured(t: ReturnType<typeof trace>, revision: string, identity: string | null) {
  const run = t.runs[0];
  if (!run) throw new Error("missing test run");
  return {
    ...t,
    analysis: {
      asOf: t.endedAt,
      benchmark: "fixture",
      benchmarkDigest: "fixture-v1",
      methods: { v1: { revision, identity } },
      report: null,
      complete: true,
      trialCount: 1,
      validExecuted: 1,
      measuredRuns: 1,
      peakLeases: 1,
      meanLeases: 1,
      executionSeconds: 1,
      lastTrialSeconds: null,
      publicationSeconds: null,
      validPerHour: null,
      trials: [
        {
          id: run.trials[0],
          state: "done",
          evaluation: "valid",
          imported: false,
          solveRunId: run.runId,
          verifyRunId: null,
          priorAttempts: 0,
          priorScorings: 0,
          releasedAt: t.endedAt,
        },
      ],
    },
  };
}

describe("contention and admission", () => {
  it("does not attribute changes of candidate or unknown versions to concurrency", () => {
    const history = ["a", "b", "c"].flatMap((task, i) => [
      trace(task, i * 1100, 0, 1000, 0, task),
      trace(`${task}x`, 5000, 0, 3000, 0, task),
    ]);
    const estimate = (annotate: (t: ReturnType<typeof trace>, slow: boolean) => unknown) =>
      fitContention(history.flatMap((t, i) => workload(annotate(t, i % 2 === 1)).work)).solve;
    expect(estimate((t, slow) => measured(t, "same", slow ? "B" : "A"))).toEqual({
      groups: 0,
      exponent: 0,
    });
    expect(estimate((t, slow) => measured(t, slow ? "H1" : "H0", null)).groups).toBe(0);
    expect(estimate((t) => t).groups).toBe(0);
    expect(estimate((t) => measured(t, "H0", null)).groups).toBe(3);
  });
  it("fits matched contrasts only with support and never uses failures as training targets", () => {
    const rows = ["a", "b", "c"]
      .flatMap((task, i) => {
        const begin = i * 1000;
        return [
          trace(task, begin, 10, 20, 0, task),
          trace(`${task}x`, begin + 200, 20, 40, 0, task),
          trace(`${task}y`, begin + 200, 20, 40, 0, task),
        ];
      })
      .flatMap((t) => workload(measured(t, "H0", "same")).work);
    const fit = fitContention(rows);
    expect(fit.startup.groups).toBe(3);
    expect(fit.startup.exponent).toBeCloseTo(1);
    expect(fit.solve.exponent).toBeCloseTo(1);
    expect(fit.verify).toEqual({ groups: 0, exponent: 0 });
    expect(fitContention(rows.map((r) => ({ ...r, failed: r.id === "run-c" }))).solve).toEqual({
      groups: 2,
      exponent: 0,
    });
    expect(
      fitContention(rows.map((r) => ({ ...r, timedOut: r.id === "run-c" }))).startup.exponent,
    ).toBe(0);
  });
  it("integrates partial overlaps once and keeps timeout wall durations", () => {
    const work = [trace("a", 0, 0, 1000), trace("b", 500, 0, 500)].flatMap((t) => workload(t).work);
    const model = { startup: 0, solve: 1, verify: 0 };
    const demands = serviceWork(work, model);
    expect(demands.get("run-a")?.execution).toBe(750);
    expect(demands.get("run-b")?.execution).toBe(250);
    expect(
      serviceWork(
        work.map((r) => ({ ...r, timedOut: true })),
        model,
      ).get("run-a")?.execution,
    ).toBe(1000);
    const chains = [chain("a", "a"), { ...chain("b", "b"), arrivalMs: 500 }];
    const s = compareSchedules(
      { chains, limits: { ...limits, jobs: 2 }, model },
      (id) => (id === "a" ? trace(id) : trace(id, 500, 0, 500)),
      "fifo",
    ).simulations[0];
    expect(s?.jobs.map((j) => j.deliveredAt)).toEqual([1000, 1000]);
  });
  it("uses observed neighbors for normalization only, accounting for all stage time", () => {
    const input = {
      limits,
      chains: [chain("a", "a")],
      background: ["other"],
      model: { startup: 1, solve: 1, verify: 1 },
    };
    const result = compareSchedules(input, (id) => trace(id, 0, 100, 1000, 50), "joint");
    expect(result).toMatchObject({ runs: 1, trials: 1, backgroundRuns: 1 });
    expect(result.simulations[0]).toMatchObject({
      makespanMs: 600,
      idleMs: 0,
      stageRunMs: { startup: 50, solve: 500, verify: 0, cleanup: 50 },
      jobs: [{ id: "a" }],
    });
  });
  it("accounts for exact barrier and idle times without treating a gap as service", () => {
    const result = compareSchedules({ limits, chains: [edge("a", 500, 1000)] }, read, "joint");
    expect(result.simulations[0]).toMatchObject({
      makespanMs: 2500,
      idleMs: 500,
      stageRunMs: { solve: 2000 },
      barriers: [{ chain: "a", batch: 0, deliveredAt: 1000, readyAt: 1500, expectedAt: 2000 }],
    });
  });
  it("recomputes launch admission without changing the hard cap, including zero execution durations", () => {
    const input = {
      limits: { ...limits, jobs: 2 },
      chains: [chain("a", "a", "b")],
      model: { startup: 2, solve: 0, verify: 0 },
    };
    const r = compareSchedules(input, (id) => trace(id, id === "a" ? 0 : 2000, 1000, 0));
    expect(r.simulations[0]).toMatchObject({ makespanMs: 4000, leases: { peakStarting: 2 } });
    for (const s of r.simulations.slice(-2))
      expect(s).toMatchObject({ makespanMs: 2000, throttledMs: 1000, leases: { peakStarting: 1 } });
    expect(startupTarget("joint", 4, 2, 0)).toBe(4);
    expect(startupTarget("adaptive", 4, 2, 0.9)).toBe(1);
    expect(startupTarget("joint", 4, 2, 0.9, true)).toBe(2);
    expect(startupTarget("adaptive", 4, 20, 0.9)).toBeGreaterThan(1);
  });
  it("backfills only with a fitting estimate, respects aging, and avoids negative-value reservations", () => {
    const candidate = { chain: "x", id: "a", position: 0, batch: 0, readyAt: 0, estimateMs: 3000 };
    const state: DispatchState = {
      now: 0,
      window: 1,
      ready: [candidate],
      active: [],
      lastDispatch: new Map(),
      upcoming: [{ chain: "y", expectedAt: 2000, slots: 1 }],
      maxWaitMs: 1500,
      horizonMs: 3000,
    };
    expect(dispatch("reservation", state)).toEqual({ job: null, reason: "reserve", wakeAt: 1500 });
    expect(dispatch("joint", state).job).toBe("a");
    expect(dispatch("reservation", { ...state, now: 1500 })).toEqual({ job: "a", reason: "aged" });
    expect(
      dispatch("joint", {
        ...state,
        ready: [candidate, { ...candidate, id: "b", position: 1, estimateMs: 1500 }],
      }),
    ).toEqual({ job: "b", reason: "backfill" });
    expect(
      dispatch("joint", { ...state, active: [{ chain: "z", estimatedEnd: 100 }] }).reason,
    ).toBe("blocked");
  });
});
