import type { Run, SchedulingDecision, SchedulingWorkload } from "../contracts/index.ts";
import type { Store } from "../store/index.ts";

type Forecast = NonNullable<SchedulingDecision["forecast"]>;
type Edge = NonNullable<SchedulingWorkload["online"]>;
type Sample = {
  batch: string;
  edge: Edge;
  phase: "solve" | "verify";
  created: number;
  released: number;
  ms: number;
};
type Batch = { edge: Edge; first: number; last: number; work: number };

function median(sorted: number[]) {
  if (!sorted.length) return;
  const i = Math.floor(sorted.length / 2);
  return Math.round(((sorted[i] as number) + (sorted[sorted.length - 1 - i] as number)) / 2);
}

const ascending = (a: number, b: number) => a - b;

class History {
  readonly seen = new Set<string>();
  readonly batches = new Map<string, Batch>();
  readonly solve: number[] = [];
  readonly verify: number[] = [];
  pending: Sample[] = [];
  asOf = 0;
  firstSolveMs = Infinity;

  advance(now: number) {
    this.asOf = now;
    if (!this.pending.length) return;
    // A release in the decision's own millisecond is not yet a usable observation.
    this.pending = this.pending.filter((s) => {
      if (s.released >= now) return true;
      const times = this[s.phase];
      let lo = 0;
      let hi = times.length;
      while (lo < hi) {
        const mid = Math.floor((lo + hi) / 2);
        if ((times[mid] as number) < s.ms) lo = mid + 1;
        else hi = mid;
      }
      times.splice(lo, 0, s.ms);
      const b = this.batches.get(s.batch);
      if (!b) {
        this.batches.set(s.batch, { edge: s.edge, first: s.created, last: s.released, work: s.ms });
      } else {
        b.first = Math.min(b.first, s.created);
        b.last = Math.max(b.last, s.released);
        b.work += s.ms;
      }
      return false;
    });
  }
}

/** A batch can reveal its incoming edge immediately. Its total work becomes
 * observable only when the chain moves on to a different batch. */
function successors(
  hint: SchedulingWorkload,
  current: Edge,
  batches: Map<string, Batch>,
  created: number,
) {
  const seen = new Set([hint.batch]);
  const gaps: number[] = [];
  const work: number[] = [];
  let opportunities = 0;
  let edge = current;
  let first = Math.min(created, batches.get(hint.batch)?.first ?? Infinity);
  let closedWork: number | undefined;
  while (edge.previous && !seen.has(edge.previous)) {
    seen.add(edge.previous);
    const prior = batches.get(edge.previous);
    if (!prior || prior.last > first) break;
    if (prior.edge.stage === current.stage && edge.continued !== undefined) {
      opportunities++;
      if (edge.continued && edge.gapMs !== undefined) {
        gaps.push(edge.gapMs);
        if (closedWork !== undefined) work.push(closedWork);
      }
    }
    edge = prior.edge;
    first = prior.first;
    closedWork = prior.work;
  }
  const probability = opportunities ? gaps.length / opportunities : hint.next?.probability;
  const gapMs = median(gaps.sort(ascending)) ?? hint.next?.gapMs;
  const workMs = median(work.sort(ascending)) ?? hint.next?.workMs;
  const next =
    gapMs !== undefined && workMs !== undefined && probability !== undefined
      ? { gapMs, workMs, probability }
      : undefined;
  return {
    opportunities,
    continuations: gaps.length,
    workSamples: work.length,
    // Zero is also the SDK placeholder for repeated or absent proposals.
    generationGap: hint.structure ? median(gaps.filter((ms) => ms > 0)) : undefined,
    gapMs,
    probability,
    next,
  };
}

const scope = (chain: string, releasedAtMs: number) => `${chain}:${releasedAtMs}`;

/** Derived only from committed local Runs. Discarding the cache or restarting
 * the daemon produces the same estimates from the existing ledger. */
export class OnlineForecasts {
  private readonly histories = new Map<string, History>();

  clear() {
    this.histories.clear();
  }

  observe(run: Run) {
    const hint = run.spec.workload;
    const lease = run.lease;
    const phase = run.spec.tags.phase;
    if (
      !hint?.online ||
      !hint.progress ||
      run.origin ||
      run.remote ||
      !lease ||
      (phase !== "solve" && phase !== "verify")
    )
      return;
    const history = this.histories.get(scope(hint.chain, hint.progress.releasedAtMs));
    if (!history || history.seen.has(run.id)) return;
    const created = Date.parse(run.createdAt);
    const start = Date.parse(lease.createdAt);
    if (!(hint.progress.releasedAtMs <= created && created <= start)) return;
    if (phase === "solve") history.firstSolveMs = Math.min(history.firstSolveMs, start);
    if (
      run.state !== "succeeded" ||
      run.cleanup !== "done" ||
      lease.state !== "released" ||
      !lease.releasedAt
    )
      return;
    const released = Date.parse(lease.releasedAt);
    if (!(start < released)) return;
    history.seen.add(run.id);
    history.pending.push({
      batch: hint.batch,
      edge: hint.online,
      phase,
      created,
      released,
      ms: released - start,
    });
  }

  estimate(
    store: Store,
    hint: SchedulingWorkload,
    created: number,
    now: number,
  ): Forecast | undefined {
    if (
      !hint.online ||
      !hint.progress ||
      !(hint.progress.releasedAtMs <= created && created <= now)
    )
      return;
    const { releasedAtMs } = hint.progress;
    const key = scope(hint.chain, releasedAtMs);
    let history = this.histories.get(key);
    if (!history || now < history.asOf) {
      if (this.histories.size >= 64)
        this.histories.delete(this.histories.keys().next().value as string);
      history = new History();
      this.histories.set(key, history);
      for (const r of store.onlineRuns(hint.chain, releasedAtMs)) this.observe(r);
    }
    history.advance(now);
    const solveMs = median(history.solve) ?? hint.solveMs;
    const verifyMs = median(history.verify) ?? hint.verifyMs;
    const { generationGap, ...prior } = successors(hint, hint.online, history.batches, created);
    const forecast: Forecast = {
      solveSamples: history.solve.length,
      verifySamples: history.verify.length,
      solveMs,
      verifyMs,
      ...prior,
    };
    const edge = hint.structure?.outgoing;
    if (edge) {
      const next = "next" in edge ? edge.next : undefined;
      const work =
        next && solveMs && (verifyMs || !next.separateVerifies)
          ? next.solves * solveMs + next.separateVerifies * (verifyMs ?? 0)
          : undefined;
      forecast.structure = {
        firstSolveLeased: history.firstSolveMs <= now,
        kind: edge.kind,
        next,
        workMs: Number.isSafeInteger(work) ? work : undefined,
        gapMs: next?.gate === "direct" ? 0 : next && generationGap,
      };
    }
    return forecast;
  }
}
