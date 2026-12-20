import { expect, it, vi } from "vitest";
import {
  SchedulingDecision,
  type SchedulingPolicy,
  type SchedulingWorkload,
  workloadDuration,
} from "../src/contracts/index.ts";
import { chooseRun, deliveryInput, expectedFinish, type Work } from "../src/resources/feedback.ts";
import { caasConfig } from "../src/runs/feedback.ts";

function work(
  id: string,
  ms: number,
  options: Partial<SchedulingWorkload> = {},
): Work & { ms: number } {
  return { id, ms, fit: 0, hint: { chain: id, batch: "1", solveMs: ms, ...options } };
}

const successor = (gapMs: number, probability = 1, workMs = 1) => ({
  next: { gapMs, probability, workMs },
});

function pick(ready: Work[], policy: SchedulingPolicy = "lookahead") {
  return chooseRun(policy, ready, [], [], 1, new Map());
}

it("prices the chance of a successor against delaying another chain", () => {
  const queue = (p: number) => [
    work("terminal", 5),
    work("conditional", 10, successor(40, p)),
    work("certain", 1, successor(30)),
  ];
  const choice = pick(queue(0.1));
  expect(choice.id).toBe("certain");
  expect(choice.choices["feedback-first"]).toBe("conditional");
  expect(choice.projections).toEqual([
    { id: "certain", barrierMs: 1, finishMs: expect.closeTo(34) },
    { id: "conditional", barrierMs: 10, finishMs: expect.closeTo(42.9) },
    { id: "terminal", barrierMs: 5, finishMs: expect.closeTo(47.9) },
  ]);
  expect(pick(queue(1)).id).toBe("conditional");
});

it("integrates independent arrivals over uneven lane releases and shares future work", () => {
  const lanes = [2, 6];
  const first = { at: 4, workMs: 8, probability: 1 };
  const second = { at: 8, workMs: 6, probability: 1 };
  expect(expectedFinish(lanes, [])).toBe(6);
  expect(expectedFinish(lanes, [first])).toBe(9);
  expect(expectedFinish(lanes, [second])).toBe(11);
  expect(expectedFinish(lanes, [second, first])).toBe(12);
  expect(expectedFinish(lanes, [{ ...first, probability: 0 }, second])).toBe(11);
  const uncertain = [first, second].map((x) => ({ ...x, probability: 0.5 }));
  expect(expectedFinish(lanes, uncertain)).toBe((6 + 9 + 11 + 12) / 4);
});

it("releases one successor after the last sibling, including the active straggler", () => {
  const batch = { chain: "a", ...successor(10, 1, 4) };
  const ready = [work("short", 2, batch), work("long", 5, batch), work("other", 4)];
  const choice = chooseRun("lookahead", ready, [work("active", 20, batch)], [], 1, new Map());
  expect(choice).toMatchObject({ feasibleChains: 2, feasibleRuns: 3, slots: 2 });
  expect(choice.projections).toHaveLength(2);
  expect(choice.projections).toContainEqual({ id: "long", barrierMs: 20, finishMs: 32 });
  expect(choice.choices["sjf-cp"]).toBe("other");
  expect(ready.map((x) => x.id)).toEqual(["short", "long", "other"]);
});

it("includes blocked work in the barrier but never chooses it to run", () => {
  const ready = [work("a", 1), work("b", 2)];
  const pending = [work("blocked", 9, { chain: "a" })];
  const choice = chooseRun("sjf-cp", ready, [], pending, 1, new Map());
  expect(pick(ready, "sjf-cp").id).toBe("a");
  expect(choice.id).toBe("b");
  expect(choice.feasibleRuns).toBe(2);
  expect(choice.projections).toContainEqual({ id: "a", barrierMs: 12, finishMs: 12 });
  expect(Object.values(choice.choices)).not.toContain("blocked");
});

