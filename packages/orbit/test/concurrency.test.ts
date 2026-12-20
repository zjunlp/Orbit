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

const rolling = {
  latencyGroup: "medium",
  latencySamples: 6,
  latencyMs: 100,
  waiting: 0,
  queuePeak: 0,
  queueCoverageMs: 55_000,
  windowMs: 60_000,
  requests: 6,
};
function v2(initial = 1, ceiling = 16, gateway = true) {
  const { res } = fixture();
  const c = new AdaptiveController({
    version: 2,
    initial,
    step: 4,
    windowSec: 60,
    inferenceFile: gateway ? "/signals" : undefined,
  });
  let now = 0;
  const snapshot = () => AdaptiveConcurrency.parse(c.snapshot(ceiling));
  function sample(
    trials = 0,
    signals: Parameters<typeof c.advance>[2] = rolling,
    active = snapshot().limit,
    blocked = true,
    verify = 0,
    bench = true,
  ) {
    const adaptive = snapshot();
    c.due(now, adaptive, bench);
    c.observeLoad(now, active, blocked, verify);
    for (let i = 0; i < trials; i++) c.observeTrial(true);
    now += 60_000;
    res.admission = {
      starting: 0,
      maxStarting: 4,
      adaptive,
      reason: null,
      activeDockerRuns: active,
    };
    const last = c.advance(now, res, { ioPct: 1, ...signals });
    expect(snapshot().last).toEqual(last);
    return last;
  }
  return { c, res, snapshot, sample };
}

it("v2 is opt-in, preserves fixed mode and rejects static partitioning", () => {
  vi.stubEnv("ORBIT_ADAPTIVE_CONCURRENCY", "2");
  expect(adaptiveController("fifo")?.snapshot()).toMatchObject({ version: 2, limit: 8 });
  expect(() => adaptiveController("static-split")).toThrow("fixed");
});

it.each([
  [1, 2],
  [2, 3],
  [8, 10],
  [15, 16],
])("probes a bounded step at %s and confirms only after actual use", (initial, target) => {
  const { sample, snapshot } = v2(initial);
  expect(sample(1)).toMatchObject({
    from: initial,
    to: target,
    probeFrom: initial,
    reason: "probe-grow",
  });
  expect(sample(1, rolling, initial)).toMatchObject({
    to: target,
    probeUsedMs: 0,
    reason: "probe-pending",
  });
  expect(sample(1)).toMatchObject({ to: target, probeUsedMs: 60_000, reason: "probe-observing" });
  expect(sample(1)).toMatchObject({ to: target, reason: "probe-accepted" });
  expect(snapshot().probeFrom).toBeUndefined();
});

it("does not claim progress or lasting capacity for a probe with no additional lease", () => {
  const { sample } = v2();
  sample(1);
  expect(sample(1, rolling, 1)?.reason).toBe("probe-pending");
  expect(sample(1, rolling, 1)).toMatchObject({ to: 1, reason: "probe-unused", cooldown: 2 });
  expect(sample(1)?.to).toBe(1);
  expect(sample(1)?.to).toBe(1);
  expect(sample(1)?.to).toBe(2);
});

it("exposes a single no-sample slot on sustained low pressure until real goodput returns", () => {
  const { sample } = v2();
  expect(sample()?.to).toBe(1);
  expect(sample()).toMatchObject({ to: 2, reason: "probe-no-samples", validTrials: 0 });
  expect(sample()?.reason).toBe("probe-observing");
  expect(sample()).toMatchObject({ to: 2, reason: "probe-progress", validTrials: 0 });
  for (let i = 0; i < 4; i++) expect(sample()?.to).toBe(2);
  expect(sample(1)).toMatchObject({ to: 3, reason: "probe-grow" });
});

it("refuses to extrapolate a point reading, stale data or a missing service signal", () => {
  for (const signals of [
    { waiting: 0 },
    { ...rolling, queueAgeMs: 20_000 },
    { ...rolling, requests: 0, latencySamples: 0 },
    { ...rolling, queuePeak: undefined },
    { ...rolling, queueCoverageMs: 44_999 },
    { ...rolling, stale: true },
    { ...rolling, ioPct: 10 },
  ]) {
    const { sample } = v2();
    for (let i = 0; i < 3; i++) expect(sample(0, signals)?.to).toBe(1);
  }
  const { sample } = v2(1, 16, false);
  for (let i = 0; i < 3; i++) expect(sample(0, {})?.to).toBe(1);
});

it("rolls back on a newly reported queue, invalid results or lack of evidence without cancelling leases", () => {
  for (const reason of ["invalid", "inference-queue", "stale"]) {
    const { sample, c } = v2();
    sample(1);
    if (reason === "invalid") c.observeTrial(false);
    const signals =
      reason === "inference-queue"
        ? { waiting: 1, latencyStale: true }
        : { waiting: 0, stale: reason === "stale" };
    expect(sample(0, signals)).toMatchObject({
      reason: `rollback-${reason}`,
      from: 2,
      to: 1,
      cooldown: 2,
    });
    expect(sample(1, { waiting: 1 }, 2)).toMatchObject({
      to: 1,
      reason: "draining",
      drainingMs: 60_000,
    });
  }
  const { sample } = v2();
  sample(1);
  sample(0, { waiting: 0 });
  expect(sample(0, { waiting: 0 })).toMatchObject({ reason: "probe-unconfirmed", to: 1 });
});

