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

function toggle(name: string) {
  const x = process.env[name];
  if (x === undefined || x === "1") return true;
  if (x === "0") return false;
  throw new Error(`Invalid ${name} (expected 0 or 1)`);
}

export function adaptiveController(policy?: string) {
  const enabled = process.env.ORBIT_ADAPTIVE_CONCURRENCY;
  if (enabled === undefined || enabled === "0") return;
  if (enabled !== "1" && enabled !== "2" && enabled !== "3" && enabled !== "4" && enabled !== "5")
    throw new Error("ORBIT_ADAPTIVE_CONCURRENCY must be 0, 1, 2, 3, 4 or 5");
  if (policy === "static-split") throw new Error("static-split requires fixed concurrency");
  const file = process.env.ORBIT_ADAPTIVE_INFERENCE_FILE;
  if (file !== undefined && !isAbsolute(file))
    throw new Error("ORBIT_ADAPTIVE_INFERENCE_FILE must be an absolute path");
  const initial = positive("ORBIT_ADAPTIVE_INITIAL", 8);
  return new AdaptiveController({
    initial,
    step: positive("ORBIT_ADAPTIVE_STEP", 4),
    windowSec: positive("ORBIT_ADAPTIVE_WINDOW_SEC", 60),
    inferenceFile: file,
    ...(enabled !== "1" && { version: Number(enabled) as 2 | 3 | 4 | 5 }),
    ...(enabled === "5" && {
      attributeQueue: toggle("ORBIT_ADAPTIVE_QUEUE_ATTRIBUTION"),
      recoverFloor: toggle("ORBIT_ADAPTIVE_FLOOR_RECOVERY"),
    }),
    ...((enabled === "4" || enabled === "5") && {
      filterIo: toggle("ORBIT_ADAPTIVE_IO_FILTER"),
      splitInference: toggle("ORBIT_ADAPTIVE_SPLIT"),
      inferenceInitial: positive("ORBIT_ADAPTIVE_INFERENCE_INITIAL", initial),
      inferenceMax:
        process.env.ORBIT_ADAPTIVE_INFERENCE_MAX === undefined
          ? undefined
          : positive("ORBIT_ADAPTIVE_INFERENCE_MAX", 48),
    }),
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
  private inference?: Recovery;
  private inferenceLimit = 0;
  private inferenceCompletions = 0;
  private joint?: { host: number; inference: number; used: boolean };
  private jointWait?: number;
  private jointMs = 0;
  readonly config: {
    version?: 2 | 3 | 4 | 5;
    attributeQueue?: boolean;
    recoverFloor?: boolean;
    filterIo?: boolean;
    splitInference?: boolean;
    inferenceInitial?: number;
    inferenceMax?: number;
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
    if (config.version === 5 && config.splitInference === false)
      throw new Error("Adaptive v5 requires ORBIT_ADAPTIVE_SPLIT=1");
    if ((config.version === 4 || config.version === 5) && config.splitInference !== false) {
      this.inference = new Recovery();
      this.inferenceLimit = Math.min(
        config.inferenceInitial ?? config.initial,
        config.inferenceMax ?? Infinity,
      );
    }
  }

  // Inspection (including remote heartbeats and preflight) never advances a window.
  snapshot(ceiling = 48): AdaptiveConcurrency {
    const { initial, step, windowSec } = this.config;
    const maxQ = Math.min(ceiling, this.config.inferenceMax ?? ceiling);
    return {
      limit: Math.min(ceiling, this.limit),
      ceiling,
      initial: Math.min(initial, ceiling),
      step,
      windowSec,
      ...(this.last && { last: this.last }),
      ...((this.config.version === 4 || this.config.version === 5) && {
        filterIo: this.config.filterIo !== false,
      }),
      ...(this.config.version === 5 && {
        attributeQueue: this.config.attributeQueue !== false,
        recoverFloor: this.config.recoverFloor !== false,
      }),
      ...(this.inference && {
        inference: {
          limit: Math.min(maxQ, this.inferenceLimit),
          ceiling: maxQ,
          initial: Math.min(maxQ, this.config.inferenceInitial ?? initial),
          cooldown: this.inference.cooldown,
          probeFrom: this.inference.probe?.from,
        },
      }),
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
    this.inferenceCompletions = this.jointMs = 0;
    this.startupTotal = this.starts = 0;
    this.bench = this.backlogged = false;
  }

  private clearProbes() {
    if (this.recovery) {
      this.limit = this.recovery.probe?.from ?? this.limit;
      this.recovery = new Recovery();
    }
    if (this.inference) {
      this.inferenceLimit = this.inference.probe?.from ?? this.inferenceLimit;
      this.inference = new Recovery();
    }
    this.joint = undefined;
    this.jointWait = undefined;
    this.jointMs = 0;
  }

  idle() {
    // A final cleanup can both report an OOM and empty the queue.
    if (this.since === undefined) return;
    this.clearProbes();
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

  observeCleanup(bench: boolean, success: boolean, oom: boolean, inference = true) {
    if (inference && success) this.inferenceCompletions++;
    this.bench ||= bench;
    if (success) this.counts.completedRuns++;
    if (oom) this.counts.ooms++;
  }

  observeLoad(
    now: number,
    active: number,
    blocked: boolean,
    verify = 0,
    q?: { active: number; blocked: boolean; joint: boolean },
  ) {
    this.recovery?.observe(now, this.limit, active, blocked, verify);
    if (!this.inference) return;
    const used = q?.active ?? active;
    this.inference.observe(now, this.inferenceLimit, used, !!q?.blocked, 0);
    if (this.joint && active > this.joint.host && used > this.joint.inference)
      this.joint.used = true;
    this.observeJoint(
      now,
      !!q?.joint && !blocked && !q.blocked && active === this.limit && used === this.inferenceLimit,
    );
  }

  private observeJoint(now: number, waiting: boolean) {
    if (this.jointWait !== undefined) this.jointMs += Math.max(0, now - this.jointWait);
    this.jointWait = waiting ? now : undefined;
  }

  saturated() {
    this.backlogged = true;
  }

  due(now: number, current: AdaptiveConcurrency, bench: boolean) {
    if (
      this.since === undefined ||
      this.limit !== current.limit ||
      now < this.since ||
      (current.inference && current.inference.limit !== this.inferenceLimit)
    ) {
      const ooms = this.counts.ooms;
      this.reset(now);
      this.previous = undefined;
      if (this.recovery) {
        this.counts.ooms = ooms;
        this.clearProbes();
        this.limit = Math.min(current.limit, this.limit);
        if (current.inference)
          this.inferenceLimit = Math.min(current.inference.limit, this.inferenceLimit);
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
    if (this.recovery && this.inference && current.inference) {
      this.advanceBoth(
        w,
        current,
        current.inference,
        res.admission?.activeInferenceRuns ?? w.activeDockerRuns,
        now,
      );
    } else if (this.recovery)
      this.recovery.advance(w, current, this.config.inferenceFile !== undefined);
    else Object.assign(w, decide(w, current.ceiling, this.config.step, this.previous));
    this.limit = w.to;
    this.last = this.previous = w;
    this.reset(now);
    return w;
  }

  private advanceBoth(
    w: AdaptiveWindow,
    current: AdaptiveConcurrency,
    q: NonNullable<AdaptiveConcurrency["inference"]>,
    active: number,
    now: number,
  ) {
    const host = this.recovery;
    const inference = this.inference;
    if (!host || !inference) return;
    const gateway = this.config.inferenceFile !== undefined;
    const iw: AdaptiveWindow = {
      ...w,
      from: q.limit,
      to: q.limit,
      activeDockerRuns: active,
      metric: "runs",
      validTrials: 0,
      invalidTrials: 0,
      completedRuns: this.inferenceCompletions,
      ratePerMinute: (60_000 * this.inferenceCompletions) / w.elapsedMs,
    };
    this.observeJoint(
      now,
      this.jointWait !== undefined && active === q.limit && w.activeDockerRuns === w.from,
    );
    w.jointBlockedMs = Math.min(this.jointMs, w.elapsedMs);
    const together =
      this.jointWait !== undefined &&
      this.jointMs >= w.elapsedMs / 2 &&
      !host.probe &&
      !inference.probe &&
      w.from < current.ceiling &&
      q.limit < q.ceiling;
    const pending = this.joint;
    const hp = host.probe;
    const ip = inference.probe;
    const signal =
      current.attributeQueue && gateway
        ? inference.queueSignal(w, now, current.windowSec)
        : undefined;
    host.advance(w, current, gateway && (together || !!pending), "host", together, signal);
    inference.advance(iw, { ...current, ...q }, gateway, "inference", together, signal);
    if (pending && hp && ip) {
      w.jointProbe = true;
      const accepted =
        (!host.probe || host.probe.confirmed) && (!inference.probe || inference.probe.confirmed);
      if (w.to < w.from || iw.to < iw.from || (accepted && !pending.used)) {
        host.retract(w, pending.host);
        inference.retract(iw, pending.inference);
        this.joint = undefined;
      } else if (accepted) {
        host.probe = inference.probe = this.joint = undefined;
      } else {
        // Keep a confirmed peer provisional until the other axis also confirms.
        if (!host.probe) host.probe = { ...hp, confirmed: true };
        if (!inference.probe) inference.probe = { ...ip, confirmed: true };
      }
    } else if (together) {
      if (w.to > w.from && iw.to > iw.from) {
        this.joint = { host: w.from, inference: iw.from, used: false };
        w.jointProbe = true;
      } else {
        if (w.to > w.from) host.defer(w);
        if (iw.to > iw.from) inference.defer(iw);
      }
    } else if (
      iw.to > iw.from &&
      (w.to < w.from || w.to <= w.activeDockerRuns || w.pressure?.length)
    ) {
      inference.defer(iw);
    }
    if (w.to !== w.from || iw.to !== iw.from) this.jointWait = undefined;
    this.inferenceLimit = iw.to;
    w.inference = {
      from: iw.from,
      to: iw.to,
      reason: iw.reason,
      active,
      completedRuns: iw.completedRuns,
      blockedMs: iw.blockedMs ?? 0,
      drainingMs: iw.drainingMs ?? 0,
      probeFrom: iw.probeFrom,
      probeUsedMs: iw.probeUsedMs,
      cooldown: iw.cooldown,
      pressure: iw.pressure,
      ...signal,
    };
  }
}

type Budget = "shared" | "host" | "inference";
type QueueSignal = Required<
  Pick<NonNullable<AdaptiveWindow["inference"]>, "queueState" | "queueScope">
>;

function covered(w: AdaptiveWindow) {
  return (
    (w.queueCoverageMs ?? 0) - (w.queueAgeMs ?? 0) >= 0.75 * w.elapsedMs &&
    (w.windowMs ?? Infinity) <= 1.25 * w.elapsedMs
  );
}

// Scope describes observed waiting requests, not the cause of a shared backlog.
function queueScope(w: AdaptiveWindow): QueueSignal["queueScope"] {
  if (w.waiting) {
    if (w.localWaiting === undefined) return "unknown";
    if (!w.localWaiting) return w.localQueuedMs ? "mixed" : "external";
    return w.localWaiting < w.waiting ? "mixed" : "local";
  }
  if (!w.queuePeak) return "none";
  if (w.localQueuedMs === undefined || !w.queuedMs) return "unknown";
  if (!w.localQueuedMs) return "external";
  return w.localQueuedMs < w.queuedMs ? "mixed" : "local";
}

type Probe = {
  floor?: boolean;
  confirmed?: boolean;
  ioHold?: boolean;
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
  private highIo = false;
  private queued = false;
  private floorWindows = 0;
  private lastQueue?: { at: number; waiting: boolean; scope: QueueSignal["queueScope"] };

  private floorWatch = false;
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

  queueSignal(w: AdaptiveWindow, now: number, windowSec: number): QueueSignal {
    const at = w.queueAtMs ?? now - (w.queueAgeMs ?? 0);
    const prev = this.lastQueue;
    if (
      w.stale ||
      w.waiting === undefined ||
      at > now ||
      now - at > 30_000 ||
      (prev && at <= prev.at)
    ) {
      if (prev) prev.waiting = false;
      return { queueScope: "unknown", queueState: "stale" };
    }
    const scope = queueScope(w);
    const waiting = w.waiting > 0;
    this.lastQueue = { at, waiting, scope };
    const continued =
      prev?.waiting &&
      waiting &&
      (prev.scope !== "external" || scope === "external") &&
      at - prev.at <= windowSec * 1250 &&
      w.elapsedMs <= windowSec * 1250;
    const localBacklog = !!w.queuePeak && covered(w) && (w.localQueuedMs ?? 0) >= w.elapsedMs / 2;
    const queueState =
      continued || localBacklog
        ? "sustained"
        : waiting
          ? "waiting"
          : w.queuePeak
            ? "peak"
            : "clear";
    return { queueScope: scope, queueState };
  }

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

  defer(w: AdaptiveWindow) {
    this.probe = undefined;
    w.to = w.from;
    w.reason = "peer-limited";
    if (w.floorProbe) w.floorProbe = undefined;
    w.probeFrom = undefined;
  }

  retract(w: AdaptiveWindow, from: number) {
    if (w.to <= from) return;
    this.probe = undefined;
    this.settling = true;
    this.cooldown = w.cooldown = 2;
    w.to = from;
    w.reason = "rollback-joint";
  }

  private classifyIo(w: AdaptiveWindow, windowSec: number): AdaptiveWindow["ioState"] {
    const high = (w.ioPct ?? 0) >= 20;
    const consecutive = this.highIo && w.elapsedMs <= windowSec * 1250;
    this.highIo = high;
    if ((w.ioPct ?? 0) >= 40 || (w.ioFullPct ?? 0) >= 20) return "critical";
    if (w.ioPct === undefined) return "missing";
    if (high) return consecutive || (w.ioAvg60Pct ?? 0) >= 20 ? "sustained" : "isolated";
    return w.ioPct >= 15 ? "elevated" : "clear";
  }

  advance(
    w: AdaptiveWindow,
    limits: AdaptiveConcurrency,
    gateway: boolean,
    axis: Budget = "shared",
    together = false,
    signal?: QueueSignal,
  ) {
    const now = Date.parse(w.at);
    this.observe(now, w.from, w.activeDockerRuns, !!this.load?.blocked, this.load?.verify ?? 0);
    w.activeVerify = this.load?.verify ?? 0;
    w.backlogged = !!this.load?.blocked;
    w.blockedMs = Math.min(w.elapsedMs, this.blockedMs);
    w.drainingMs = Math.min(w.elapsedMs, this.drainingMs);
    if (this.probe) {
      w.probeFrom = this.probe.from;
      if (this.probe.floor) w.floorProbe = true;
      if (this.probe.started !== undefined)
        w.probeStartedAt = new Date(this.probe.started).toISOString();
      w.probeUsedMs = this.usedMs;
    }
    w.reason = this.choose(w, limits, gateway, now, axis, together, signal);
    if (axis === "inference" && signal?.queueState === "peak") w.pressure?.push("inference-queue");
    w.cooldown = this.cooldown;
    if (w.to !== w.from) {
      this.rates = [];
      if (this.load) this.load.blocked = false;
    }
    this.blockedMs = this.drainingMs = this.usedMs = 0;
  }

  private choose(
    w: AdaptiveWindow,
    limits: AdaptiveConcurrency,
    gateway: boolean,
    now: number,
    axis: Budget,
    together: boolean,
    signal?: QueueSignal,
  ) {
    const local = axis !== "inference";
    const remote = axis !== "host";
    const v3 = (limits.version ?? 0) >= 3;
    const recovering = v3 && w.from < limits.initial;
    const pressure: string[] = [];
    w.pressure = pressure;
    if (local) {
      if (w.ooms) pressure.push("oom");
      if (w.memoryAvailablePct <= 10) pressure.push("memory");
      if (w.cpuPct >= 95) pressure.push("cpu");
      if (limits.filterIo) w.ioState = this.classifyIo(w, limits.windowSec);
      if (w.ioState === "critical" || (!limits.filterIo && (w.ioPct ?? 0) >= 20))
        pressure.push("io");
    }
    const hard = pressure[0];
    const sustained = w.ioState === "sustained";
    const watched = this.floorWatch;
    this.floorWatch = false;
    const isolated = w.ioState === "isolated";
    if (sustained || isolated) pressure.push("io");
    const peak = remote && signal?.queueState === "peak";
    const queued = remote && !peak && !!(w.waiting || w.queuePeak);
    const continuedQueue = this.queued && w.elapsedMs <= limits.windowSec * 1250;
    this.queued = queued;
    if (queued) pressure.push("inference-queue");
    const baseline = (read: (row: AdaptiveWindow) => number | undefined) =>
      median(this.history.map(read).filter((x): x is number => x !== undefined));
    const latency = comparableLatency(w);
    const slower: string[] = [];
    if (
      remote &&
      latency &&
      latency >
        baseline((row) =>
          row.latencyGroup === w.latencyGroup ? comparableLatency(row) : undefined,
        ) *
          1.5
    )
      slower.push("inference-latency");
    if (
      local &&
      w.startupMs &&
      w.startupMs > Math.max(1000, 1.5 * baseline((row) => row.startupMs))
    )
      slower.push("startup");
    pressure.push(...slower);
    if (
      remote &&
      (w.stale || signal?.queueState === "stale" || (gateway && w.waiting === undefined))
    )
      pressure.push("stale");
    if (w.invalidTrials) pressure.push("invalid");
    if (local && w.ioPct === undefined) pressure.push("missing-io");

    const busy = together || (w.backlogged && (w.blockedMs ?? 0) >= w.elapsedMs / 2);
    const spare =
      !local || (w.cpuPct < 85 && w.memoryAvailablePct > 15 && (w.ioPct ?? Infinity) < 15);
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
    // Load carried over from a higher limit cannot establish a new two-sample run.
    if (draining || settling) this.highIo = false;
    const consecutive = slower.find(
      (reason) =>
        this.soft.includes(reason) && (reason === "startup" || w.latencyGroup === this.softGroup),
    );
    this.softGroup = w.latencyGroup;
    this.soft =
      draining || settling || queued || hard || (remote && w.stale) || w.invalidTrials
        ? []
        : slower;
    if (local && limits.recoverFloor) {
      const atFloor =
        w.from === 1 &&
        w.activeDockerRuns === 1 &&
        busy &&
        !w.drainingMs &&
        !hard &&
        !w.invalidTrials &&
        w.ioPct !== undefined &&
        !settling &&
        w.elapsedMs <= limits.windowSec * 1250;
      this.floorWindows = atFloor ? this.floorWindows + 1 : 0;
      w.floorWindows = this.floorWindows;
    }
    const headroom =
      local &&
      limits.recoverFloor &&
      w.cpuPct < 85 &&
      w.memoryAvailablePct > 15 &&
      (w.ioAvg60Pct ?? 0) < 20 &&
      (w.ioFullPct ?? 0) < 10;
    const stable = !pressure.length && !draining && !settling;
    const full = stable && busy;
    const ratio = full ? rateRatio(this.rates, w) : undefined;
    this.rates = full ? [w, ...this.rates.slice(0, 4)] : [];
    if (stable) this.history = [w, ...this.history.slice(0, 2)];
    const enough = covered(w) && w.queuePeak === 0;
    const requests = signal ? w.localRequests : w.requests;
    const service = (remote || gateway) && enough && (requests ?? 0) > 0;
    // A fresh point is a weak activity hint only. It never establishes a queue-free interval.
    const observed = w.latencyAtMs ?? now - (w.queueAgeMs ?? 0);
    const point =
      v3 &&
      gateway &&
      !w.stale &&
      w.waiting === 0 &&
      signal?.queueState !== "stale" &&
      (!signal || w.localRequests !== 0) &&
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
      (!local ||
        (w.cpuPct < 85 &&
          w.memoryAvailablePct > 15 &&
          (w.ioPct ?? Infinity) < (recovering ? 15 : 10))) &&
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
    const peakCleared = covered(w) && (w.queuedMs ?? 0) < w.elapsedMs / 2;
    const floorSafe =
      !w.stale &&
      w.waiting === 0 &&
      signal?.queueState !== "stale" &&
      signal?.queueState !== "sustained" &&
      (!w.queuePeak || (signal?.queueState === "peak" && peakCleared));
    if (p?.floor && !floorSafe) pressure.push("floor-gateway");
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
      // Retiring a probe is already a cut. Reassess moderate I/O at the confirmed limit.
      if (sustained) return rollback("rollback-io");
      if (isolated && !p.ioHold && pressure.length === 1) {
        p.ioHold = true;
        return "probe-io-hold";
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
      if (p.confirmed) return "joint-wait";
      if (p.started === undefined)
        return ++p.unused >= 2 ? rollback("probe-unused") : "probe-pending";
      if (v3) {
        if (
          this.usedMs >= w.elapsedMs / 2 &&
          (w.ratePerMinute ||
            ((p.floor ? w.completedRuns : actualProgress) && w.from <= limits.initial))
        ) {
          this.probe = undefined;
          w.to = Math.min(w.from, p.usedSlots ?? w.from);
          this.needsTrial = !w.ratePerMinute;
          return w.ratePerMinute ? "probe-accepted" : "probe-progress";
        }
        if (!p.floor && this.usedMs > 0 && point && observed > p.started) p.progress = true;
      }
      if (p.started > now - w.elapsedMs) return "probe-started";
      if (p.floor) return ++p.observed >= 2 ? rollback("probe-unconfirmed") : "probe-observing";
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
    // The last cut from two to one halves capacity. Wait once for a third
    // short PSI reading only if both slots are needed and work is completing.
    if (
      sustained &&
      headroom &&
      !watched &&
      w.from === 2 &&
      w.activeDockerRuns === 2 &&
      busy &&
      w.elapsedMs <= limits.windowSec * 1250 &&
      pressure.length === 1 &&
      (w.completedRuns > 0 || w.validTrials > 0)
    ) {
      this.floorWatch = true;
      return "io-floor-watch";
    }
    if (sustained) return shrink("io");
    // A live wait blocks growth even when the waiting requests belong to others.
    if (queued && signal) {
      if (signal.queueState === "stale") return "stale";
      if (signal.queueScope === "external") return "external-queue";
      if (signal.queueState !== "sustained") return "queue-watch";
      // Repeated live waits protect a shared pool even when attribution is incomplete.
      if (signal.queueScope === "unknown" && !w.activeDockerRuns) return "shared-queue";
      return shrink("inference-queue");
    }
    if (queued) return local || continuedQueue ? shrink("inference-queue") : "queue-watch";
    if (consecutive) return shrink(consecutive);
    if (isolated) return "io-watch";
    if (!local && !gateway) return "unobserved";
    if (pressure.length) return slower.length ? "soft-pressure" : (pressure[0] ?? "hold");
    if (!busy) return "unsaturated";
    if (peak && (!peakCleared || !w.completedRuns)) return "peak-watch";
    if (ratio !== undefined && ratio <= 0.8) return shrink("throughput");
    if (cooling) return "cooldown";
    if (w.from >= limits.ceiling) return "ceiling";
    if (!recovering && ratio !== undefined && ratio < 1.05) return "plateau";
    const required = recovering && w.completedRuns ? 1 : 2;
    const noSamples =
      !catchUp &&
      !w.ratePerMinute &&
      (this.low < required || this.needsTrial || (v3 && !supported));
    // Time blocked can justify a bounded trial at H=1, never its confirmation.
    const floor =
      noSamples &&
      headroom &&
      this.floorWindows >= 2 &&
      floorSafe &&
      !w.drainingMs &&
      (w.ioPct ?? Infinity) < 20;
    if (noSamples && !floor) return "no-samples";
    const step = recovering
      ? Math.min(limits.step, limits.initial - w.from, catchUp && w.ratePerMinute ? 2 : 1)
      : w.ratePerMinute && (!gateway || latency !== undefined)
        ? Math.min(limits.step, Math.max(1, Math.floor(w.from / 4)))
        : 1;
    w.to = Math.min(
      limits.ceiling,
      w.from + (floor || together || (peak && !recovering) ? 1 : step),
    );
    w.probeFrom = w.from;
    this.probe = { from: w.from, unused: 0, observed: 0, valid: false, progress: false };
    this.low = 0;
    if (floor) {
      this.probe.floor = w.floorProbe = true;
      return "probe-floor";
    }
    if (catchUp && !w.ratePerMinute) {
      w.evidence = "recent-valid";
      return "probe-recent";
    }
    if (v3 && !w.ratePerMinute) return w.completedRuns ? "probe-run" : "probe-activity";
    if (recovering) return "probe-recover";
    return w.ratePerMinute ? "probe-grow" : "probe-no-samples";
  }
}