it("plans host-only work beside the inference pool and drains excess leases before reuse", () => {
  const verify = (id: string, ms: number) => ({ ...work(id, ms), inference: false });
  const project = (
    ready: Work[],
    active: Work[],
    pending: Work[],
    hostSlots: number,
    inferenceSlots: number,
  ) =>
    chooseRun("lookahead", ready, active, pending, hostSlots, new Map(), undefined, {
      hostSlots,
      inferenceSlots,
    });
  const solves = [work("a", 3), work("b", 5)];
  const serial = project(solves, [], [], 4, 1);
  expect(serial.slots).toBe(1);
  expect(serial.projections.map((x) => x.finishMs)).toEqual([8, 8]);
  const mixed = project([...solves, verify("grader", 8)], [], [], 4, 1);
  expect(mixed.slots).toBe(2);
  expect(mixed.projections.map((x) => x.finishMs)).toEqual([8, 8, 8]);
  const future = project(
    [
      { ...verify("graded", 2), hint: { chain: "graded", batch: "1", ...successor(0, 1, 8) } },
      verify("other", 4),
    ],
    [],
    [],
    2,
    1,
  );
  expect(future.projections.map((x) => x.finishMs)).toEqual([10, 10]);
  const verifiers = [verify("v1", 1), verify("v2", 4)];
  const draining = project(
    verifiers,
    [work("s1", 2), work("s2", 7), work("s3", 11)],
    [work("waiting", 3)],
    2,
    -2,
  );
  expect(draining.slots).toBe(5);
  expect(draining.projections.map((x) => x.finishMs)).toEqual([14, 14]);
  expect(project(verifiers, [], [work("opaque", 1)], 2, 0)).toMatchObject({
    fallback: "missing-duration",
    projections: [],
  });
  expect(project(verifiers, [], [], 2, 0).projections.map((x) => x.finishMs)).toEqual([4, 4]);
  expect(
    project(solves, [work("old1", 2), work("old2", 7)], [], -1, 4).projections.map(
      (x) => x.finishMs,
    ),
  ).toEqual([15, 15]);
});

it("compares the same legal choices under rotation, size, fit and feedback heuristics", () => {
  const ready = [
    work("oldest", 7),
    work("gap", 3, successor(30)),
    { ...work("packed", 5), fit: 0.9 },
    work("demand", 6, successor(1, 1, 50)),
    work("small", 2),
    work("new", 4),
  ];
  const last = new Map([
    ["oldest", 2],
    ["gap", 1],
    ["packed", 3],
    ["demand", 4],
    ["small", 5],
  ]);
  const choice = chooseRun("chain-rr", ready, [], [], 1, last);
  expect(choice.id).toBe("new");
  expect(choice.choices).toMatchObject({
    fifo: "oldest",
    "chain-rr": "new",
    "sjf-cp": "small",
    "ready-best-fit": "packed",
    "gap-only": "gap",
    "feedback-first": "demand",
    "no-feedback": "small",
    lookahead: "demand",
  });
  const masked = ready.map((x) => work(x.id, x.ms));
  expect(pick(ready, "no-feedback").id).toBe(pick(masked, "no-feedback").id);
  expect(pick(masked).id).toBe(pick(ready, "no-feedback").id);
});

it("limits the number of uncertain batches, then falls back to feedback-first", () => {
  const ready = Array.from({ length: 9 }, (_, i) => work(String(i), 1, successor(i, 0.5)));
  expect(pick(ready.slice(0, 8)).projections).toHaveLength(8);
  const choice = pick(ready);
  expect(choice).toMatchObject({ fallback: "budget", projections: [], id: "8" });
  expect(choice.id).toBe(choice.choices["feedback-first"]);
});

it("refuses inconsistent forecasts for one batch and retains FIFO", () => {
  const choice = pick([
    work("oldest", 4),
    work("first", 2, { chain: "b", ...successor(30) }),
    work("second", 2, { chain: "b", ...successor(30, 0.5) }),
  ]);
  expect(choice).toMatchObject({ id: "oldest", fallback: "inconsistent", projections: [] });
});

function cold(id: string, rounds = 0, sumMs = 0, arrival = 10_000): Work {
  return {
    id,
    fit: 0,
    createdAtMs: arrival,
    hint: { chain: id, batch: "1", progress: { rounds, sumMs, releasedAtMs: 1000 } },
  };
}

