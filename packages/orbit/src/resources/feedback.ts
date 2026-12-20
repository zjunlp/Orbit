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
  forecast?: SchedulingDecision["forecast"];
  firstSolveLeased?: boolean;
  ms?: number;
  createdAtMs?: number;
  fit: number;
};
type TimedWork = Work & { ms: number };
type Forecast = NonNullable<SchedulingWorkload["next"]>;
type Batch = {
  activeMs: number;
  remainingMs: number;
  next?: Forecast;
  gapMs?: number;
  online: boolean;
  ready: TimedWork[];
  pending: number[];
};

const key = (x: Work) =>
  JSON.stringify([x.hint.chain, x.hint.batch, x.hint.online && x.hint.progress?.releasedAtMs]);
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

type Candidate = Batch & { ready: [TimedWork, ...TimedWork[]] };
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

type Ordering = Exclude<SchedulingPolicy, "static-split" | "coverage-first" | "structure-first">;
type Fallbacks = Partial<Record<SchedulingPolicy, NonNullable<SchedulingDecision["fallback"]>>>;
export type CaasConfig = Pick<NonNullable<SchedulingDecision["caas"]>, "bandSec" | "bucketSec">;
export const defaultCaas: CaasConfig = { bandSec: 30, bucketSec: 1 };

function caasOrder(ready: Work[], config: CaasConfig, fallbacks: Fallbacks) {
  const origin = ready[0]?.hint.progress?.releasedAtMs;
  let first:
    | { id: string; arrivalBand: number; rounds: number; durationBucket: number }
    | undefined;
  let depthOpportunity = false;
  for (const x of ready) {
    const progress = x.hint.progress;
    if (!progress) {
      fallbacks["caas-adapted"] = "missing-progress";
      return;
    }
    const { rounds, sumMs, releasedAtMs } = progress;
    const arrival = x.createdAtMs;
    if (
      releasedAtMs !== origin ||
      arrival === undefined ||
      !Number.isSafeInteger(arrival) ||
      arrival < releasedAtMs
    ) {
      fallbacks["caas-adapted"] = "invalid-release";
      return;
    }
    // Arrival and progress belong to the physical Run. Waiting never changes its key.
    const arrivalBand =
      config.bandSec === "inf" ? 0 : Math.floor((arrival - releasedAtMs) / (1000 * config.bandSec));
    const durationBucket = rounds ? Math.ceil(sumMs / (rounds * 1000 * config.bucketSec)) : 0;
    if (!first || arrivalBand < first.arrivalBand) depthOpportunity = false;
    else if (arrivalBand === first.arrivalBand && rounds !== first.rounds) depthOpportunity = true;
    if (
      !first ||
      arrivalBand < first.arrivalBand ||
      (arrivalBand === first.arrivalBand &&
        (rounds > first.rounds ||
          (rounds === first.rounds && durationBucket < first.durationBucket)))
    ) {
      first = { id: x.id, arrivalBand, rounds, durationBucket };
    }
  }
  if (!first) return;
  const { id, ...key } = first;
  return { id, caas: { ...config, ...key, depthOpportunity } };
}

function timed(x: Work): x is TimedWork {
  return x.ms !== undefined;
}

