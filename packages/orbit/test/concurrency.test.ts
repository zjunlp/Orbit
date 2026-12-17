import { afterEach, expect, it, vi } from "vitest";
import { AdaptiveConcurrency, NodeResources } from "../src/contracts/index.ts";
import { AdaptiveController, adaptiveController } from "../src/resources/concurrency.ts";

afterEach(() => {
  vi.unstubAllEnvs();
});

function fixture(ceiling = 48) {
  const c = new AdaptiveController({ initial: 8, step: 4, windowSec: 60 });
  const res = NodeResources.parse({
    node: "local",
    probedAt: new Date().toISOString(),
    gpuError: null,
    gpus: [],
    cpu: { count: 20, busy: 0, load1: 0 },
    memory: { totalGB: 100, availableGB: 90 },
    disk: { path: "/", totalGB: 100, freeGB: 50 },
  });
  let time = 0;
  const snapshot = () => AdaptiveConcurrency.parse(c.snapshot(ceiling));
  c.due(time, snapshot(), false);
  function sample(
    trials = 0,
    signals: Parameters<typeof c.advance>[2] = {},
    saturated = true,
    active = 0,
  ) {
    if (saturated) c.saturated();
    for (let i = 0; i < trials; i++) c.observeTrial(true);
    time += 60000;
    res.admission = {
      starting: 0,
      maxStarting: 4,
      adaptive: snapshot(),
      reason: null,
      activeDockerRuns: active,
    };
    const last = c.advance(time, res, signals);
    expect(snapshot().last).toEqual(last);
    return last;
  }
  return { c, res, sample, snapshot };
}

it("opts in independently of ranking and rejects ambiguous experiments", () => {
  vi.stubEnv("ORBIT_ADAPTIVE_CONCURRENCY", undefined);
  expect(adaptiveController()).toBeUndefined();
  vi.stubEnv("ORBIT_ADAPTIVE_CONCURRENCY", "0");
  expect(adaptiveController("fifo")).toBeUndefined();
  vi.stubEnv("ORBIT_ADAPTIVE_CONCURRENCY", "true");
  expect(() => adaptiveController()).toThrow("ORBIT_ADAPTIVE_CONCURRENCY");
  vi.stubEnv("ORBIT_ADAPTIVE_CONCURRENCY", "1");
  expect(adaptiveController()?.snapshot()).toEqual({
    limit: 8,
    ceiling: 48,
    initial: 8,
    step: 4,
    windowSec: 60,
  });
  expect(() => adaptiveController("static-split")).toThrow("fixed");
  vi.stubEnv("ORBIT_ADAPTIVE_INFERENCE_FILE", "relative");
  expect(() => adaptiveController()).toThrow("absolute");
  vi.stubEnv("ORBIT_ADAPTIVE_INFERENCE_FILE", "/signals");
  for (const name of [
    "ORBIT_ADAPTIVE_INITIAL",
    "ORBIT_ADAPTIVE_WINDOW_SEC",
    "ORBIT_ADAPTIVE_STEP",
  ]) {
    vi.stubEnv(name, "0");
    expect(() => adaptiveController()).toThrow(name);
    vi.stubEnv(name, "2");
  }
  expect(adaptiveController("fifo")?.snapshot(1)).toEqual({
    limit: 1,
    ceiling: 1,
    initial: 1,
    step: 2,
    windowSec: 2,
  });
});

it("separates physical runs from trials and requires usable feedback and saturation", () => {
  const { c, sample } = fixture();
  c.observeCleanup(true, true, false);
  c.observeCleanup(true, true, false);
  expect(sample()).toMatchObject({
    metric: "trials",
    completedRuns: 2,
    validTrials: 0,
    reason: "no-samples",
    to: 8,
  });
  c.observeTrial(false);
  expect(sample(1)).toMatchObject({ invalidTrials: 1, validTrials: 1, reason: "invalid", to: 8 });
  expect(sample(1, {}, false)).toMatchObject({ reason: "unsaturated", to: 8 });
  expect(sample(1, { stale: true })).toMatchObject({ reason: "stale", to: 8 });
  c.observeCleanup(false, true, false);
  c.observeCleanup(false, false, false);
  expect(sample()).toMatchObject({ metric: "runs", completedRuns: 1, ratePerMinute: 1, to: 12 });
});

it("compares rates on full windows, skips missing samples and clamps to both bounds", () => {
  const { c, sample, snapshot } = fixture(14);
  expect(c.due(59999, snapshot(), true)).toBe(false);
  expect(sample(4)).toMatchObject({ reason: "grow", from: 8, to: 12 });
  expect(sample(4)).toMatchObject({ reason: "plateau", to: 12 });
  expect(sample(5)).toMatchObject({ reason: "grow", to: 14 });
  expect(sample(6)).toMatchObject({ reason: "ceiling", to: 14 });
  expect(sample(3)).toMatchObject({ reason: "throughput", to: 10 });
  expect(sample()).toMatchObject({ reason: "no-samples", to: 10 });
  for (let i = 0; i < 12; i++) sample(0, { waiting: 1 });
  expect(snapshot().limit).toBe(1);
});

it("decreases on pressure and never grows back into draining leases", () => {
  const { c, res, sample } = fixture();
  c.observeCleanup(true, false, true);
  c.idle();
  expect(sample()).toMatchObject({ reason: "oom", to: 6 });
  expect(sample(1, {}, true, 7)).toMatchObject({ reason: "draining", to: 6 });
  expect(sample(1, {}, true, 6)).toMatchObject({ reason: "grow", to: 10 });
  res.cpu.busy = 19;
  expect(sample()).toMatchObject({ reason: "cpu", to: 7 });
  res.cpu.busy = 0;
  res.memory.availableGB = 10;
  expect(sample()).toMatchObject({ reason: "memory", to: 5 });
  res.memory.availableGB = 80;
  expect(sample(0, { ioPct: 20 })).toMatchObject({ reason: "io", to: 3 });
  expect(sample(0, { waiting: 1 })).toMatchObject({ reason: "inference-queue", to: 2 });
});

it("tracks mean Docker startup and gateway latency within a busy period", () => {
  const { c, sample, snapshot } = fixture();
  c.observeStart(500);
  c.observeStart(1500);
  expect(sample(1, { latencyMs: 100 })).toMatchObject({ startupMs: 1000, to: 12 });
  c.observeStart(1600);
  expect(sample(1, { latencyMs: 125 })).toMatchObject({ reason: "startup", to: 9 });
  expect(sample(1, { latencyMs: 190 })).toMatchObject({ reason: "inference-latency", to: 6 });
  c.idle();
  expect(c.due(900000, snapshot(), true)).toBe(false);
  expect(c.due(910000, c.snapshot(2), true)).toBe(false);
  expect(snapshot().limit).toBe(2);
  expect(c.due(960000, snapshot(), true)).toBe(false);
});