it("uses stable global LPT up to the first unknown estimate, never sorting through it", () => {
  const queue = [work("a", 2), work("b", 4), work("c", 4), cold("d"), work("e", 99)];
  expect(pick(queue, "online-lpt")).toMatchObject({ id: "b", fallback: "missing-duration" });
  expect(pick(queue.slice(3), "online-lpt").id).toBe("d");
  expect(pick(queue.slice(0, 3), "online-lpt").fallback).toBeUndefined();
  expect(pick(queue, "sjf-cp")).toMatchObject({
    id: "a",
    fallback: "missing-duration",
    projections: [],
  });
});

it("computes current work for a verification without a solve estimate", () => {
  const hint = { chain: "a", batch: "v", verifyMs: 13 };
  expect(workloadDuration(hint, { phase: "verify" }, 3, false)).toBe(10);
  expect(
    workloadDuration(hint, { phase: "solve", verification: "orbit:separate" }, 0, false),
  ).toBeUndefined();
  expect(workloadDuration(hint, {}, 0, true)).toBeUndefined();
});

it("keeps rotation but orders a cold batch by FIFO, even with a later long sibling", () => {
  const ready = [work("a", 10), cold("b"), work("c", 99, { chain: "b" })];
  const choice = chooseRun("chain-rr", ready, [], [], 1, new Map([["a", 1]]));
  expect(choice.id).toBe("b");
  expect(choice.fallback).toBeUndefined();
  expect(pick(ready, "lookahead").fallback).toBe("missing-duration");
});

it("orders cold Runs by arrival band, depth, rounded mean and finally native FIFO", () => {
  const ready = [
    cold("start"),
    cold("slow", 3, 6001),
    cold("first", 3, 6000),
    cold("same", 3, 3001),
    cold("later", 4, 1000, 31_000),
  ];
  const choice = pick(ready, "caas-adapted");
  expect(choice).toMatchObject({
    id: "first",
    caas: {
      bandSec: 30,
      bucketSec: 1,
      arrivalBand: 0,
      rounds: 3,
      durationBucket: 2,
      depthOpportunity: true,
    },
    fallbacks: { "online-lpt": "missing-duration" },
  });
  expect(choice.fallback).toBeUndefined();
  expect(SchedulingDecision.parse({ ...choice, planningMs: 0 }).id).toBe("first");
  const coarse = chooseRun("caas-adapted", ready, [], [], 1, new Map(), {
    bandSec: 30,
    bucketSec: 10,
  });
  expect(coarse.id).toBe("slow");
  expect(pick([cold("first"), cold("last", 1, 1000, 31000)], "caas-adapted").caas).toMatchObject({
    depthOpportunity: false,
    durationBucket: 0,
  });
});

it("rejects missing or incompatible CAAS snapshots without disturbing LPT", () => {
  const start = cold("start");
  const after = cold("after", 1, 1, 999);
  const other = {
    ...cold("other"),
    hint: { chain: "a", batch: "v", progress: { rounds: 2, sumMs: 10, releasedAtMs: 500 } },
  };
  for (const invalid of [after, other]) {
    expect(pick([start, invalid], "caas-adapted")).toMatchObject({
      id: "start",
      fallback: "invalid-release",
    });
  }
  expect(pick([work("a", 1), work("b", 2)], "caas-adapted")).toMatchObject({
    id: "a",
    fallback: "missing-progress",
    choices: { "online-lpt": "b" },
  });
});