it("delays soft reductions during drain and settling but always honors hard pressure", () => {
  const { sample, c } = v2(8);
  expect(sample(0, { waiting: 1 })).toMatchObject({ reason: "inference-queue", to: 6 });
  expect(sample(0, { waiting: 1 }, 8)).toMatchObject({
    reason: "draining",
    pressure: ["inference-queue"],
    to: 6,
  });
  expect(sample(0, { waiting: 1 }, 6)).toMatchObject({ reason: "settling", to: 6 });
  expect(sample(0, { waiting: 1 }, 6)).toMatchObject({ reason: "inference-queue", to: 4 });
  c.observeCleanup(true, false, true);
  expect(sample(0, { waiting: 1, ioPct: 30 }, 6)).toMatchObject({
    reason: "oom",
    to: 3,
    pressure: ["oom", "io", "inference-queue"],
  });
});

it("holds for one slow comparable window; changes of latency group or sample count do not count", () => {
  const { sample } = v2(8);
  const signals = { waiting: 0, latencyGroup: "medium", latencySamples: 7, latencyMs: 100 };
  sample(0, signals);
  expect(sample(0, { ...signals, latencyMs: 200, latencySamples: 4 })?.to).toBe(8);
  expect(sample(0, { ...signals, latencyMs: 200, latencyGroup: "large" })?.to).toBe(8);
  expect(sample(0, { ...signals, latencyMs: 160 })).toMatchObject({
    reason: "soft-pressure",
    to: 8,
  });
  expect(sample(0, { ...signals, latencyMs: 170 })).toMatchObject({
    reason: "inference-latency",
    to: 6,
  });
});

it("checks stable rates only with comparable workload mix and preserves observed pressure on reset", () => {
  const { sample, c } = v2(8, 8);
  sample(5);
  expect(sample(2, rolling, 8, true, 7)?.to).toBe(8);
  sample(5);
  expect(sample(2)).toMatchObject({ reason: "throughput", to: 6 });
  c.observeCleanup(true, false, true);
  c.idle();
  expect(sample()).toMatchObject({ reason: "oom", to: 4 });
});

it("clears unconfirmed slots at idle without overwriting a lower ceiling", () => {
  const { sample, c } = v2(8);
  sample(1);
  expect(c.snapshot(9).limit).toBe(9);
  c.idle();
  expect(c.snapshot()).toMatchObject({ limit: 8, cooldown: 0 });
  expect(c.snapshot().probeFrom).toBeUndefined();
});

it("allows only measured small steps on a gateway without comparable latency", () => {
  const { sample } = v2(8);
  expect(sample(1, { waiting: 0, latencyMs: 80 })).toMatchObject({ reason: "probe-grow", to: 9 });
});

it("requires comparable latency spikes in the same group and backs off immediately during a probe", () => {
  const { sample } = v2(8);
  const group = { ...rolling, latencyGroup: "small" };
  sample(0, { ...rolling, windowMs: undefined });
  sample(0, { ...group, windowMs: undefined });
  expect(sample(0, { ...group, latencyMs: 250 })?.to).toBe(8);
  expect(sample(0, { ...rolling, latencyMs: 250 })?.to).toBe(8);
  expect(sample(1)?.to).toBe(10);
  expect(sample(1, { ...rolling, latencyMs: 250 })).toMatchObject({
    reason: "rollback-inference-latency",
    to: 8,
  });
});

it("integrates demand time, requires an eligible waiter at the end and excludes partial probe windows", () => {
  const { c, snapshot, res } = v2();
  function finish(now: number, active: number, blocked: boolean) {
    c.observeLoad(now, active, blocked);
    c.observeTrial(true);
    res.admission = {
      starting: 0,
      maxStarting: 4,
      adaptive: snapshot(),
      reason: null,
      activeDockerRuns: active,
    };
    return c.advance(now, res, { ioPct: 2, ...rolling });
  }
  c.due(0, snapshot(), true);
  c.observeLoad(0, 1, false);
  c.observeLoad(40_000, 1, true);
  expect(finish(60_000, 1, true)).toMatchObject({ blockedMs: 20_000, to: 1 });
  expect(finish(120_000, 1, false)).toMatchObject({ blockedMs: 60_000, to: 1 });
  c.observeLoad(130_000, 1, true);
  expect(finish(180_000, 1, true)).toMatchObject({ blockedMs: 50_000, to: 2 });
  c.observeLoad(199_000, 2, true);
  expect(finish(240_000, 2, true)).toMatchObject({ probeUsedMs: 41_000, reason: "probe-started" });
  expect(finish(300_000, 2, true)?.reason).toBe("probe-observing");
  expect(finish(360_000, 2, true)?.reason).toBe("probe-accepted");
});
