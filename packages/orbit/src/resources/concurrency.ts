import { isAbsolute } from "node:path";
import type { AdaptiveConcurrency, AdaptiveWindow, NodeResources } from "../contracts/index.ts";
import type { readPressure } from "./pressure.ts";

type Signals = Awaited<ReturnType<typeof readPressure>>;

function positive(name: string, fallback: number) {
  const value = process.env[name];
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!/^\d+$/.test(value) || n < 1 || !Number.isSafeInteger(n * 1000))
    throw new Error(`Invalid ${name} (expected a positive integer)`);
  return n;
}

export function adaptiveController(policy?: string) {
  const enabled = process.env.ORBIT_ADAPTIVE_CONCURRENCY;
  if (enabled === undefined || enabled === "0") return;
  if (enabled !== "1") throw new Error("ORBIT_ADAPTIVE_CONCURRENCY must be 0 or 1");
  if (policy === "static-split") throw new Error("static-split requires fixed concurrency");
  const file = process.env.ORBIT_ADAPTIVE_INFERENCE_FILE;
  if (file !== undefined && !isAbsolute(file))
    throw new Error("ORBIT_ADAPTIVE_INFERENCE_FILE must be an absolute path");
  return new AdaptiveController({
    initial: positive("ORBIT_ADAPTIVE_INITIAL", 8),
    step: positive("ORBIT_ADAPTIVE_STEP", 4),
    windowSec: positive("ORBIT_ADAPTIVE_WINDOW_SEC", 60),
    inferenceFile: file,
  });
}

function counters() {
  return { validTrials: 0, invalidTrials: 0, completedRuns: 0, ooms: 0 };
}

function decide(w: AdaptiveWindow, ceiling: number, step: number, prev?: AdaptiveWindow) {
  const decrease = (reason: string) => ({ reason, to: Math.max(1, Math.floor(w.from * 0.75)) });
  const hold = (reason: string) => ({ reason, to: w.from });
  if (w.ooms) return decrease("oom");
  if (w.memoryAvailablePct <= 10) return decrease("memory");
  if (w.cpuPct >= 95) return decrease("cpu");
  if ((w.ioPct ?? 0) >= 20) return decrease("io");
  if (w.waiting) return decrease("inference-queue");
  if (prev?.latencyMs && (w.latencyMs ?? 0) > prev.latencyMs * 1.5)
    return decrease("inference-latency");
  if (prev?.startupMs && (w.startupMs ?? 0) > Math.max(1000, prev.startupMs * 1.5))
    return decrease("startup");
  if (w.activeDockerRuns > w.from) return hold("draining");
  if (!w.backlogged) return hold("unsaturated");
  if (w.stale) return hold("stale");
  if (w.invalidTrials) return hold("invalid");
  if (!w.ratePerMinute) return hold("no-samples");
  if (
    prev?.backlogged &&
    prev.activeDockerRuns <= prev.from &&
    prev.metric === w.metric &&
    prev.ratePerMinute &&
    !prev.invalidTrials &&
    prev.to >= prev.from &&
    !prev.stale
  ) {
    const count = (x: AdaptiveWindow) => (x.metric === "trials" ? x.validTrials : x.completedRuns);
    if (w.ratePerMinute <= prev.ratePerMinute * 0.8 && count(w) >= 2 && count(prev) >= 2)
      return decrease("throughput");
    if (w.ratePerMinute < prev.ratePerMinute * 1.05) return hold("plateau");
  }
  if (w.from === ceiling) return hold("ceiling");
  return { reason: "grow", to: Math.min(ceiling, w.from + step) };
}

export class AdaptiveController {
  readonly config: { initial: number; step: number; windowSec: number; inferenceFile?: string };
  private limit: number;
  private since?: number;
  private previous?: AdaptiveWindow;
  private last?: AdaptiveWindow;
  private backlogged = false;
  private bench = false;
  private counts = counters();
  private startupTotal = 0;
  private starts = 0;

  constructor(config: AdaptiveController["config"]) {
    this.config = config;
    this.limit = config.initial;
  }

  // Inspection (including remote heartbeats and preflight) never advances a window.
  snapshot(ceiling = 48): AdaptiveConcurrency {
    const { initial, step, windowSec } = this.config;
    return {
      limit: Math.min(ceiling, this.limit),
      ceiling,
      initial: Math.min(initial, ceiling),
      step,
      windowSec,
      ...(this.last && { last: this.last }),
    };
  }

  private reset(now?: number) {
    this.since = now;
    this.counts = counters();
    this.startupTotal = this.starts = 0;
    this.bench = this.backlogged = false;
  }

  idle() {
    // A final cleanup can both report an OOM and empty the queue.
    if (this.since === undefined || this.counts.ooms) return;
    this.reset();
    this.previous = undefined;
  }

  observeTrial(valid: boolean) {
    this.bench = true;
    if (valid) this.counts.validTrials++;
    else this.counts.invalidTrials++;
  }

  observeStart(ms: number) {
    if (!Number.isFinite(ms) || ms < 0) return;
    this.startupTotal += ms;
    this.starts++;
  }

  observeCleanup(bench: boolean, success: boolean, oom: boolean) {
    this.bench ||= bench;
    if (success) this.counts.completedRuns++;
    if (oom) this.counts.ooms++;
  }

  saturated() {
    this.backlogged = true;
  }

  due(now: number, current: AdaptiveConcurrency, bench: boolean) {
    if (this.since === undefined || this.limit !== current.limit || now < this.since) {
      this.reset(now);
      this.previous = undefined;
      this.limit = current.limit;
    }
    this.bench ||= bench;
    return now - (this.since ?? now) >= this.config.windowSec * 1000;
  }

  advance(now: number, res: NodeResources, signals: Signals) {
    const current = res.admission?.adaptive;
    if (!current || this.since === undefined || !this.due(now, current, false)) return;
    const elapsedMs = now - this.since;
    const from = current.limit;
    const { cpu, memory } = res;
    const w: AdaptiveWindow = {
      at: new Date(now).toISOString(),
      elapsedMs,
      from,
      to: from,
      reason: "hold",
      backlogged: this.backlogged,
      activeDockerRuns: res.admission?.activeDockerRuns ?? 0,
      ...this.counts,
      metric: this.bench ? "trials" : "runs",
      ratePerMinute:
        (60_000 * (this.bench ? this.counts.validTrials : this.counts.completedRuns)) / elapsedMs,
      cpuPct: Math.max(0, (100 * cpu.busy) / Math.max(1, cpu.count)),
      memoryAvailablePct: Math.max(0, (100 * memory.availableGB) / Math.max(1, memory.totalGB)),
      ...(this.starts && { startupMs: this.startupTotal / this.starts }),
      ...signals,
    };
    Object.assign(w, decide(w, current.ceiling, this.config.step, this.previous));
    this.limit = w.to;
    this.last = this.previous = w;
    this.reset(now);
    return w;
  }
}