it.each([
  { changed: successor(20, 0.5), gap: "b", demand: "b" },
  { changed: successor(20, 1, 5), gap: "b", demand: "a" },
  { changed: successor(10), gap: "a", demand: "a" },
  { changed: { next: undefined }, gap: "a", demand: "a" },
])(
  "isolates changed forecast fields across blocked, active and ready siblings ($changed)",
  ({ changed, gap, demand }) => {
    const ready = [work("a", 10), work("b", 3, successor(20))];
    const sibling = work("c", 2, { chain: "b", ...changed });
    for (const [active, pending] of [
      [[sibling], []],
      [[], [sibling]],
      [[], []],
    ] as const) {
      const queue = active.length || pending.length ? ready : [...ready, sibling];
      const choice = chooseRun("sjf-cp", queue, [...active], [...pending], 1, new Map([["a", 1]]));
      expect(choice).toMatchObject({
        id: "b",
        choices: { "gap-only": gap, "feedback-first": demand, lookahead: "a", "chain-rr": "b" },
        fallbacks: { lookahead: "inconsistent" },
        projections: [],
      });
      expect(choice.fallback).toBeUndefined();
      expect(choice.fallbacks?.["gap-only"]).toBe(gap === "a" ? "inconsistent" : undefined);
      expect(choice.fallbacks?.["feedback-first"]).toBe(
        demand === "a" ? "inconsistent" : undefined,
      );
      expect(choice.fallbacks?.["no-feedback"]).toBeUndefined();
    }
  },
);

it("keeps CAAS, fit, rotation and global longest-first independent of next and batch ordering", () => {
  const ready = [
    { ...work("a", 1, successor(5)), createdAtMs: 2000 },
    { ...work("sibling", 500, { chain: "a" }), createdAtMs: 2000 },
    { ...work("b", 5), createdAtMs: 2000, fit: 0.8 },
  ];
  for (const x of ready)
    x.hint.progress = { rounds: x.id === "b" ? 2 : 1, sumMs: 100, releasedAtMs: 1000 };
  for (const policy of [
    "fifo",
    "chain-rr",
    "online-lpt",
    "ready-best-fit",
    "caas-adapted",
    "no-feedback",
  ] as const) {
    const choice = chooseRun(policy, ready, [], [], 1, new Map([["a", 1]]));
    expect(choice.fallback).toBeUndefined();
    expect(choice.id).toBe(choice.choices[policy]);
    expect(choice.choices).toMatchObject({
      "chain-rr": "b",
      "online-lpt": "sibling",
      "ready-best-fit": "b",
      "caas-adapted": "b",
    });
  }
});

it("only requires active or pending estimates for choices using their work", () => {
  const ready = [work("a", 9), work("b", 2)];
  for (const item of [cold("a"), cold("other")]) {
    const result = chooseRun("online-lpt", ready, [item], [], 1, new Map());
    expect(result.fallback).toBeUndefined();
    expect(result.fallbacks).toMatchObject({
      lookahead: "missing-duration",
      "no-feedback": "missing-duration",
    });
    expect(result.choices["sjf-cp"]).toBe(item.id === "a" ? "a" : "b");
    expect(result.projections).toEqual([]);
  }
  const pending = chooseRun("feedback-first", ready, [], [cold("b")], 1, new Map());
  expect(pending).toMatchObject({ id: "a", fallback: "missing-duration" });
});

it("only attributes a planning budget fallback to policies using that budget", () => {
  const ready = Array.from({ length: 17 }, (_, i) => work(String(i), i + 1));
  const choice = pick(ready, "online-lpt");
  expect(choice.fallback).toBeUndefined();
  expect(choice).toMatchObject({
    id: "16",
    fallbacks: { lookahead: "budget", "no-feedback": "budget" },
  });
});

it("reads validated daemon CAAS time scales, including an unbounded arrival band", () => {
  try {
    vi.stubEnv("ORBIT_CAAS_BAND_SEC", "inf");
    vi.stubEnv("ORBIT_CAAS_BUCKET_SEC", "10");
    expect(caasConfig()).toEqual({ bandSec: "inf", bucketSec: 10 });
    for (const value of ["0", "-1", "1.5", "NaN", "1e30"]) {
      vi.stubEnv("ORBIT_CAAS_BAND_SEC", value);
      expect(caasConfig).toThrow("ORBIT_CAAS_BAND_SEC");
    }
    vi.stubEnv("ORBIT_CAAS_BAND_SEC", "1800");
    vi.stubEnv("ORBIT_CAAS_BUCKET_SEC", "inf");
    expect(caasConfig).toThrow("ORBIT_CAAS_BUCKET_SEC");
  } finally {
    vi.unstubAllEnvs();
  }
});

