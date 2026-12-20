// The policy sees only public hints, current occupancy and past dispatches.
// No timeline, reward, service duration or actual future release is an input.
import { rate } from "./scheduling-contention.ts";

export const policies = [
  "fifo",
  "round-robin",
  "feedback-first",
  "reservation",
  "adaptive",
  "joint",
] as const;
export type Policy = (typeof policies)[number];
export type Forecast = { delayMs: number; serviceMs: number; slots: number };
export type Candidate = {
  position: number;
  id: string;
  chain: string;
  batch: number;
  readyAt: number;
  estimateMs: number;
  forecast?: Forecast;
};
export type DispatchState = {
  now: number;
  window: number;
  ready: readonly Candidate[];
  active: readonly { chain: string; estimatedEnd: number }[];
  lastDispatch: ReadonlyMap<string, number>;
  upcoming: readonly { chain: string; expectedAt: number; slots: number }[];
  maxWaitMs: number;
  horizonMs: number;
};

function fifo(a: Candidate, b: Candidate) {
  return a.readyAt - b.readyAt || a.chain.localeCompare(b.chain) || a.position - b.position;
}

type Decision =
  | { job: string; reason: "fifo" | "round-robin" | "feedback" | "resume" | "aged" | "backfill" }
  | { job: null; reason: "blocked" | "reserve"; wakeAt?: number };

export function dispatch(policy: Policy, s: DispatchState): Decision {
  if (s.active.length >= s.window || !s.ready.length) return { job: null, reason: "blocked" };
  const queue = [...s.ready].sort(fifo);
  const oldest = queue[0];
  if (!oldest || queue.some((j) => j.readyAt > s.now)) throw new Error("expected ready jobs");
  if (policy === "fifo" || policy === "adaptive") return { job: oldest.id, reason: "fifo" };
  const deadline = oldest.readyAt + s.maxWaitMs;

  if (policy === "round-robin") {
    const last = (j: Candidate) => s.lastDispatch.get(j.chain) ?? -1;
    const first = queue.sort((a, b) => last(a) - last(b))[0] ?? oldest;
    return { job: first.id, reason: "round-robin" };
  }

  if (deadline <= s.now) return { job: oldest.id, reason: "aged" };
  const protect = policy === "reservation" || policy === "joint";
  if (protect) {
    const resumed = queue.find((j) => j.batch > 0);
    if (resumed) return { job: resumed.id, reason: "resume" };
  }
  if (policy !== "reservation") {
    const remaining = new Map<string, number>();
    for (const j of queue) remaining.set(j.chain, (remaining.get(j.chain) ?? 0) + j.estimateMs);
    for (const a of s.active)
      remaining.set(a.chain, (remaining.get(a.chain) ?? 0) + Math.max(0, a.estimatedEnd - s.now));
    const tail = (j: Candidate) => (j.forecast ? j.forecast.delayMs + j.forecast.serviceMs : 0);
    queue.sort(
      (a, b) =>
        tail(b) - tail(a) ||
        (tail(a) > 0
          ? (remaining.get(a.chain) ?? 0) - (remaining.get(b.chain) ?? 0) ||
            b.estimateMs - a.estimateMs
          : 0),
    );
  }
  const first = queue[0] ?? oldest;
  if (protect) {
    const future = s.upcoming
      .filter((x) => x.expectedAt > s.now && x.expectedAt - s.now <= s.horizonMs)
      .sort((a, b) => a.expectedAt - b.expectedAt || a.chain.localeCompare(b.chain))[0];
    if (future) {
      const available =
        s.window - s.active.filter((a) => a.estimatedEnd > future.expectedAt).length;
      if (available <= Math.min(future.slots, s.window)) {
        const gap = future.expectedAt - s.now;
        const fill = queue.find((j) => j.estimateMs <= gap);
        if (fill) return { job: fill.id, reason: "backfill" };
        // In the joint rule the expected delay avoided must exceed the idle time.
        if (policy === "reservation" || first.estimateMs - gap > gap) {
          return { job: null, reason: "reserve", wakeAt: Math.min(deadline, future.expectedAt) };
        }
      }
    }
  }
  return { job: first.id, reason: policy === "reservation" ? "fifo" : "feedback" };
}

// Minimize sum of startup completion times in equal-work waves. Each wave
// delays every remaining start, including its own members.
// Equal costs prefer fewer simultaneous launches. Existing starts are never revoked.
export function startupTarget(
  policy: Policy,
  limit: number,
  backlog: number,
  exponent: number,
  feedsBarrier = false,
) {
  if ((policy !== "adaptive" && policy !== "joint") || !backlog || exponent === 0) return limit;
  let best = 1;
  let cost = Infinity;
  for (let width = 1; width <= Math.min(limit, backlog); width++) {
    const full = Math.floor(backlog / width);
    const tail = backlog % width;
    const unfinished = full * backlog - (width * (full * (full - 1))) / 2;
    // A feedback barrier waits for the last member of a wave.
    const drain = policy === "joint" && feedsBarrier;
    const time =
      (drain ? full : unfinished) / rate(width, exponent) +
      (tail ? (drain ? 1 : tail) / rate(tail, exponent) : 0);
    if (time < cost) {
      best = width;
      cost = time;
    }
  }
  return best;
}
