import { afterEach, expect, it, vi } from "vitest";
import { Run, SchedulingWorkload, workloadDuration } from "../src/contracts/index.ts";
import { OnlineForecasts } from "../src/runs/forecast.ts";
import { Store } from "../src/store/index.ts";

const stores: Store[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

const progress = { releasedAtMs: 1, rounds: 0, sumMs: 0 };
const step = { stage: "step" };
function hint(
  batch: string,
  online: NonNullable<SchedulingWorkload["online"]> = step,
): SchedulingWorkload {
  return { chain: "A", batch, progress, online };
}

function fixture() {
  const store = new Store(":memory:");
  stores.push(store);
  const forecasts = new OnlineForecasts();
  let n = 0;
  function sample(
    workload: SchedulingWorkload,
    at: number,
    ms: number,
    phase = "solve",
    overrides: Partial<Run> = {},
  ) {
    const id = String(++n);
    const iso = (t: number) => new Date(t).toISOString();
    const run = Run.parse({
      id,
      state: "succeeded",
      cleanup: "done",
      node: "local",
      reason: null,
      exitCode: 0,
      createdAt: iso(at - 5),
      startedAt: iso(at + 1),
      endedAt: iso(at + ms - 1),
      containerId: null,
      image: null,
      code: null,
      note: "",
      spec: { image: "fixture", command: ["true"], workload, tags: { phase } },
      lease: {
        runId: id,
        id,
        state: "released",
        node: "local",
        gpuIds: [],
        cpus: 1,
        memGB: 1,
        createdAt: iso(at),
        releasedAt: iso(at + ms),
      },
      ...overrides,
    });
    store.putRun(run);
    forecasts.observe(run);
    return run;
  }
  return { store, forecasts, sample };
}

it("learns each physical lease once, after successful local cleanup, with strict time and release isolation", () => {
  const { store, forecasts, sample } = fixture();
  const a = hint("first");
  const scan = vi.spyOn(store, "onlineRuns");
  const read = (now: number) => forecasts.estimate(store, a, 10, now);
  sample(a, 20, 20);
  sample(a, 20, 50, "verify");
  sample(a, 20, 999, "solve", { state: "failed" });
  sample(a, 20, 999, "solve", { state: "cancelled" });
  sample(a, 20, 999, "solve", { cleanup: "pending" });
  sample(a, 20, 999, "solve", { remote: true });
  sample(a, 20, 999, "solve", { origin: "upstream" });
  sample(a, 20, 999, "solve", { lease: null });
  sample(a, 20, 999, "other");
  sample({ ...a, chain: "B" }, 20, 999);
  sample({ ...a, progress: { ...progress, releasedAtMs: 2 } }, 20, 999);
  sample({ ...a, online: undefined }, 20, 999);
  expect(read(40)).toMatchObject({ solveSamples: 0, verifySamples: 0 });
  expect(read(41)).toMatchObject({ solveSamples: 1, solveMs: 20, verifySamples: 0 });
  const after = sample(a, 40, 40);
  forecasts.observe(after);
  expect(read(2000)).toMatchObject({
    solveSamples: 2,
    verifySamples: 1,
    solveMs: 30,
    verifyMs: 50,
  });
  expect(scan).toHaveBeenCalledTimes(1);
  expect(new OnlineForecasts().estimate(store, a, 10, 2000)).toEqual(read(2000));
  expect(read(40)?.solveMs).toBeUndefined();
  expect(forecasts.estimate(store, { ...a, online: undefined }, 10, 2000)).toBeUndefined();
  expect(forecasts.estimate(store, a, 0, 2000)).toBeUndefined();
});

it("uses optional priors only until each local phase is observed and keeps a cold verification unknown", () => {
  const { store, forecasts, sample } = fixture();
  const a = { ...hint("a"), solveMs: 100, verifyMs: 35 };
  expect(forecasts.estimate(store, a, 10, 12)).toMatchObject({
    solveMs: 100,
    verifyMs: 35,
    solveSamples: 0,
  });
  sample(a, 20, 55);
  expect(forecasts.estimate(store, a, 10, 100)).toMatchObject({
    solveMs: 55,
    verifyMs: 35,
    solveSamples: 1,
  });
  expect(
    workloadDuration({ ...a, verifyMs: undefined }, { phase: "verify" }, 0, false),
  ).toBeUndefined();
  expect(
    workloadDuration(
      { ...a, verifyMs: undefined, online: undefined },
      { phase: "verify" },
      0,
      false,
    ),
  ).toBe(100);
});

it("counts only resolved opportunities of the matching stage and closes all siblings together", () => {
  const { store, forecasts, sample } = fixture();
  sample(hint("p0", { stage: "parent" }), 20, 10);
  sample(hint("s0", { stage: "screen", previous: "p0", continued: true, gapMs: 42 }), 50, 20);
  const dev = hint("d0", { stage: "dev", previous: "s0", continued: true, gapMs: 0 });
  sample(dev, 90, 30);
  sample(dev, 100, 40);
  sample(dev, 150, 15, "verify");
  sample(hint("p1", { stage: "parent", previous: "d0", continued: true, gapMs: 0 }), 200, 20);
  sample(hint("s1", { stage: "screen", previous: "p1", continued: true, gapMs: 36 }), 240, 20);
  sample(hint("p2", { stage: "parent", previous: "s1", continued: false }), 280, 20);
  sample(hint("s2", { stage: "screen", previous: "p2", continued: true, gapMs: 30 }), 320, 15);
  const p3 = hint("p3", { stage: "parent", previous: "s2" });
  sample(p3, 360, 15);
  expect(forecasts.estimate(store, p3, 355, 380)).toMatchObject({
    opportunities: 3,
    continuations: 3,
    workSamples: 3,
    next: { gapMs: 36, workMs: 20, probability: 1 },
  });
  const s3 = hint("s3", { stage: "screen", previous: "p3", continued: true, gapMs: 33 });
  expect(forecasts.estimate(store, s3, 400, 410)).toMatchObject({
    opportunities: 2,
    continuations: 1,
    workSamples: 1,
    next: { gapMs: 0, workMs: 85, probability: 0.5 },
  });
});

it("rejects malformed transition labels", () => {
  const a = hint("first");
  for (const online of [
    { previous: "first" },
    { continued: true, gapMs: 2 },
    { previous: "x", continued: true },
    { previous: "x", continued: false, gapMs: 0 },
    { previous: "x", gapMs: 10 },
  ])
    expect(SchedulingWorkload.safeParse({ ...a, online: { ...step, ...online } }).success).toBe(
      false,
    );
  expect(SchedulingWorkload.safeParse({ ...a, progress: undefined }).success).toBe(false);
});

const counts = { solves: 3, separateVerifies: 3 };
const train: NonNullable<SchedulingWorkload["structure"]> = {
  version: 1,
  planId: "demo",
  measurement: 0,
  stage: "train",
  remainingMeasurements: 1,
  current: counts,
  outgoing: { kind: "required", next: { ...counts, stage: "train", gate: "proposal-or-replay" } },
};
it("validates a frozen plan without importing priors or inventing a terminal", () => {
  const fixed = { ...hint("h0"), structure: train };
  expect(SchedulingWorkload.parse(fixed)).toEqual(fixed);
  for (const change of [
    { online: undefined },
    { next: { gapMs: 1, workMs: 1 } },
    { verifyMs: 2 },
    { structure: { ...train, outgoing: { kind: "required" } } },
    { structure: { ...train, outgoing: { ...train.outgoing, kind: "terminal" } } },
    { structure: { ...train, current: { ...counts, solves: 0 } } },
    { structure: { ...train, measurement: -1 } },
  ]) {
    expect(SchedulingWorkload.safeParse({ ...fixed, ...change }).success).toBe(false);
  }
});
it("counts first leases independently of success and prices H1 inside H0 after cleanup", () => {
  const { store, forecasts, sample } = fixture();
  const a = { ...hint("h0"), structure: train };
  const read = (now: number, f = forecasts) => f.estimate(store, a, 10, now)?.structure;
  expect(read(15)?.firstSolveLeased).toBe(false);
  sample(a, 20, 20, "solve", { state: "failed" });
  expect(read(20)?.firstSolveLeased).toBe(true);
  expect(read(45, new OnlineForecasts())).toEqual(read(45));
  expect(forecasts.estimate(store, a, 10, 45)?.solveSamples).toBe(0);
  sample(a, 50, 15);
  expect(read(67)?.workMs).toBeUndefined();
  sample(a, 70, 10, "verify");
  expect(read(80)?.workMs).toBeUndefined();
  expect(read(81)).toMatchObject({ kind: "required", firstSolveLeased: true, workMs: 75 });
  expect(read(81)?.gapMs).toBeUndefined();
  expect(read(81, new OnlineForecasts())).toEqual(read(81));
  expect(forecasts.estimate(store, a, 10, 81)?.workSamples).toBe(0);
  const b = { ...a, progress: { ...progress, releasedAtMs: 2 } };
  expect(forecasts.estimate(store, b, 10, 81)?.structure?.firstSolveLeased).toBe(false);
});

it("counts an integrated trial once without needing a separate verifier", () => {
  const { store, forecasts, sample } = fixture();
  const a: SchedulingWorkload = {
    ...hint("h0"),
    structure: {
      ...train,
      current: { solves: 1, separateVerifies: 0 },
      outgoing: {
        kind: "conditional",
        next: { solves: 4, separateVerifies: 0, stage: "dev", gate: "direct" },
      },
    },
  };
  sample(a, 20, 50);
  expect(forecasts.estimate(store, a, 10, 71)?.structure).toMatchObject({
    kind: "conditional",
    workMs: 200,
    gapMs: 0,
  });
});

it("separates an unmeasured proposal from direct transitions", () => {
  const { store, forecasts, sample } = fixture();
  const a = { ...hint("h0"), structure: train };
  const b = {
    ...hint("h1", { ...step, previous: "h0", continued: true, gapMs: 0 }),
    structure: train,
  };
  const c = {
    ...hint("h2", { ...step, previous: "h1", continued: true, gapMs: 80 }),
    structure: train,
  };
  sample(a, 20, 10);
  sample(b, 40, 10);
  const estimate = forecasts.estimate(store, c, 140, 141);
  expect(estimate?.gapMs).toBe(40);
  expect(estimate?.structure?.gapMs).toBe(80);
});
