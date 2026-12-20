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
  if (enabled !== "1" && enabled !== "2" && enabled !== "3")
    throw new Error("ORBIT_ADAPTIVE_CONCURRENCY must be 0, 1, 2 or 3");
  if (policy === "static-split") throw new Error("static-split requires fixed concurrency");
  const file = process.env.ORBIT_ADAPTIVE_INFERENCE_FILE;
  if (file !== undefined && !isAbsolute(file))
    throw new Error("ORBIT_ADAPTIVE_INFERENCE_FILE must be an absolute path");
  return new AdaptiveController({
    initial: positive("ORBIT_ADAPTIVE_INITIAL", 8),
    step: positive("ORBIT_ADAPTIVE_STEP", 4),
    windowSec: positive("ORBIT_ADAPTIVE_WINDOW_SEC", 60),
    inferenceFile: file,
    ...(enabled !== "1" && { version: enabled === "2" ? 2 : 3 }),
  });
}

function counters() {
  return { validTrials: 0, invalidTrials: 0, completedRuns: 0, ooms: 0 };
}

export function decide(w: AdaptiveWindow, ceiling: number, step: number, prev?: AdaptiveWindow) {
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
  private recovery?: Recovery;
  readonly config: {
    version?: 2 | 3;
    initial: number;
    step: number;
    windowSec: number;
    inferenceFile?: string;
  };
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
    if (config.version) this.recovery = new Recovery();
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
      ...(this.recovery && {
        version: this.config.version,
        cooldown: this.recovery.cooldown,
        probeFrom: this.recovery.probe?.from,
      }),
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
    if (this.since === undefined) return;
    if (this.recovery) {
      this.limit = this.recovery.probe?.from ?? this.limit;
      this.recovery = new Recovery();
    }
    if (this.counts.ooms) return;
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

  observeLoad(now: number, active: number, blocked: boolean, verify = 0) {
    this.recovery?.observe(now, this.limit, active, blocked, verify);
  }

  saturated() {
    this.backlogged = true;
  }

  due(now: number, current: AdaptiveConcurrency, bench: boolean) {
    if (this.since === undefined || this.limit !== current.limit || now < this.since) {
      const ooms = this.counts.ooms;
      this.reset(now);
      this.previous = undefined;
      if (this.recovery) {
        this.counts.ooms = ooms;
        this.limit = Math.min(current.limit, this.recovery.probe?.from ?? current.limit);
        this.recovery = new Recovery();
      } else this.limit = current.limit;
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
    if (this.recovery) this.recovery.advance(w, current, this.config.inferenceFile !== undefined);
    else Object.assign(w, decide(w, current.ceiling, this.config.step, this.previous));
    this.limit = w.to;
    this.last = this.previous = w;
    this.reset(now);
    return w;
  }
}

type Probe = {
  from: number;
  started?: number;
  unused: number;
  observed: number;
  progress: boolean;
  valid: boolean;
  softHold?: boolean;
  usedSlots?: number;
};

function median(rows: number[]) {
  if (!rows.length) return Infinity;
  rows.sort((a, b) => a - b);
  return (
    ((rows[Math.floor(rows.length / 2)] ?? 0) + (rows[Math.floor((rows.length - 1) / 2)] ?? 0)) / 2
  );
}

function comparableLatency(w: AdaptiveWindow) {
  return w.latencyGroup && (w.latencySamples ?? 0) >= 5 ? w.latencyMs : undefined;
}

// Compare disjoint, adjacent groups at one saturated setting. Stop at the first
// different workload mix or pressure boundary, even if the sample is small.
function rateRatio(rows: AdaptiveWindow[], w: AdaptiveWindow) {
  const share = (x: AdaptiveWindow) => (x.activeVerify ?? 0) / x.from;
  let samples = 0,
    elapsed = 0,
    windows = 0,
    latest = 0;
  for (const row of [w, ...rows]) {
    if (row.from !== w.from || row.metric !== w.metric || Math.abs(share(row) - share(w)) > 0.25)
      break;
    samples += row.metric === "trials" ? row.validTrials : row.completedRuns;
    elapsed += row.elapsedMs;
    windows++;
    if (samples >= 2) {
      if (latest) return latest / (samples / elapsed);
      latest = samples / elapsed;
      samples = elapsed = windows = 0;
    } else if (windows >= 3) break;
  }
}

// All recovery history is local to the controller and discarded when idle.
class Recovery {
  probe?: Probe;
  cooldown = 0;
  private low = 0;
  private lastValidAt?: number;
  private needsTrial = false;
  private lastActivity?: number;
  private recentEvidence = false;
  private settling = false;
  private soft: string[] = [];
  private softGroup?: string;
  private history: AdaptiveWindow[] = [];
  private rates: AdaptiveWindow[] = [];
  private blockedMs = 0;
  private drainingMs = 0;
  private usedMs = 0;
  private load?: { at: number; active: number; blocked: boolean; verify: number };

  observe(at: number, limit: number, active: number, blocked: boolean, verify: number) {
    const last = this.load;
    if (last) {
      const ms = Math.max(0, at - last.at);
      if (last.blocked) this.blockedMs += ms;
      if (last.active > limit) this.drainingMs += ms;
      if (this.probe && last.active > this.probe.from) this.usedMs += ms;
    }
    if (this.probe && active > this.probe.from) {
      this.probe.started ??= at;
      this.probe.usedSlots = Math.max(active, this.probe.usedSlots ?? 0);
    }
    this.load = { at, active, blocked: blocked && active === limit, verify };
  }

  advance(w: AdaptiveWindow, limits: AdaptiveConcurrency, gateway: boolean) {
    const now = Date.parse(w.at);
    this.observe(now, w.from, w.activeDockerRuns, !!this.load?.blocked, this.load?.verify ?? 0);
    w.activeVerify = this.load?.verify ?? 0;
    w.backlogged = !!this.load?.blocked;
    w.blockedMs = Math.min(w.elapsedMs, this.blockedMs);
    w.drainingMs = Math.min(w.elapsedMs, this.drainingMs);
    if (this.probe) {
      w.probeFrom = this.probe.from;
      if (this.probe.started !== undefined)
        w.probeStartedAt = new Date(this.probe.started).toISOString();
      w.probeUsedMs = this.usedMs;
    }
    w.reason = this.choose(w, limits, gateway, now);
    w.cooldown = this.cooldown;
    if (w.to !== w.from) {
      this.rates = [];
      if (this.load) this.load.blocked = false;
    }
    this.blockedMs = this.drainingMs = this.usedMs = 0;
  }

  private choose(w: AdaptiveWindow, limits: AdaptiveConcurrency, gateway: boolean, now: number) {
    const v3 = limits.version === 3;
    const recovering = v3 && w.from < limits.initial;
    const pressure: string[] = [];
    w.pressure = pressure;
    if (w.ooms) pressure.push("oom");
    if (w.memoryAvailablePct <= 10) pressure.push("memory");
    if (w.cpuPct >= 95) pressure.push("cpu");
    if ((w.ioPct ?? 0) >= 20) pressure.push("io");
    const hard = pressure[0];
    if (w.waiting || w.queuePeak) pressure.push("inference-queue");
    const queued = !!(w.waiting || w.queuePeak);
    const baseline = (read: (row: AdaptiveWindow) => number | undefined) =>
      median(this.history.map(read).filter((x): x is number => x !== undefined));
    const latency = comparableLatency(w);
    const slower: string[] = [];
    if (
      latency &&
      latency >
        baseline((row) =>
          row.latencyGroup === w.latencyGroup ? comparableLatency(row) : undefined,
        ) *
          1.5
    )
      slower.push("inference-latency");
    if (w.startupMs && w.startupMs > Math.max(1000, 1.5 * baseline((row) => row.startupMs)))
      slower.push("startup");
    pressure.push(...slower);
    if (w.stale || (gateway && w.waiting === undefined)) pressure.push("stale");
    if (w.invalidTrials) pressure.push("invalid");
    if (w.ioPct === undefined) pressure.push("missing-io");

    const busy = w.backlogged && (w.blockedMs ?? 0) >= w.elapsedMs / 2;
    const spare = w.cpuPct < 85 && w.memoryAvailablePct > 15 && (w.ioPct ?? Infinity) < 15;
    // A trial may finish while the host is still draining. Use its evidence
    // for at most the next regular window without crediting the rate twice.
    const recent =
      this.lastValidAt !== undefined && now - this.lastValidAt <= limits.windowSec * 1250;
    this.lastValidAt =
      v3 && w.validTrials && !w.ooms && !w.invalidTrials && w.elapsedMs <= limits.windowSec * 1250
        ? now
        : undefined;
    const catchUp =
      recovering &&
      !this.cooldown &&
      !this.probe &&
      !pressure.length &&
      busy &&
      spare &&
      w.activeDockerRuns === w.from &&
      (w.ratePerMinute > 0 || (recent && !this.needsTrial && w.metric === "trials")) &&
      (!gateway || w.waiting === 0);
    const draining = w.activeDockerRuns > w.from || (!!w.drainingMs && !catchUp);
    const cooling = this.cooldown > 0;
    if (cooling) this.cooldown--;
    const settling = this.settling && !catchUp;
    this.settling = draining;
    const consecutive = slower.find(
      (reason) =>
        this.soft.includes(reason) && (reason === "startup" || w.latencyGroup === this.softGroup),
    );
    this.softGroup = w.latencyGroup;
    this.soft = draining || settling || queued || hard || w.stale || w.invalidTrials ? [] : slower;
    const stable = !pressure.length && !draining && !settling;
    const full = stable && busy;
    const ratio = full ? rateRatio(this.rates, w) : undefined;
    this.rates = full ? [w, ...this.rates.slice(0, 4)] : [];
    if (stable) this.history = [w, ...this.history.slice(0, 2)];
    const enough =
      (w.queueCoverageMs ?? 0) - (w.queueAgeMs ?? 0) >= 0.75 * w.elapsedMs &&
      (w.windowMs ?? Infinity) <= 1.25 * w.elapsedMs &&
      w.queuePeak === 0;
    const service = enough && (w.requests ?? 0) > 0;
    // A fresh point is a weak activity hint only. It never establishes a queue-free interval.
    const observed = w.latencyAtMs ?? now - (w.queueAgeMs ?? 0);
    const point =
      v3 &&
      gateway &&
      !w.stale &&
      w.waiting === 0 &&
      !w.latencyStale &&
      !!w.latencyMs &&
      w.latencySamples !== 0 &&
      observed > (this.lastActivity ?? -Infinity);
    if (point) this.lastActivity = observed;
    const actualProgress = !!w.completedRuns || service;
    if (v3)
      w.evidence = w.validTrials
        ? "valid"
        : w.completedRuns
          ? "run"
          : service
            ? "requests"
            : point
              ? "point"
              : "none";
    const low =
      full &&
      !cooling &&
      !this.probe &&
      !w.ratePerMinute &&
      w.cpuPct < 85 &&
      w.memoryAvailablePct > 15 &&
      (w.ioPct ?? Infinity) < (recovering ? 15 : 10) &&
      (v3 || (gateway ? enough && (latency !== undefined || service) : w.metric === "runs"));
    this.low = low ? this.low + 1 : 0;
    const supported = actualProgress || point || this.recentEvidence;
    this.recentEvidence = low && (actualProgress || point);
    if (w.validTrials || (v3 && (w.ratePerMinute || (recovering && full && actualProgress))))
      this.needsTrial = false;

    const shrink = (reason: string) => {
      w.to = Math.max(1, Math.floor(w.from * 0.75));
      this.settling = w.to < w.from;
      this.soft = [];
      this.low = 0;
      return reason;
    };
    const p = this.probe;
    if (p) {
      const rollback = (reason: string) => {
        this.probe = undefined;
        this.cooldown = 2;
        this.settling = true;
        this.soft = [];
        w.to = p.from;
        return reason;
      };
      if (hard) {
        rollback(hard);
        shrink(hard);
        if (v3) w.to = Math.min(p.from, w.to);
        return hard;
      }
      if (
        v3 &&
        p.started !== undefined &&
        !p.softHold &&
        !consecutive &&
        pressure.length === 1 &&
        pressure[0] === "startup"
      ) {
        p.softHold = true;
        return "probe-startup-hold";
      }
      if (pressure.length) return rollback(`rollback-${pressure[0]}`);
      if (ratio !== undefined && ratio <= 0.8) return rollback("rollback-throughput");
      if (p.started === undefined)
        return ++p.unused >= 2 ? rollback("probe-unused") : "probe-pending";
      if (v3) {
        if (
          this.usedMs >= w.elapsedMs / 2 &&
          (w.ratePerMinute || (actualProgress && w.from <= limits.initial))
        ) {
          this.probe = undefined;
          w.to = Math.min(w.from, p.usedSlots ?? w.from);
          this.needsTrial = !w.ratePerMinute;
          return w.ratePerMinute ? "probe-accepted" : "probe-progress";
        }
        if (this.usedMs > 0 && point && observed > p.started) p.progress = true;
      }
      if (p.started > now - w.elapsedMs) return "probe-started";
      if (this.usedMs > 0) {
        p.valid ||= w.ratePerMinute > 0;
        p.progress ||= w.completedRuns > 0 || service;
      }
      if (++p.observed < 2) return "probe-observing";
      if (!p.valid) {
        if (!p.progress || this.needsTrial || w.from - p.from > 1)
          return rollback("probe-unconfirmed");
        this.needsTrial = true;
      }
      this.probe = undefined;
      if (v3) w.to = Math.min(w.from, p.usedSlots ?? w.from);
      return p.valid ? "probe-accepted" : "probe-progress";
    }
    if (hard) return shrink(hard);
    if (draining) return "draining";
    if (settling) return "settling";
    if (queued) return shrink("inference-queue");
    if (consecutive) return shrink(consecutive);
    if (pressure.length) return slower.length ? "soft-pressure" : (pressure[0] ?? "hold");
    if (!busy) return "unsaturated";
    if (ratio !== undefined && ratio <= 0.8) return shrink("throughput");
    if (cooling) return "cooldown";
    if (w.from >= limits.ceiling) return "ceiling";
    if (!recovering && ratio !== undefined && ratio < 1.05) return "plateau";
    const required = recovering && w.completedRuns ? 1 : 2;
    if (
      !catchUp &&
      !w.ratePerMinute &&
      (this.low < required || this.needsTrial || (v3 && !supported))
    )
      return "no-samples";
    const step = recovering
      ? Math.min(limits.step, limits.initial - w.from, catchUp && w.ratePerMinute ? 2 : 1)
      : w.ratePerMinute && (!gateway || latency !== undefined)
        ? Math.min(limits.step, Math.max(1, Math.floor(w.from / 4)))
        : 1;
    w.to = Math.min(limits.ceiling, w.from + step);
    w.probeFrom = w.from;
    this.probe = { from: w.from, unused: 0, observed: 0, valid: false, progress: false };
    this.low = 0;
    if (catchUp && !w.ratePerMinute) {
      w.evidence = "recent-valid";
      return "probe-recent";
    }
    if (v3 && !w.ratePerMinute) return w.completedRuns ? "probe-run" : "probe-activity";
    if (recovering) return "probe-recover";
    return w.ratePerMinute ? "probe-grow" : "probe-no-samples";
  }
}