function longest(ready: TimedWork[]) {
  return ready.reduce((a, b) => (b.ms > a.ms ? b : a)).id;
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
  config = defaultCaas,
): Omit<SchedulingDecision, "planningMs" | "computeMs"> {
  const oldest = ready[0];
  if (!oldest) throw new Error("expected a feasible run");
  const fallbacks: Fallbacks = {};
  const caas = caasOrder(ready, config, fallbacks);
  const last = (x: Work) => lastDispatch.get(x.hint.chain) ?? -1;
  const rrFirst = ready.reduce((a, b) => (last(a) <= last(b) ? a : b));
  const rrKey = key(rrFirst);
  const rr = ready.filter((x) => key(x) === rrKey);
  const prefix: TimedWork[] = [];
  for (const x of ready) {
    if (!timed(x)) {
      fallbacks["online-lpt"] = "missing-duration";
      break;
    }
    prefix.push(x);
  }
  const choices = {
    fifo: oldest.id,
    "chain-rr": rr.every(timed) ? longest(rr) : rrFirst.id,
    "online-lpt": prefix.length ? longest(prefix) : oldest.id,
    "caas-adapted": caas?.id ?? oldest.id,
    "ready-best-fit": ready.reduce((a, b) => (b.fit > a.fit ? b : a)).id,
    "sjf-cp": oldest.id,
    "gap-only": oldest.id,
    "feedback-first": oldest.id,
    "no-feedback": oldest.id,
    lookahead: oldest.id,
  } satisfies Record<Ordering, string>;
  const idle = Math.max(1, Math.min(freeSlots, ready.length + pending.length));
  const projections = batchChoices(ready, active, pending, idle, choices, fallbacks);
  const extra: Partial<Record<SchedulingPolicy, string>> = {};
  let structure: SchedulingDecision["structure"];
  if (policy === "coverage-first" || policy === "structure-first") {
    const result = structuredOrder(ready, active, pending, choices, fallbacks);
    extra["coverage-first"] = result.coverage;
    extra["structure-first"] = result.pick;
    structure = policy === "structure-first" ? result.details : result.base;
  }
  const id =
    policy === "static-split"
      ? oldest.id
      : policy === "structure-first" || policy === "coverage-first"
        ? (extra[policy] ?? oldest.id)
        : choices[policy];
  return {
    id,
    forecast: ready.find((x) => x.id === id)?.forecast,
    policy,
    fallback: fallbacks[policy],
    fallbacks,
    caas: caas?.caas,
    // Static quotas change the feasible set. Only report this choice when enforced.
    choices:
      policy === "static-split"
        ? { ...choices, "static-split": oldest.id }
        : { ...choices, ...extra },
    ...(structure && { structure }),
    projections,
    feasibleRuns: ready.length,
    feasibleChains: new Set(ready.map((x) => x.hint.chain)).size,
    slots: active.length + idle,
  };
}

/** Compare one declared successor per batch. Unknown gaps are omitted for all
 * candidates together. A conditional cost is work on arrival, never a promise. */
function structuredOrder(
  ready: Work[],
  active: Work[],
  pending: Work[],
  choices: Record<Ordering, string>,
  fallbacks: Fallbacks,
) {
  type Detail = NonNullable<SchedulingDecision["structure"]>;
  const visible = choices["no-feedback"];
  const release = ready[0]?.hint.progress?.releasedAtMs;
  const eligible =
    release !== undefined &&
    ready.every((x) => x.forecast?.structure && x.hint.progress?.releasedAtMs === release);
  const first = eligible && ready.find((x) => x.firstSolveLeased === false);
  const missing = fallbacks["no-feedback"] === "missing-duration";
  const coverage = first ? first.id : eligible && missing ? choices["chain-rr"] : visible;
  const base: Detail = {
    mode: first ? "coverage" : eligible && missing ? "rotation" : "visible",
    referenceId: visible,
    comparableBatches: 0,
  };
  const keep = (reason?: NonNullable<SchedulingDecision["fallback"]>) => {
    if (reason) fallbacks["structure-first"] = reason;
    return { coverage, pick: coverage, base, details: base };
  };
  if (first) return keep();
  if (fallbacks["no-feedback"]) {
    fallbacks["coverage-first"] = fallbacks["no-feedback"];
    return keep(fallbacks["no-feedback"]);
  }
  if (!eligible) return keep("missing-successor");
  const candidates = new Map<string, Work>();
  for (const x of ready) {
    const prev = candidates.get(key(x));
    if (!prev || (x.ms ?? 0) > (prev.ms ?? 0)) candidates.set(key(x), x);
  }
  if (candidates.size < 2) return keep();
  for (const x of [...ready, ...active, ...pending]) {
    const rep = candidates.get(key(x));
    if (rep && JSON.stringify(rep.hint.structure) !== JSON.stringify(x.hint.structure))
      return keep("inconsistent");
  }
  const costs: { id: string; work: number; gap?: number }[] = [];
  for (const x of candidates.values()) {
    const f = x.forecast?.structure;
    if (f?.kind === "terminal") costs.push({ id: x.id, work: 0, gap: 0 });
    else if (f?.workMs !== undefined) costs.push({ id: x.id, work: f.workMs, gap: f.gapMs });
  }
  // No unknown candidate loses its turn. Do not compare a declared tail against an implicit zero.
  const reference = costs.find((x) => x.id === visible);
  if (!reference || costs.length < 2) return keep("missing-successor");
  const withGap = costs.every((x) => x.gap !== undefined);
  const score = (x: typeof reference) => x.work + (withGap ? (x.gap ?? 0) : 0);
  const best = costs.reduce((a, b) => (score(b) > score(a) ? b : a), reference);
  const details: Detail = {
    mode: withGap ? "work-gap" : "work",
    referenceId: visible,
    comparableBatches: costs.length,
  };
  return { coverage, pick: best.id, base, details };
}

