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
function recoveryFixture(initial = 1, ceiling = 16, gateway = true, version: 2 | 3 = 2) {
  const { res } = fixture();
  const c = new AdaptiveController({
    version,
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
  const { sample, snapshot } = recoveryFixture(initial);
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
  const { sample } = recoveryFixture();
  sample(1);
  expect(sample(1, rolling, 1)?.reason).toBe("probe-pending");
  expect(sample(1, rolling, 1)).toMatchObject({ to: 1, reason: "probe-unused", cooldown: 2 });
  expect(sample(1)?.to).toBe(1);
  expect(sample(1)?.to).toBe(1);
  expect(sample(1)?.to).toBe(2);
});

it("exposes a single no-sample slot on sustained low pressure until real goodput returns", () => {
  const { sample } = recoveryFixture();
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
    const { sample } = recoveryFixture();
    for (let i = 0; i < 3; i++) expect(sample(0, signals)?.to).toBe(1);
  }
  const { sample } = recoveryFixture(1, 16, false);
  for (let i = 0; i < 3; i++) expect(sample(0, {})?.to).toBe(1);
});

it("rolls back on a newly reported queue, invalid results or lack of evidence without cancelling leases", () => {
  for (const reason of ["invalid", "inference-queue", "stale"]) {
    const { sample, c } = recoveryFixture();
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
  const { sample } = recoveryFixture();
  sample(1);
  sample(0, { waiting: 0 });
  expect(sample(0, { waiting: 0 })).toMatchObject({ reason: "probe-unconfirmed", to: 1 });
});

it("delays soft reductions during drain and settling but always honors hard pressure", () => {
  const { sample, c } = recoveryFixture(8);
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
  const { sample } = recoveryFixture(8);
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
  const { sample, c } = recoveryFixture(8, 8);
  sample(5);
  expect(sample(2, rolling, 8, true, 7)?.to).toBe(8);
  sample(5);
  expect(sample(2)).toMatchObject({ reason: "throughput", to: 6 });
  c.observeCleanup(true, false, true);
  c.idle();
  expect(sample()).toMatchObject({ reason: "oom", to: 4 });
});

it("clears unconfirmed slots at idle without overwriting a lower ceiling", () => {
  const { sample, c } = recoveryFixture(8);
  sample(1);
  expect(c.snapshot(9).limit).toBe(9);
  c.idle();
  expect(c.snapshot()).toMatchObject({ limit: 8, cooldown: 0 });
  expect(c.snapshot().probeFrom).toBeUndefined();
});

it("allows only measured small steps on a gateway without comparable latency", () => {
  const { sample } = recoveryFixture(8);
  expect(sample(1, { waiting: 0, latencyMs: 80 })).toMatchObject({ reason: "probe-grow", to: 9 });
});

it("requires comparable latency spikes in the same group and backs off immediately during a probe", () => {
  const { sample } = recoveryFixture(8);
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
  const { c, snapshot, res } = recoveryFixture();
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

const point = { waiting: 0, latencyMs: 120 };

it("opts into v3 without changing fixed or static partition admission", () => {
  vi.stubEnv("ORBIT_ADAPTIVE_CONCURRENCY", "3");
  expect(adaptiveController("fifo")?.snapshot()).toMatchObject({ version: 3, limit: 8 });
  expect(() => adaptiveController("static-split")).toThrow("fixed");
});

it("v3 can use legacy point observations for one long-running probe but cannot stack them", () => {
  const { sample } = recoveryFixture(1, 8, true, 3);
  expect(sample(0, point)).toMatchObject({ reason: "no-samples", evidence: "point" });
  expect(sample(0, point)).toMatchObject({ reason: "probe-activity", to: 2, validTrials: 0 });
  expect(sample(0, point)?.reason).toBe("probe-observing");
  expect(sample(0, point)).toMatchObject({ reason: "probe-progress", to: 2, validTrials: 0 });
  for (let n = 0; n < 5; n++) expect(sample(0, point)?.to).toBe(2);
  expect(sample(1, point)).toMatchObject({ to: 3, reason: "probe-grow", evidence: "valid" });
});

it("v3 can recover on a local completion below the starting limit without claiming a valid trial", () => {
  const { c, sample } = recoveryFixture(4, 8, true, 3);
  const noLatency = { waiting: 0, latencyStale: true };
  expect(sample(0, { ...noLatency, ioPct: 20 })).toMatchObject({ to: 3, reason: "io" });
  sample(0, noLatency);
  c.observeCleanup(true, true, false);
  expect(sample(0, noLatency)).toMatchObject({
    to: 4,
    reason: "probe-run",
    evidence: "run",
    validTrials: 0,
  });
  c.observeCleanup(true, true, false);
  expect(sample(0, noLatency)).toMatchObject({ to: 4, reason: "probe-progress", validTrials: 0 });
  for (let n = 0; n < 3; n++) expect(sample(0, noLatency)?.to).toBe(4);
});

it("v3 bounds catch-up by initial capacity and confirms only observed extra usage", () => {
  const { sample } = recoveryFixture(8, 16, true, 3);
  expect(sample(0, { waiting: 1 })?.to).toBe(6);
  expect(sample(1, point)).toMatchObject({ to: 8, reason: "probe-recover", probeFrom: 6 });
  expect(sample(1, point, 7)).toMatchObject({ to: 7, reason: "probe-accepted", probeFrom: 6 });
  expect(sample(1, point)).toMatchObject({ to: 8, reason: "probe-recover" });
});

it.each([true, false])(
  "v3 waits through an isolated startup spike and retracts sustained slow starts (repeat %s)",
  (repeat) => {
    const { c, snapshot, sample } = recoveryFixture(1, 8, true, 3);
    c.due(0, snapshot(), true);
    c.observeStart(300);
    expect(sample(1, point)?.to).toBe(2);
    c.observeStart(1900);
    expect(sample(1, point)).toMatchObject({
      to: 2,
      reason: "probe-startup-hold",
      pressure: ["startup"],
    });
    c.observeStart(repeat ? 2000 : 400);
    expect(sample(1, point)).toMatchObject(
      repeat
        ? { to: 1, reason: "rollback-startup", cooldown: 2 }
        : { to: 2, reason: "probe-accepted" },
    );
  },
);

it("v3 does not turn missing telemetry or infeasible backlog into growth", () => {
  for (const signals of [
    { waiting: 0 },
    { latencyMs: 100 },
    { ...point, stale: true },
    { ...point, latencyStale: true },
    { ...point, ioPct: undefined },
  ]) {
    const { sample } = recoveryFixture(1, 8, true, 3);
    for (let n = 0; n < 4; n++) expect(sample(0, signals)?.to).toBe(1);
  }
  const { sample } = recoveryFixture(1, 8, true, 3);
  for (let n = 0; n < 4; n++) expect(sample(1, point, 1, false)?.to).toBe(1);
});

it.each(["oom", "cpu", "memory", "io", "inference-queue", "invalid", "stale"])(
  "v3 never masks %s behind a startup spike",
  (reason) => {
    const { c, res, snapshot, sample } = recoveryFixture(8, 16, true, 3);
    c.due(0, snapshot(), true);
    c.observeStart(300);
    sample(1, point);
    c.observeStart(2500);
    if (reason === "oom") c.observeCleanup(true, false, true);
    if (reason === "invalid") c.observeTrial(false);
    if (reason === "cpu") res.cpu.busy = res.cpu.count;
    if (reason === "memory") res.memory.availableGB = 5;
    const hard = ["oom", "cpu", "memory", "io"].includes(reason);
    const result = sample(0, {
      ...point,
      ioPct: reason === "io" ? 20 : 0,
      stale: reason === "stale",
      waiting: reason === "inference-queue" ? 1 : 0,
    });
    expect(result?.pressure).toContain(reason);
    expect(result?.to).toBe(hard ? 6 : 8);
    expect(result?.cooldown).toBe(2);
  },
);

it.each(["fit", "still-draining", "stale", "busy-io", "short-demand", "backpressure"])(
  "v3 can recover 1 to 3 only after old leases drained and at least half a healthy window has eligible work (%s)",
  (mode) => {
    const { sample, c, res, snapshot } = recoveryFixture(3, 8, true, 3);
    expect(sample(0, { ioPct: 24, waiting: 0 })?.to).toBe(2);
    expect(sample(0, { ioPct: 24, waiting: 0 })?.to).toBe(1);
    const adaptive = snapshot();
    c.due(120_000, adaptive, true);
    c.observeLoad(120_000, 2, false);
    const active = mode === "still-draining" ? 2 : 1;
    c.observeLoad(mode === "short-demand" ? 151_000 : 148_000, active, true);
    c.observeTrial(true);
    res.admission = {
      starting: 0,
      maxStarting: 4,
      adaptive,
      reason: null,
      activeDockerRuns: active,
    };
    const last = c.advance(180_000, res, {
      ioPct: mode === "busy-io" ? 17 : 2,
      stale: mode === "stale",
      waiting: mode === "backpressure" ? 1 : 0,
      latencyMs: 120,
    });
    if (mode === "fit")
      expect(last).toMatchObject({
        reason: "probe-recover",
        from: 1,
        to: 3,
        drainingMs: 28_000,
        blockedMs: 32_000,
      });
    else expect(last?.to).toBe(1);
  },
);

it("v3 hard rollback never leaves an unconfirmed slot when catching up by two", () => {
  const { sample } = recoveryFixture(3, 8, true, 3);
  expect(sample(0, { ...point, ioPct: 24 })?.to).toBe(2);
  expect(sample(0, { ...point, ioPct: 24 })?.to).toBe(1);
  expect(sample(1, point)).toMatchObject({ reason: "probe-recover", from: 1, to: 3 });
  expect(sample(1, { ...point, ioPct: 24 })).toMatchObject({
    from: 3,
    to: 1,
    reason: "io",
    cooldown: 2,
  });
});

it("v3 can use the immediately preceding valid trial once after pressure clears", () => {
  const { sample } = recoveryFixture(4, 8, true, 3);
  expect(sample(1, { ...point, ioPct: 22 })).toMatchObject({ from: 4, to: 3, reason: "io" });
  expect(sample(0, point)).toMatchObject({
    from: 3,
    to: 4,
    reason: "probe-recent",
    evidence: "recent-valid",
    validTrials: 0,
    ratePerMinute: 0,
  });
  expect(sample(0, point)?.reason).toBe("probe-observing");
  expect(sample(0, point)?.reason).toBe("probe-progress");
  expect(sample(0, point)?.to).toBe(4);
});

it("v3 drops prior trial evidence across stale windows, invalid trials and OOM", () => {
  for (const mode of ["stale", "invalid", "oom", "idle"]) {
    const { sample, c, snapshot } = recoveryFixture(4, 8, true, 3);
    c.due(0, snapshot(), true);
    if (mode === "invalid") c.observeTrial(false);
    if (mode === "oom") c.observeCleanup(true, false, true);
    expect(sample(1, { ...point, ioPct: 22 })?.to).toBe(3);
    if (mode === "stale") expect(sample(0, { ...point, stale: true })?.to).toBe(3);
    if (mode === "idle") c.idle();
    expect(sample(0, point)?.to).toBe(3);
  }
});

function dual(cfg: Partial<AdaptiveController["config"]> = {}) {
  const { res } = fixture();
  const c = new AdaptiveController({
    version: 4,
    initial: 8,
    step: 4,
    windowSec: 60,
    inferenceFile: "/test",
    ...cfg,
  });
  const snapshot = () => AdaptiveConcurrency.parse(c.snapshot(16));
  let now = 0;
  c.due(now, snapshot(), true);
  function window(
    signals: Parameters<typeof c.advance>[2] = {},
    demand: "host" | "inference" | "both" | "none" = "none",
    h = snapshot().limit,
    q = Math.min(h, snapshot().inference?.limit ?? h),
    ms = 60_000,
  ) {
    c.due(now, snapshot(), true);
    c.observeLoad(now, h, demand === "host", h - q, {
      active: q,
      blocked: demand === "inference",
      joint: demand === "both",
    });
    now += ms;
    res.admission = {
      starting: 0,
      maxStarting: 4,
      adaptive: snapshot(),
      reason: null,
      activeDockerRuns: h,
      activeInferenceRuns: q,
    };
    const w = c.advance(now, res, { ioPct: 1, waiting: 0, ...signals });
    expect(snapshot().last).toEqual(w);
    return w;
  }
  function solve() {
    c.observeCleanup(true, true, false, true);
    c.observeTrial(true);
  }
  return { c, snapshot, window, solve, res };
}

it("opts in to v4 with independent ablations and a hard ceiling on both limits", () => {
  vi.stubEnv("ORBIT_ADAPTIVE_CONCURRENCY", "4");
  vi.stubEnv("ORBIT_ADAPTIVE_INFERENCE_INITIAL", "12");
  vi.stubEnv("ORBIT_ADAPTIVE_INFERENCE_MAX", "10");
  expect(adaptiveController()?.snapshot()).toMatchObject({
    version: 4,
    filterIo: true,
    limit: 8,
    inference: { limit: 10, ceiling: 10 },
  });
  expect(adaptiveController()?.snapshot(4)).toMatchObject({
    limit: 4,
    inference: { limit: 4, ceiling: 4 },
  });
  for (const key of [
    "ORBIT_ADAPTIVE_SPLIT",
    "ORBIT_ADAPTIVE_IO_FILTER",
    "ORBIT_ADAPTIVE_INFERENCE_INITIAL",
    "ORBIT_ADAPTIVE_INFERENCE_MAX",
  ]) {
    vi.stubEnv(key, "-1");
    expect(() => adaptiveController()).toThrow(key);
    vi.stubEnv(key, "1");
  }
  vi.stubEnv("ORBIT_ADAPTIVE_SPLIT", "0");
  expect(adaptiveController()?.snapshot().inference).toBeUndefined();
  expect(dual({ filterIo: false }).window({ ioPct: 20 })).toMatchObject({ reason: "io", to: 6 });
  expect(dual({ splitInference: false }).window({ ioPct: 20 })).toMatchObject({
    reason: "io-watch",
    to: 8,
  });
});

it("holds the first I/O spike, cuts sustained pressure, and waits for existing leases", () => {
  const { window, solve } = dual();
  solve();
  expect(window({ ioPct: 20 }, "both")).toMatchObject({
    reason: "io-watch",
    ioState: "isolated",
    to: 8,
    inference: { to: 8 },
  });
  expect(window({ ioPct: 20 })).toMatchObject({
    reason: "io",
    ioState: "sustained",
    to: 6,
    inference: { to: 8 },
  });
  expect(window({ ioPct: 24 }, "none", 8)).toMatchObject({ reason: "draining", to: 6 });
  expect(window({ ioPct: 24 })).toMatchObject({ reason: "settling", to: 6 });
  expect(window({ ioPct: 24 })).toMatchObject({ reason: "io-watch", to: 6 });
  expect(window({ ioPct: 24 })?.to).toBe(4);
  expect(window({ ioPct: 40 }, "none", 6)).toMatchObject({ ioState: "critical", to: 3 });
});

it("does not carry I/O spikes across missing readings, gaps or idle time", () => {
  const { window, c, snapshot } = dual();
  const high = { ioPct: 21 };
  window(high);
  expect(window({ ioPct: undefined })?.ioState).toBe("missing");
  expect(window(high)?.ioState).toBe("isolated");
  expect(window(high, "none", 8, 8, 120_000)?.ioState).toBe("isolated");
  c.idle();
  expect(window(high)?.ioState).toBe("isolated");
  expect(snapshot().limit).toBe(8);
  expect(window({ ioPct: 16 })?.ioState).toBe("elevated");
  expect(window({ ...high, ioAvg60Pct: 20 })).toMatchObject({ ioState: "sustained", to: 6 });
  expect(window({ ioPct: undefined, ioFullPct: 20 })).toMatchObject({ ioState: "critical", to: 4 });
  c.observeCleanup(true, false, true);
  expect(window({ ioPct: 25 })).toMatchObject({ reason: "oom", to: 3, inference: { to: 8 } });
});

it("isolates inference congestion, freezes on the first sample and treats gaps conservatively", () => {
  const { window } = dual();
  const warn = { waiting: 2 };
  expect(window(warn)).toMatchObject({ to: 8, inference: { to: 8, reason: "queue-watch" } });
  expect(window({ waiting: undefined, stale: true })?.inference?.reason).toBe("stale");
  expect(window(warn)?.inference?.to).toBe(8);
  expect(window({ queuePeak: 1 })).toMatchObject({
    to: 8,
    inference: { reason: "inference-queue", to: 6 },
  });
  expect(window(warn, "none", 8, 8)?.inference).toMatchObject({ reason: "draining", to: 6 });
  const f = dual({ inferenceFile: undefined, inferenceInitial: 2 });
  f.solve();
  expect(f.window({}, "inference", 2)?.inference).toMatchObject({ reason: "unobserved", to: 2 });
});

it("uses only inference runs to confirm Q and can grow H for local work while Q is stale", () => {
  const { c, window, solve } = dual({ inferenceInitial: 2 });
  c.observeCleanup(true, true, false, false);
  c.observeTrial(true);
  expect(window({}, "inference", 2)).toMatchObject({
    to: 8,
    inference: { completedRuns: 0, to: 2, blockedMs: 60_000 },
  });
  solve();
  expect(window({}, "inference", 2)).toMatchObject({
    to: 8,
    inference: { completedRuns: 1, to: 3 },
  });
  expect(window({ waiting: 1 }, "none", 3)).toMatchObject({
    to: 8,
    inference: { to: 2, reason: "rollback-inference-queue" },
  });
  c.observeTrial(true);
  expect(window({ stale: true, waiting: undefined }, "host", 8, 2)).toMatchObject({
    to: 10,
    inference: { to: 2 },
  });
});

it("grows exactly one joint slot, confirms both sides and rolls back both on pressure", () => {
  for (const mode of ["accept", "queue", "hard", "unused", "idle"]) {
    const { solve, window, snapshot, c } = dual();
    solve();
    expect(window({}, "both")).toMatchObject({
      to: 9,
      inference: { to: 9 },
      jointProbe: true,
      jointBlockedMs: 60_000,
      blockedMs: 0,
    });
    if (mode === "accept") {
      solve();
      expect(window({})).toMatchObject({
        reason: "probe-accepted",
        inference: { reason: "probe-accepted" },
      });
    } else if (mode === "queue") {
      expect(window({ waiting: 1 })).toMatchObject({
        reason: "rollback-joint",
        inference: { reason: "rollback-inference-queue" },
      });
    } else if (mode === "hard") {
      expect(window({ ioPct: 40 })).toMatchObject({
        to: 6,
        reason: "io",
        inference: { reason: "rollback-joint" },
      });
    } else if (mode === "unused") {
      window({}, "none", 8, 8);
      window({}, "none", 8, 8);
    } else c.idle();
    const x = snapshot();
    expect(x.limit).toBe(mode === "accept" ? 9 : mode === "hard" ? 6 : 8);
    expect(x.inference?.limit).toBe(mode === "accept" ? 9 : 8);
    expect(x.probeFrom ?? x.inference?.probeFrom).toBeUndefined();
  }
});

it("withdraws a probe once on continued I/O without cutting the confirmed cap twice", () => {
  const { solve, window } = dual();
  solve();
  window({}, "both");
  solve();
  expect(window({ ioPct: 21 })?.reason).toBe("probe-io-hold");
  expect(window({ ioPct: 23 })).toMatchObject({
    reason: "rollback-io",
    to: 8,
    inference: { to: 8, reason: "rollback-joint" },
  });
});

it("keeps joint acceptance provisional during a single I/O spike", () => {
  const { solve, window, snapshot } = dual();
  solve();
  window({}, "both");
  solve();
  expect(window({ ioPct: 22 })).toMatchObject({
    reason: "probe-io-hold",
    inference: { reason: "probe-accepted" },
  });
  expect(snapshot().inference?.probeFrom).toBe(8);
  solve();
  expect(window({})).toMatchObject({ reason: "probe-accepted", inference: { to: 9 } });
  expect(snapshot().inference?.probeFrom).toBeUndefined();
});

it("never opens half of a joint probe on stale data, one-sided evidence or a fixed Q ceiling", () => {
  for (const mode of ["stale", "verify", "max"]) {
    const f = dual({ inferenceMax: mode === "max" ? 8 : 16 });
    if (mode !== "verify") f.solve();
    else f.c.observeTrial(true);
    expect(
      f.window(mode === "stale" ? { stale: true, waiting: undefined } : {}, "both"),
    ).toMatchObject({ to: 8, inference: { to: 8 } });
    expect(f.snapshot().probeFrom).toBeUndefined();
  }
});

const v5 = { version: 5, initial: 1, inferenceInitial: 4 } as const;
const sharedWindow = { windowMs: 60_000, queueCoverageMs: 60_000, queuePeak: 4, requests: 30 };

it("exposes v5 only on opt-in and supports independent queue and host comparisons", () => {
  vi.stubEnv("ORBIT_ADAPTIVE_CONCURRENCY", "5");
  expect(adaptiveController()?.snapshot()).toMatchObject({
    version: 5,
    recoverFloor: true,
    attributeQueue: true,
    inference: { limit: 8 },
  });
  for (const name of ["ORBIT_ADAPTIVE_QUEUE_ATTRIBUTION", "ORBIT_ADAPTIVE_FLOOR_RECOVERY"]) {
    vi.stubEnv(name, "unknown");
    expect(() => adaptiveController()).toThrow(name);
    vi.stubEnv(name, "0");
  }
  expect(adaptiveController()?.snapshot()).toMatchObject({
    recoverFloor: false,
    attributeQueue: false,
  });
  vi.stubEnv("ORBIT_ADAPTIVE_SPLIT", "0");
  expect(() => adaptiveController()).toThrow("ORBIT_ADAPTIVE_SPLIT");
  vi.stubEnv("ORBIT_ADAPTIVE_CONCURRENCY", "4");
  expect(adaptiveController()?.snapshot()).not.toHaveProperty("recoverFloor");
});

it.each([
  [undefined, "unknown", 6],
  [0, "external", 8],
  [1, "mixed", 6],
  [2, "local", 6],
] as const)(
  "keeps explicit and unknown queue ownership separate (%s)",
  (localWaiting, queueScope, to) => {
    const { window } = dual({ version: 5 });
    const signals = { waiting: 2, localWaiting };
    expect(window(signals)).toMatchObject({
      to: 8,
      inference: { queueScope, queueState: "waiting", to: 8 },
    });
    expect(window(signals)).toMatchObject({
      to: 8,
      inference: { queueScope, queueState: "sustained", to, pressure: ["inference-queue"] },
    });
  },
);

it("requires fresh nonrepeated queue evidence and never charges an unoccupied pool for unknown waits", () => {
  const { window } = dual({ version: 5 });
  const q = { waiting: 1 };
  window(q, "none", 1, 0);
  expect(window(q, "none", 1, 0)?.inference).toMatchObject({ to: 8, reason: "shared-queue" });
  expect(window({ waiting: undefined, stale: true })?.inference).toMatchObject({
    queueState: "stale",
    to: 8,
  });
  expect(window(q)?.inference?.queueState).toBe("waiting");
  expect(window(q, "none", 8, 8, 100_000)?.inference?.queueState).toBe("waiting");
  const fast = dual({ version: 5, windowSec: 10 });
  expect(
    fast.window({ ...q, queueAtMs: 10_000 }, "none", 8, 8, 10_000)?.inference?.queueState,
  ).toBe("waiting");
  expect(fast.window({ ...q, queueAtMs: 10_000 }, "none", 8, 8, 10_000)?.inference).toMatchObject({
    to: 8,
    queueState: "stale",
  });
  expect(
    fast.window({ ...q, queueAtMs: 30_000 }, "none", 8, 8, 10_000)?.inference?.queueState,
  ).toBe("waiting");
});

it("keeps ended peaks visible without treating each as a new live wait", () => {
  const f = dual({ version: 5, inferenceInitial: 4 });
  for (let i = 0; i < 3; i++)
    expect(f.window(sharedWindow, "inference", 4)?.inference).toMatchObject({
      to: 4,
      reason: "peak-watch",
      queueState: "peak",
      queueScope: "unknown",
      pressure: ["inference-queue"],
    });
  for (const extra of [{ queueCoverageMs: 20_000 }, { queuedMs: 30_000 }]) {
    f.solve();
    expect(f.window({ ...sharedWindow, ...extra }, "inference", 4)?.inference?.to).toBe(4);
  }
  f.solve();
  expect(
    f.window({ ...sharedWindow, queuedMs: 5000, localQueuedMs: 0 }, "inference", 4)?.inference,
  ).toMatchObject({ to: 5, queueScope: "external" });
  expect(f.window({ waiting: 1, localWaiting: 0 }, "none", 5)?.inference).toMatchObject({
    to: 4,
    reason: "rollback-inference-queue",
  });
});

it("uses verified local waiting duration but never substitutes aggregate traffic for local completions", () => {
  const long = { ...sharedWindow, queuedMs: 45_000 };
  const q = dual({ version: 5 });
  expect(q.window(long)?.inference).toMatchObject({
    queueScope: "unknown",
    queueState: "peak",
    to: 8,
  });
  expect(q.window({ ...long, localQueuedMs: 30_000 })?.inference).toMatchObject({
    queueScope: "mixed",
    queueState: "sustained",
    to: 6,
  });
  for (const localRequests of [undefined, 0, 2]) {
    const f = dual({ version: 5, inferenceInitial: 2 });
    const sig = { ...sharedWindow, queuePeak: 0, localRequests };
    f.window(sig, "inference", 2);
    expect(f.window(sig, "inference", 2)?.inference?.to).toBe(localRequests ? 3 : 2);
  }
});

it("tests one more host slot only after consecutive actual floor demand and confirms on use and progress", () => {
  const { window, solve } = dual(v5);
  const elevated = { ioPct: 17 };
  expect(window(elevated, "host")).toMatchObject({ to: 1, floorWindows: 1 });
  expect(window(elevated, "host")).toMatchObject({
    to: 2,
    reason: "probe-floor",
    floorProbe: true,
    floorWindows: 2,
    inference: { to: 4 },
  });
  solve();
  expect(window()).toMatchObject({
    to: 2,
    reason: "probe-accepted",
    floorProbe: true,
    floorWindows: 0,
  });
  const old = dual({ ...v5, recoverFloor: false });
  old.window(elevated, "host");
  expect(old.window(elevated, "host")?.to).toBe(1);
});

it("does not promote elapsed time, global latency or an unused floor probe to progress", () => {
  for (const used of [true, false]) {
    const { window } = dual(v5);
    window({}, "host");
    window({}, "host");
    const sig = { latencyMs: 2, waiting: 0 };
    window(sig, "none", used ? 2 : 1);
    expect(window(sig, "none", used ? 2 : 1)).toMatchObject({
      to: 1,
      reason: used ? "probe-unconfirmed" : "probe-unused",
      cooldown: 2,
    });
  }
});

it("requires current headroom, healthy gateway and valid bounded windows for speculative host recovery", () => {
  for (const sig of [
    { waiting: 1 },
    { stale: true },
    { ioPct: undefined },
    { ioPct: 22 },
    { ioFullPct: 12 },
    { ioAvg60Pct: 24 },
    { ...sharedWindow, queuedMs: 40_000 },
  ]) {
    const { window } = dual(v5);
    window({}, "host");
    expect(window(sig, "host")?.to).toBe(1);
  }
  for (const mode of ["cpu", "memory", "elapsed", "idle", "gap", "drain", "invalid", "oom"]) {
    const { window, res, c } = dual(v5);
    window({}, "host");
    if (mode === "cpu") res.cpu.busy = 18;
    if (mode === "memory") res.memory.availableGB = 13;
    if (mode === "gap") window({});
    if (mode === "idle") c.idle();
    if (mode === "invalid") c.observeTrial(false);
    if (mode === "oom") c.observeCleanup(true, false, true);
    expect(
      window({}, "host", mode === "drain" ? 2 : 1, 1, mode === "elapsed" ? 120_000 : 60_000)?.to,
    ).toBe(1);
  }
});

it("retracts a speculative floor slot on service pressure and preserves stronger host protection", () => {
  for (const sig of [{ waiting: 1 }, { stale: true }, { ioPct: 40 }]) {
    const { window } = dual(v5);
    window({}, "host");
    window({}, "host");
    expect(window(sig)).toMatchObject({
      to: 1,
      floorProbe: true,
      cooldown: 2,
      inference: { to: 4 },
    });
  }
});

it("keeps the peer gate on single-slot joint recovery", () => {
  for (const latencyMs of [undefined, 5]) {
    const f = dual({ ...v5, inferenceInitial: 1 });
    f.window({ ioPct: 17, latencyMs }, "both");
    const w = f.window({ ioPct: 17, latencyMs }, "both");
    const to = latencyMs ? 2 : 1;
    expect(w).toMatchObject({ to, inference: { to } });
    if (!latencyMs) expect(w?.floorProbe).toBeUndefined();
    else expect(f.window({ waiting: 1 })).toMatchObject({ to: 1, inference: { to: 1 } });
  }
});

it("holds productive H=2 once for moderate short-window I/O, then cuts if pressure continues", () => {
  const { window, solve } = dual({ ...v5, initial: 2 });
  const high = { ioPct: 23 };
  window(high, "host");
  solve();
  expect(window(high, "host")).toMatchObject({
    reason: "io-floor-watch",
    to: 2,
    ioState: "sustained",
  });
  solve();
  expect(window(high, "host")).toMatchObject({ reason: "io", to: 1, inference: { to: 4 } });
});

it("never postpones the final I/O cut without real demand, completions and safety margins", () => {
  for (const mode of ["idle", "unproductive", "avg60", "full", "hard", "cpu", "old"]) {
    const f = dual({ ...v5, initial: 2, recoverFloor: mode !== "old" });
    f.window({ ioPct: 22 }, "host");
    if (mode !== "unproductive") f.solve();
    if (mode === "cpu") f.res.cpu.busy = 18;
    const w = f.window(
      {
        ioPct: mode === "hard" ? 40 : 22,
        ioAvg60Pct: mode === "avg60" ? 20 : 10,
        ioFullPct: mode === "full" ? 12 : 1,
      },
      mode === "idle" ? "none" : "host",
    );
    expect(w).toMatchObject({ reason: "io", to: 1 });
  }
});
