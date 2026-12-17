// Only estimates and the current queue enter a rollout. A projected successor
// consumes predicted work, never a real lease or a position in the queue.
import type {
  SchedulingDecision,
  SchedulingPolicy,
  SchedulingWorkload,
} from "../contracts/index.ts";

export type Work = {
  id: string;
  hint: SchedulingWorkload;
  ms: number;
  fit: number;
};
type Forecast = NonNullable<SchedulingWorkload["next"]>;
type Batch = {
  activeMs: number;
  remainingMs: number;
  next?: Forecast;
  ready: Work[];
  pending: number[];
};

const key = (x: Work) => JSON.stringify([x.hint.chain, x.hint.batch]);
const tail = (x: Batch) => (x.next ? x.next.gapMs + x.next.workMs : 0);
const shortest = (a: Batch, b: Batch) => a.remainingMs - b.remainingMs;
const feedback = (a: Batch, b: Batch) => tail(b) - tail(a) || shortest(a, b);

// Once a lane has finished the visible work, it can drain divisible future
// demand. For every suffix of releases, all its work must fit after its first
// arrival. Taking the largest such bound gives the fluid completion time.
export function expectedFinish(
  lanes: readonly number[],
  releases: { at: number; workMs: number; probability: number }[],
) {
  const base = Math.max(...lanes);
  const arrivals = [...releases]
    .sort((a, b) => b.at - a.at)
    .map((x) => ({
      ...x,
      availableAt: lanes.reduce((n, t) => n + Math.max(x.at, t), 0),
    }));
  function visit(i: number, work: number, finish: number): number {
    const x = arrivals[i];
    if (!x) return finish;
    const total = work + x.workMs;
    const end = Math.max(finish, (x.availableAt + total) / lanes.length);
    const p = x.probability;
    return (
      (p === 0 ? 0 : p * visit(i + 1, total, end)) +
      (p === 1 ? 0 : (1 - p) * visit(i + 1, work, finish))
    );
  }
  return visit(0, 0, base);
}

type Candidate = Batch & { ready: [Work, ...Work[]] };
const selectable = (b: Batch): b is Candidate => b.ready.length > 0;

function project(first: Candidate, order: Batch[], initial: number[], masked: boolean) {
  const lanes = [...initial];
  const ends = new Map<Batch, number>();
  function place(batch: Batch, ms: number) {
    let slot = 0;
    for (let i = 1; i < lanes.length; i++)
      if ((lanes[i] as number) < (lanes[slot] as number)) slot = i;
    const end = (lanes[slot] as number) + ms;
    lanes[slot] = end;
    ends.set(batch, Math.max(end, ends.get(batch) ?? batch.activeMs));
  }
  // Try completing one barrier first. Use the same continuation for every
  // choice. Only the first physical Run is committed before replanning.
  const batches = [first, ...order.filter((x) => x !== first)];
  for (const b of batches) for (const x of b.ready) place(b, x.ms);
  for (const b of batches) for (const ms of b.pending) place(b, ms);
  const barrier = (b: Batch) => ends.get(b) ?? b.activeMs;
  const releases = masked
    ? []
    : order.flatMap((b) => (b.next ? [{ ...b.next, at: barrier(b) + b.next.gapMs }] : []));
  return {
    id: first.ready[0].id,
    barrierMs: barrier(first),
    finishMs: expectedFinish(lanes, releases),
  };
}

/** FIFO input. Active work has already been reduced by elapsed lease time.
 * Pending work contributes to the barrier but is not a dispatch action. */
export function chooseRun(
  policy: SchedulingPolicy,
  ready: Work[],
  active: Work[],
  pending: Work[],
  freeSlots: number,
  lastDispatch: ReadonlyMap<string, number>,
): Omit<SchedulingDecision, "planningMs" | "computeMs"> {
  const oldest = ready[0];
  if (!oldest) throw new Error("expected a feasible run");
  const groups = new Map<string, Batch>();
  let consistent = true;
  function batch(x: Work) {
    const k = key(x);
    let b = groups.get(k);
    const n = x.hint.next;
    if (!b) {
      b = { activeMs: 0, remainingMs: 0, ready: [], pending: [], next: n };
      groups.set(k, b);
    } else if (
      b.next?.gapMs !== n?.gapMs ||
      b.next?.workMs !== n?.workMs ||
      b.next?.probability !== n?.probability
    )
      consistent = false;
    b.remainingMs += x.ms;
    return b;
  }
  for (const x of ready) batch(x).ready.push(x);
  for (const x of pending) batch(x).pending.push(x.ms);
  for (const x of active) {
    const b = batch(x);
    b.activeMs = Math.max(b.activeMs, x.ms);
  }
  const all = [...groups.values()];
  const candidates = all.filter(selectable);
  for (const b of candidates) b.ready.sort((a, b) => b.ms - a.ms);
  const pick = (compare: (a: Candidate, b: Candidate) => number) =>
    candidates.reduce((a, b) => (compare(a, b) <= 0 ? a : b)).ready[0].id;
  const last = (b: Candidate) => lastDispatch.get(b.ready[0].hint.chain) ?? -1;
  const byFeedback = pick(feedback);
  const bySize = pick(shortest);
  const lanes = [
    ...active.map((x) => x.ms),
    ...Array<number>(Math.max(1, Math.min(freeSlots, ready.length + pending.length))).fill(0),
  ];
  const uncertain = all.filter(
    (b) => b.next && b.next.probability > 0 && b.next.probability < 1,
  ).length;
  const tooLarge = all.length > 16 || lanes.length > 128 || ready.length + pending.length > 1024;
  const fallback = !consistent ? "inconsistent" : tooLarge || uncertain > 8 ? "budget" : undefined;
  function evaluate(masked: boolean) {
    if (tooLarge || (!masked && fallback) || candidates.length < 2) return [];
    const order = [...all].sort(masked ? shortest : feedback);
    return order
      .filter(selectable)
      .map((b) => project(b, order, lanes, masked))
      .sort((a, b) => a.finishMs - b.finishMs);
  }
  const projections = evaluate(false);
  const choices = {
    fifo: oldest.id,
    "chain-rr": pick((a, b) => last(a) - last(b)),
    "sjf-cp": bySize,
    "ready-best-fit": ready.reduce((a, b) => (b.fit > a.fit ? b : a)).id,
    "gap-only": pick((a, b) => (b.next?.gapMs ?? 0) - (a.next?.gapMs ?? 0) || shortest(a, b)),
    "feedback-first": byFeedback,
    "no-feedback": evaluate(true)[0]?.id ?? bySize,
    lookahead: projections[0]?.id ?? byFeedback,
  } satisfies Record<SchedulingPolicy, string>;
  return {
    id: consistent || policy === "no-feedback" ? choices[policy] : oldest.id,
    policy,
    fallback,
    choices,
    projections,
    feasibleRuns: ready.length,
    feasibleChains: new Set(ready.map((x) => x.hint.chain)).size,
    slots: lanes.length,
  };
}