function batchChoices(
  ready: Work[],
  active: Work[],
  pending: Work[],
  idle: number,
  choices: Record<Ordering, string>,
  fallbacks: Fallbacks,
): SchedulingDecision["projections"] {
  const groups = new Map<string, Batch>();
  function batch(x: TimedWork) {
    const k = key(x);
    let b = groups.get(k);
    const n = x.hint.next;
    const gapMs = x.forecast?.gapMs ?? n?.gapMs;
    if (!b) {
      b = {
        activeMs: 0,
        remainingMs: 0,
        ready: [],
        pending: [],
        next: n,
        gapMs,
        online: Boolean(x.hint.online),
      };
      groups.set(k, b);
    } else {
      const gap = b.gapMs !== gapMs;
      const demand = gap || b.next?.workMs !== n?.workMs;
      if (b.ready.length && gap) fallbacks["gap-only"] = "inconsistent";
      if (b.ready.length && demand) fallbacks["feedback-first"] = "inconsistent";
      if (demand || b.next?.probability !== n?.probability) fallbacks.lookahead = "inconsistent";
    }
    b.remainingMs += x.ms;
    return b;
  }

  // Only rollouts use work outside the candidate batches. Never give unknown
  // work a zero duration or let an unrelated straggler disable a short-batch pick.
  const competing = new Set(ready.map(key));
  const unknown = [...active, ...pending].filter((x) => !timed(x));
  if (!ready.every(timed) || unknown.some((x) => competing.has(key(x)))) {
    for (const p of ["sjf-cp", "gap-only", "feedback-first", "no-feedback", "lookahead"] as const)
      fallbacks[p] = "missing-duration";
    return [];
  }
  for (const x of ready) batch(x).ready.push(x);
  for (const x of pending) if (timed(x)) batch(x).pending.push(x.ms);
  for (const x of active) {
    if (!timed(x)) continue;
    const b = batch(x);
    b.activeMs = Math.max(b.activeMs, x.ms);
  }
  const all = [...groups.values()];
  const candidates = all.filter(selectable);
  for (const b of candidates) b.ready.sort((a, b) => b.ms - a.ms);
  const pick = (compare: (a: Candidate, b: Candidate) => number) =>
    candidates.reduce((a, b) => (compare(a, b) <= 0 ? a : b)).ready[0].id;
  choices["sjf-cp"] = pick(shortest);
  // Missing online successors are unknown, not terminal. Compare visible work
  // until the required labels exist for each competing batch.
  if (candidates.some((b) => b.online && b.gapMs === undefined))
    fallbacks["gap-only"] ??= "missing-successor";
  if (candidates.some((b) => b.online && !b.next))
    fallbacks["feedback-first"] ??= "missing-successor";
  if (all.some((b) => b.online && !b.next)) fallbacks.lookahead ??= "missing-successor";
  for (const p of ["gap-only", "feedback-first"] as const)
    if (fallbacks[p] === "missing-successor") choices[p] = choices["sjf-cp"];
  if (!fallbacks["gap-only"])
    choices["gap-only"] = pick((a, b) => (b.gapMs ?? 0) - (a.gapMs ?? 0) || shortest(a, b));
  if (!fallbacks["feedback-first"]) choices["feedback-first"] = pick(feedback);
  if (unknown.length) {
    fallbacks.lookahead = fallbacks["no-feedback"] = "missing-duration";
    return [];
  }
  const lanes = [...active.filter(timed).map((x) => x.ms), ...Array<number>(idle).fill(0)];
  const uncertain = all.filter(
    (b) => b.next && b.next.probability > 0 && b.next.probability < 1,
  ).length;
  const tooLarge = all.length > 16 || lanes.length > 128 || ready.length + pending.length > 1024;
  if (tooLarge) fallbacks["no-feedback"] = "budget";
  if (tooLarge || uncertain > 8) fallbacks.lookahead ??= "budget";
  function evaluate(masked: boolean) {
    if (tooLarge || (!masked && fallbacks.lookahead) || candidates.length < 2) return [];
    const order = [...all].sort(masked ? shortest : feedback);
    return order
      .filter(selectable)
      .map((b) => project(b, order, lanes, masked))
      .sort((a, b) => a.finishMs - b.finishMs);
  }
  const projections = evaluate(false);
  choices["no-feedback"] = evaluate(true)[0]?.id ?? choices["sjf-cp"];
  if (fallbacks.lookahead === "missing-successor") choices.lookahead = choices["no-feedback"];
  else if (fallbacks.lookahead !== "inconsistent")
    choices.lookahead = projections[0]?.id ?? choices["feedback-first"];
  return projections;
}
