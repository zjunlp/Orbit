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
  delivery?: ReturnType<typeof deliveryInput>;
  /** With split limits, only explicit false can bypass the inference cap. */
  inference?: boolean;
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
  pending: TimedWork[];
};
type Limits = { hostSlots: number; inferenceSlots: number };
const needsInference = (x: Work) => x.inference !== false;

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
  base = Math.max(...lanes),
) {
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

// Among slots already free when inference opens, reuse the latest one so a
// local verifier can still fill the earlier gap.
function earliest(lanes: number[], at = 0) {
  let slot = 0;
  for (let i = 1; i < lanes.length; i++) {
    const next = lanes[i] as number;
    const best = lanes[slot] as number;
    if (best > at ? next < best : next <= at && next > best) slot = i;
  }
  return slot;
}

function project(
  first: Candidate,
  order: Batch[],
  initial: number[],
  masked: boolean,
  inference?: number[],
) {
  const lanes = [...initial];
  const q = inference?.slice();
  const ends = new Map<Batch, number>();
  function place(batch: Batch, work: TimedWork) {
    const model = q && needsInference(work) ? earliest(q) : undefined;
    const available = q && model !== undefined ? (q[model] as number) : 0;
    const slot = earliest(lanes, available);
    const end = Math.max(lanes[slot] as number, available) + work.ms;
    lanes[slot] = end;
    if (q && model !== undefined) q[model] = end;
    ends.set(batch, Math.max(end, ends.get(batch) ?? batch.activeMs));
  }
  // Try completing one barrier first. Use the same continuation for every
  // choice. Only the first physical Run is committed before replanning.
  const batches = [first, ...order.filter((x) => x !== first)];
  for (const b of batches) for (const x of b.ready) place(b, x);
  for (const b of batches) for (const x of b.pending) place(b, x);
  const barrier = (b: Batch) => ends.get(b) ?? b.activeMs;
  const releases = masked
    ? []
    : order.flatMap((b) => (b.next ? [{ ...b.next, at: barrier(b) + b.next.gapMs }] : []));
  // Successors are unclassified. Pair the earliest available host and inference
  // slots, retaining host-only stragglers in the completion time.
  let future = lanes;
  if (q && releases.length) {
    q.sort((a, b) => a - b);
    future = lanes
      .sort((a, b) => a - b)
      .slice(0, q.length)
      .map((t, i) => Math.max(t, q[i] as number));
  }
  return {
    id: first.ready[0].id,
    barrierMs: barrier(first),
    finishMs: expectedFinish(future, releases, Math.max(...lanes)),
  };
}

type Ordering = Exclude<
  SchedulingPolicy,
  "static-split" | "coverage-first" | "structure-first" | "delivery-first"
>;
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
  limits?: Limits,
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
  const queued = ready.length + pending.length;
  const usable = limits
    ? Math.max(0, limits.inferenceSlots) +
      [...ready, ...pending].filter((x) => !needsInference(x)).length
    : queued;
  const idle = Math.max(
    limits ? 0 : 1,
    Math.min(freeSlots, limits?.hostSlots ?? Infinity, usable, queued),
  );
  const projections = batchChoices(ready, active, pending, idle, choices, fallbacks, limits);
  const extra: Partial<Record<SchedulingPolicy, string>> = {};
  let structure: SchedulingDecision["structure"];
  const planned =
    policy === "coverage-first" || policy === "structure-first" || policy === "delivery-first";
  if (planned) {
    const result = structuredOrder(ready, active, pending, choices, fallbacks);
    extra["coverage-first"] = result.coverage;
    extra["structure-first"] = result.pick;
    structure = policy === "structure-first" ? result.details : result.base;
    if (policy === "delivery-first") {
      const delivery = deliveryOrder(ready, active, pending, choices["no-feedback"], fallbacks);
      structure = delivery.details;
      extra[policy] = delivery.pick;
    }
  }
  const id =
    policy === "static-split"
      ? oldest.id
      : planned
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
    slots: Math.max(1, active.length + idle),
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

// Counts come from one job snapshot, including trials whose Run does not yet exist.
export function deliveryInput(
  hint: SchedulingWorkload,
  tags: Record<string, string>,
  counts: { total: number; solves: number; verifying: number } | undefined,
  waitedMs: number,
  graceMs: number,
  elapsedMs = 0,
) {
  const plan = hint.structure?.current;
  const { phase, job } = tags;
  if (
    !job ||
    !plan ||
    counts?.total !== plan.solves ||
    (phase !== "solve" && phase !== "verify") ||
    (tags.batch_size !== undefined && tags.batch_size !== "1")
  )
    return;
  const separate = plan.separateVerifies > 0;
  if (
    (separate && plan.separateVerifies !== plan.solves) ||
    (phase === "solve" && separate !== (tags.verification === "orbit:separate")) ||
    (!separate && (phase === "verify" || counts.verifying > 0))
  )
    return;
  return {
    job,
    total: counts.total,
    phase,
    elapsedMs,
    firstDue: phase === "solve" && waitedMs >= graceMs / 4,
    solves: counts.solves,
    verifies: separate ? counts.solves + counts.verifying : 0,
  };
}

function deliveryOrder(
  ready: Work[],
  active: Work[],
  pending: Work[],
  referenceId: string,
  fallbacks: Fallbacks,
) {
  type Detail = NonNullable<SchedulingDecision["structure"]>;
  const keep = (reason?: NonNullable<SchedulingDecision["fallback"]>) => {
    if (reason) fallbacks["delivery-first"] = reason;
    const details: Detail = { mode: "visible", referenceId, comparableBatches: 0 };
    return { pick: referenceId, details };
  };
  const release = ready[0]?.hint.progress?.releasedAtMs;
  if (release === undefined || ready.some((x) => x.hint.progress?.releasedAtMs !== release))
    return keep("invalid-release");
  const jobs = new Map<
    string,
    {
      head: Work;
      remaining: NonNullable<Work["delivery"]>;
      measurement: number;
      direct: boolean;
      serialized: string;
      elapsed: number;
    }
  >();
  for (const x of ready) {
    const d = x.delivery;
    if (!d || !x.hint.structure || !x.forecast?.structure) return keep("missing-progress");
    if (!jobs.has(d.job)) {
      const { measurement, outgoing } = x.hint.structure;
      jobs.set(d.job, {
        head: x,
        remaining: d,
        measurement,
        direct: outgoing.kind === "required" && outgoing.next.gate === "direct",
        serialized: JSON.stringify(x.hint.structure),
        elapsed: 0,
      });
    }
  }
  if (jobs.size < 2) return keep();
  for (const x of [...ready, ...pending, ...active]) {
    const d = x.delivery;
    if (!d) continue;
    const b = jobs.get(d.job);
    if (!b) continue;
    if (key(x) !== key(b.head) || b.serialized !== JSON.stringify(x.hint.structure))
      return keep("inconsistent");
    const ms = d.phase === "solve" ? x.hint.solveMs : x.hint.verifyMs;
    if (ms) b.elapsed += Math.min(d.elapsedMs, ms - 1);
  }

  const options = [...jobs.values()].map(({ head, elapsed, remaining, measurement, direct }) => {
    const { solves, verifies, total } = remaining;
    const { solveMs, verifyMs } = head.hint;
    const known = (!solves || solveMs) && (!verifies || verifyMs);
    const solve = solves ? (solveMs ?? 0) : 0;
    const verify = verifies ? (verifyMs ?? 0) : 0;
    // Rank remaining lease time, without assuming today's free slots will
    // stay available until publication. Never charge an in-flight verify twice.
    const work = solves * solve + verifies * verify - elapsed;
    const remainingMs = known && Number.isSafeInteger(work) && work > 0 ? work : undefined;
    return {
      head,
      direct,
      solves,
      verifies,
      measurement,
      total,
      fraction: Math.max(solves, verifies) / total,
      remainingMs,
    };
  });
  if (options.some((x) => x.fraction <= 0 || x.fraction > 1)) return keep("inconsistent");
  // A short chain cannot keep jumping ahead just by submitting its next measurement.
  // A job waiting for its first solve still gets a turn before ordinary queue aging.
  const due = options.find((x) => x.head.firstSolveLeased === false && x.head.delivery?.firstDue);
  const earliest = options.reduce((m, x) => Math.min(m, x.measurement), Infinity);
  const pool = options.filter((x) => x.measurement === earliest);
  const timed = pool.every((x) => x.remainingMs !== undefined);
  const score = (x: (typeof options)[number]) =>
    timed && x.remainingMs !== undefined ? x.remainingMs : x.fraction;
  const winner =
    due ??
    pool.reduce((a, b) =>
      score(b) < score(a) || (score(b) === score(a) && b.direct && !a.direct) ? b : a,
    );
  const details: Detail = {
    mode: due
      ? "first-due"
      : pool.length === 1
        ? "measurement"
        : timed
          ? "delivery-work"
          : "delivery-fraction",
    referenceId,
    comparableBatches: due ? 0 : pool.length,
    delivery: {
      measurement: winner.measurement,
      total: winner.total,
      solves: winner.solves,
      separateVerifies: winner.verifies,
      direct: winner.direct,
      ...(!due && timed && { remainingMs: winner.remainingMs }),
    },
  };
  return { pick: winner.head.id, details };
}

function batchChoices(
  ready: Work[],
  active: Work[],
  pending: Work[],
  idle: number,
  choices: Record<Ordering, string>,
  fallbacks: Fallbacks,
  limits?: Limits,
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
  for (const x of pending) if (timed(x)) batch(x).pending.push(x);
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
  // A negative balance absorbs the first releases after a reduction. Leases
  // outside the visible workload are charged, never assigned a guessed release.
  function available(busy: Work[], balance: number, free: number) {
    const release = busy.filter(timed).map((x) => x.ms);
    if (balance < 0) release.sort((a, b) => a - b).splice(0, -balance);
    return release.concat(Array<number>(Math.max(0, free)).fill(0));
  }
  const lanes = available(active, limits?.hostSlots ?? idle, idle);
  const q =
    limits &&
    available(
      active.filter(needsInference),
      limits.inferenceSlots,
      Math.min(lanes.length, limits.inferenceSlots),
    );
  if (!lanes.length || (q && !q.length && [...ready, ...pending].some(needsInference))) {
    fallbacks.lookahead = fallbacks["no-feedback"] = "missing-duration";
    return [];
  }
  if (q && !q.length && all.some((b) => b.next)) fallbacks.lookahead ??= "missing-duration";
  const uncertain = all.filter(
    (b) => b.next && b.next.probability > 0 && b.next.probability < 1,
  ).length;
  const tooLarge =
    all.length > 16 ||
    lanes.length > 128 ||
    (q?.length ?? 0) > 128 ||
    ready.length + pending.length > 1024;
  if (tooLarge) fallbacks["no-feedback"] = "budget";
  if (tooLarge || uncertain > 8) fallbacks.lookahead ??= "budget";
  function evaluate(masked: boolean) {
    if (tooLarge || (!masked && fallbacks.lookahead) || candidates.length < 2) return [];
    const order = [...all].sort(masked ? shortest : feedback);
    return order
      .filter(selectable)
      .map((b) => project(b, order, lanes, masked, q))
      .sort((a, b) => a.finishMs - b.finishMs);
  }
  const projections = evaluate(false);
  choices["no-feedback"] = evaluate(true)[0]?.id ?? choices["sjf-cp"];
  if (fallbacks.lookahead === "missing-successor") choices.lookahead = choices["no-feedback"];
  else if (fallbacks.lookahead !== "inconsistent")
    choices.lookahead = projections[0]?.id ?? choices["feedback-first"];
  return projections;
}
