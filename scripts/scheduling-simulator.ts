import assert from "node:assert/strict";
import { type Contention, type Phase, rate, type serviceWork } from "./scheduling-contention.ts";
import {
  type Candidate,
  dispatch,
  type Forecast,
  type Policy,
  startupTarget,
} from "./scheduling-policy.ts";
import type { Span, Work, workload } from "./scheduling-timeline.ts";

export type Limits = {
  jobs: number;
  leases: number;
  starting: number;
  cpus?: number;
  memGB?: number;
  gpus?: number;
  maxWaitMs: number;
  horizonMs: number;
};
type Job = ReturnType<typeof workload> & { estimateMs: number; deliveryMs: number };
type Batch = { jobs: Job[]; next?: { delayMs: number; forecast?: Forecast } };
export type Chain = { id: string; arrivalMs: number; batches: Batch[] };
type Pending = { feedsBarrier: boolean; run: Work; at: number; finish: () => void };
type Lease = Pending & { span: Span; stage: Phase | "cleanup"; left: number; execution: number };
type RecordEntry = Omit<Candidate, "forecast" | "position"> & {
  submittedAt: number;
  deliveredAt: number;
  reason: string;
};

export const orders = ["observed", "fifo", "verify-first"] as const;
type Order = (typeof orders)[number];
function compare(order: Order, a: Pending, b: Pending) {
  const priority =
    order === "observed"
      ? a.run.leased - b.run.leased
      : order === "verify-first"
        ? Number(b.run.verify) - Number(a.run.verify)
        : 0;
  return priority || a.at - b.at || a.run.id.localeCompare(b.run.id);
}
const resources = ["cpus", "memGB", "gpus"] as const;
function fits(limits: Limits, active: Lease[], run: Work) {
  return resources.every((k) => {
    const cap = limits[k];
    return (
      cap === undefined ||
      run.request[k] + active.reduce((sum, a) => sum + a.run.request[k], 0) <= cap + 1e-9
    );
  });
}