it("keeps an unknown successor distinct from a terminal while comparing current work", () => {
  const known = work("long", 200, { ...successor(200), online: { stage: "step" } });
  const short = work("short", 20, { online: { stage: "step" } });
  const decision = pick([known, short], "feedback-first");
  expect(decision).toMatchObject({
    fallback: "missing-successor",
    id: "short",
    choices: {
      "online-lpt": "long",
      "sjf-cp": "short",
      "gap-only": "short",
      "no-feedback": "short",
      lookahead: "short",
    },
    fallbacks: { "gap-only": "missing-successor", lookahead: "missing-successor" },
  });
  expect(decision.fallbacks?.["sjf-cp"]).toBeUndefined();
  expect(decision.fallbacks?.["online-lpt"]).toBeUndefined();
  short.forecast = {
    solveSamples: 1,
    verifySamples: 0,
    opportunities: 1,
    continuations: 1,
    workSamples: 0,
    gapMs: 100,
  };
  expect(pick([known, short], "gap-only").id).toBe("long");
});

function planned(id: string, ms: number, tail?: number, gapMs?: number): Work {
  const counts = { solves: 1, separateVerifies: 0 };
  const next = { ...counts, stage: "train", gate: "generate" as const };
  return {
    ...cold(id),
    ms,
    firstSolveLeased: true,
    hint: {
      ...cold(id).hint,
      online: { stage: "step" },
      structure: {
        version: 1,
        planId: "demo",
        stage: "train",
        measurement: 0,
        current: counts,
        remainingMeasurements: 1,
        outgoing: { kind: "conditional", next },
      },
    },
    forecast: {
      solveSamples: 1,
      verifySamples: 0,
      workSamples: 0,
      continuations: 0,
      opportunities: 0,
      structure: { firstSolveLeased: true, kind: "conditional", workMs: tail, gapMs, next },
    },
  };
}
it("covers a feasible chain before ranking work and only rotates on missing durations", () => {
  const a = planned("a", 10, 100),
    b = planned("b", 20, 200);
  b.firstSolveLeased = false;
  expect(pick([a, b], "structure-first")).toMatchObject({
    id: "b",
    structure: { mode: "coverage" },
  });
  expect(pick([a, b], "coverage-first").id).toBe("b");
  expect(pick([a, b], "fifo").id).toBe("a");
  b.firstSolveLeased = true;
  b.ms = undefined;
  expect(chooseRun("structure-first", [a, b], [], [], 1, new Map([["a", 1]]))).toMatchObject({
    id: "b",
    structure: { mode: "rotation" },
  });
});
it("uses physical work before the first known gap and preserves the visible winner on ties", () => {
  const a = planned("a", 10, 100, 500),
    b = planned("b", 20, 200);
  const result = pick([a, b], "structure-first");
  expect(result).toMatchObject({
    id: "b",
    structure: { mode: "work", referenceId: "a", comparableBatches: 2 },
  });
  expect(pick([a, b], "coverage-first").id).toBe("a");
  expect(pick([a, planned("b", 20, 200, 10)], "structure-first")).toMatchObject({
    id: "a",
    structure: { mode: "work-gap" },
  });
  expect(pick([a, planned("b", 20, 100)], "structure-first").id).toBe("a");
  expect(pick([planned("c", 5), a, b], "structure-first")).toMatchObject({
    id: "c",
    fallback: "missing-successor",
  });
  expect(SchedulingDecision.parse({ ...result, planningMs: 1 }).id).toBe("b");
});
it("does not rank through an inconsistent declaration or mix releases", () => {
  const a = planned("a", 10, 100),
    b = planned("b", 20, 200);
  const conflict = planned("b", 10, 15);
  if (conflict.hint.structure) conflict.hint.structure.measurement = 1;
  expect(chooseRun("structure-first", [a, b], [conflict], [], 1, new Map()).fallback).toBe(
    "inconsistent",
  );
  b.firstSolveLeased = false;
  if (b.hint.progress) b.hint.progress.releasedAtMs++;
  expect(pick([a, b], "structure-first").id).toBe("a");
});