export function simulate(
  chains: Chain[],
  limits: Limits,
  model: Contention,
  demand: ReturnType<typeof serviceWork>,
  policy: Policy,
  order: Order = "fifo",
) {
  const events: { at: number; fire: () => void }[] = [];
  let now = 0;
  function schedule(at: number, fire: () => void) {
    let lo = 0,
      hi = events.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const pivot = events[mid];
      assert(pivot);
      if (pivot.at > at) lo = mid + 1;
      else hi = mid;
    }
    events.splice(lo, 0, { at, fire });
  }
  const ready = new Map<string, { hint: Candidate; start: (reason: string) => void }>();
  const flying = new Map<string, { chain: string; estimatedEnd: number }>();
  const lastDispatch = new Map<string, number>();
  const upcoming = new Map<string, { chain: string; expectedAt: number; slots: number }>();
  const pending: Pending[] = [];
  const active: Lease[] = [];
  const spans: Span[] = [];
  const jobs: RecordEntry[] = [];
  let reservedMs = 0,
    throttledMs = 0,
    idleMs = 0;
  const stageRunMs = { startup: 0, solve: 0, verify: 0, cleanup: 0 };
  const barriers: {
    chain: string;
    batch: number;
    deliveredAt: number;
    readyAt: number;
    expectedAt: number | null;
  }[] = [];

  function open(chain: Chain, index: number) {
    const batch = chain.batches[index];
    assert(batch);
    const id = chain.id;
    const next = batch.next;
    upcoming.delete(id);
    let outstanding = batch.jobs.length;
    for (const [position, job] of batch.jobs.entries()) {
      const hint: Candidate = {
        position,
        id: job.id,
        chain: id,
        batch: index,
        readyAt: now,
        estimateMs: job.estimateMs,
        forecast: next?.forecast,
      };
      function start(reason: string) {
        ready.delete(job.id);
        lastDispatch.set(id, jobs.length);
        flying.set(job.id, { chain: id, estimatedEnd: now + job.estimateMs });
        const entry = {
          id: job.id,
          chain: id,
          batch: index,
          readyAt: hint.readyAt,
          estimateMs: job.estimateMs,
          submittedAt: now,
          deliveredAt: 0,
          reason,
        };
        jobs.push(entry);
        let runs = job.work.length;
        function finish() {
          if (--runs > 0) return;
          schedule(now + job.deliveryMs, () => {
            entry.deliveredAt = now;
            flying.delete(job.id);
            if (--outstanding > 0 || !next) return;
            const forecast = next.forecast;
            barriers.push({
              chain: id,
              batch: index,
              deliveredAt: now,
              readyAt: now + next.delayMs,
              expectedAt: forecast ? now + forecast.delayMs : null,
            });
            if (forecast)
              upcoming.set(id, {
                chain: id,
                expectedAt: now + forecast.delayMs,
                slots: forecast.slots,
              });
            schedule(now + next.delayMs, () => open(chain, index + 1));
          });
        }
        const roots = job.work.filter((r) => !r.verify);
        const first = roots.reduce((min, r) => Math.min(min, r.submitted), Infinity);
        for (const run of roots) {
          schedule(now + (run.submitted - first), () =>
            pending.push({ feedsBarrier: !!hint.forecast, run, at: now, finish }),
          );
        }
      }
      ready.set(job.id, { hint, start });
    }
  }

  function completeStages() {
    for (let i = active.length - 1; i >= 0; i--) {
      const a = active[i];
      assert(a);
      if (a.left > 0) continue;
      const { run, span, finish } = a;
      if (a.stage === "startup") {
        span.started = now;
        a.stage = run.verify ? "verify" : "solve";
        a.left = a.execution;
      } else if (a.stage === "cleanup") {
        span.released = now;
        active.splice(i, 1);
        finish();
      } else {
        for (const child of run.children) {
          schedule(now + (child.submitted - run.ended), () =>
            pending.push({ feedsBarrier: a.feedsBarrier, run: child, at: now, finish }),
          );
        }
        a.stage = "cleanup";
        a.left = run.released - run.ended;
      }
    }
  }

  function fillJobs() {
    while (ready.size && flying.size < limits.jobs) {
      const decision = dispatch(policy, {
        now,
        window: limits.jobs,
        ready: Array.from(ready.values(), (r) => r.hint),
        active: [...flying.values()],
        lastDispatch,
        upcoming: [...upcoming.values()],
        maxWaitMs: limits.maxWaitMs,
        horizonMs: limits.horizonMs,
      });
      if (decision.job === null) return decision.wakeAt;
      const job = ready.get(decision.job);
      assert(job);
      job.start(decision.reason);
    }
    return undefined;
  }

  function admit() {
    let starting = active.filter((a) => a.stage === "startup").length;
    const backlog = starting + Math.min(pending.length, limits.leases - active.length);
    const feedsBarrier =
      pending.some((p) => p.feedsBarrier && fits(limits, active, p.run)) ||
      active.some((a) => a.stage === "startup" && a.feedsBarrier);
    const target = startupTarget(policy, limits.starting, backlog, model.startup, feedsBarrier);
    pending.sort((a, b) => compare(order, a, b));
    while (pending.length && active.length < limits.leases && starting < target) {
      const i = pending.findIndex((p) => fits(limits, active, p.run));
      if (i < 0) break;
      const [p] = pending.splice(i, 1);
      assert(p);
      const service = demand.get(p.run.id);
      assert(service);
      const span = { submitted: p.at, leased: now, started: now, released: now };
      spans.push(span);
      active.push({
        ...p,
        span,
        stage: "startup",
        left: service.startup,
        execution: service.execution,
      });
      starting++;
    }
    return (
      starting < limits.starting &&
      starting >= target &&
      active.length < limits.leases &&
      pending.some((p) => fits(limits, active, p.run))
    );
  }

  for (const c of chains) schedule(c.arrivalMs, () => open(c, 0));
  while (events.length || active.length || ready.size || pending.length || flying.size) {
    // Drain zero-length transitions and simultaneous deliveries before making choices.
    while (active.some((a) => a.left <= 0)) completeStages();
    while ((events.at(-1)?.at ?? Infinity) <= now) events.pop()?.fire();
    const wake = fillJobs();
    if ((events.at(-1)?.at ?? Infinity) <= now) continue;
    const throttled = admit();
    if (active.some((a) => a.left <= 0)) continue;
    if (!events.length && !active.length && !ready.size && !pending.length && !flying.size) break;

    const counts = { startup: 0, solve: 0, verify: 0, cleanup: 0 };
    for (const a of active) counts[a.stage]++;
    const speeds = active.map((a) =>
      a.stage === "cleanup" || (a.stage !== "startup" && a.run.timedOut)
        ? 1
        : rate(counts[a.stage], model[a.stage]),
    );
    const durations = active.map((a, i) => a.left / (speeds[i] ?? 1));
    const dt = Math.min(
      (wake ?? Infinity) - now,
      (events.at(-1)?.at ?? Infinity) - now,
      ...durations,
    );
    if (!Number.isFinite(dt) || dt <= 0)
      throw new Error("no next event: check resource limits and timestamps");
    for (const [i, a] of active.entries()) {
      a.left = durations[i] === dt ? 0 : a.left - dt * (speeds[i] ?? 1);
    }
    if (!active.length) idleMs += dt;
    for (const a of active) stageRunMs[a.stage] += dt;
    if (wake !== undefined) reservedMs += dt;
    if (throttled) throttledMs += dt;
    now += dt;
  }
  return { spans, jobs, makespanMs: now, reservedMs, throttledMs, idleMs, stageRunMs, barriers };
}