function deliveryJob(id: string, total: number, solves: number, verifying = 0, separate = false) {
  const x = planned(id, 100);
  const plan = x.hint.structure;
  if (!plan) throw new Error("missing plan");
  plan.current = { solves: total, separateVerifies: separate ? total : 0 };
  x.hint.solveMs = 100;
  const tags = { job: id, phase: "solve", ...(separate && { verification: "orbit:separate" }) };
  x.delivery = deliveryInput(x.hint, tags, { total, solves, verifying }, 0, 400);
  return x;
}

it("compares only the earliest measurement, keeping direct edges as a tie break", () => {
  const a = deliveryJob("first", 4, 2);
  const b = deliveryJob("direct", 4, 2);
  const c = deliveryJob("later", 4, 1);
  const plan = b.hint.structure;
  if (!plan || !c.hint.structure) throw new Error("missing plan");
  plan.outgoing = {
    kind: "required",
    next: { stage: "parent", gate: "direct", solves: 4, separateVerifies: 0 },
  };
  c.hint.structure.measurement = 1;
  expect(pick([a, b, c], "delivery-first")).toMatchObject({
    id: "direct",
    structure: {
      mode: "delivery-work",
      comparableBatches: 2,
      delivery: { remainingMs: 200, direct: true },
    },
  });
  expect(pick([a, c], "delivery-first")).toMatchObject({
    id: "first",
    structure: { mode: "measurement" },
  });
  plan.outgoing = { kind: "conditional", next: plan.outgoing.next };
  expect(pick([a, b], "delivery-first").id).toBe("first");
});

it("charges outstanding solve and verification once, including the unmaterialized part", () => {
  const a = deliveryJob("a", 10, 2, 1, true);
  const b = deliveryJob("b", 4, 3);
  a.hint.verifyMs = 50;
  // One active solve and a verification are already included in the five remaining phases.
  const running = {
    ...a,
    id: "active",
    delivery: deliveryInput(
      a.hint,
      { job: "a", phase: "solve", verification: "orbit:separate" },
      { total: 10, solves: 2, verifying: 1 },
      0,
      400,
      80,
    ),
  };
  const pending = {
    ...a,
    id: "verify",
    delivery: deliveryInput(
      a.hint,
      { job: "a", phase: "verify" },
      { total: 10, solves: 2, verifying: 1 },
      0,
      400,
    ),
  };
  expect(pick([a, b], "delivery-first").id).toBe("b");
  const choice = chooseRun("delivery-first", [a, b], [running], [pending], 1, new Map());
  expect(choice).toMatchObject({
    id: "a",
    structure: {
      mode: "delivery-work",
      delivery: { total: 10, solves: 2, separateVerifies: 3, remainingMs: 270 },
    },
  });
  a.hint.verifyMs = undefined;
  expect(pick([b, a], "delivery-first")).toMatchObject({
    id: "a",
    structure: { mode: "delivery-fraction" },
  });
});

it("does not treat an unknown verify cost as free, or override unsupported job shapes", () => {
  const a = deliveryJob("a", 2, 1, 1, true);
  const b = deliveryJob("b", 10, 9);
  expect(pick([a, b], "delivery-first")).toMatchObject({
    id: "b",
    structure: { mode: "delivery-fraction" },
  });
  const counts = { total: 2, solves: 1, verifying: 1 };
  expect(deliveryInput(a.hint, { job: "a", phase: "solve" }, counts, 0, 400)).toBeUndefined();
  expect(
    deliveryInput(a.hint, { job: "a", phase: "verify" }, { ...counts, total: 3 }, 0, 400),
  ).toBeUndefined();
  expect(
    deliveryInput(
      a.hint,
      { job: "a", phase: "solve", batch_size: "2", verification: "orbit:separate" },
      counts,
      0,
      400,
    ),
  ).toBeUndefined();
  const missing = pick([a, { ...b, delivery: undefined }], "delivery-first");
  expect(missing.id).toBe(missing.choices["no-feedback"]);
  expect(missing.fallback).toBe("missing-progress");
  b.hint.progress = { rounds: 0, sumMs: 0, releasedAtMs: 500 };
  expect(pick([a, b], "delivery-first").fallback).toBe("invalid-release");
});
