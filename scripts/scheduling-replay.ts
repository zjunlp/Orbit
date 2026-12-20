// Offline fixed-service counterfactuals for a single completed BenchTimeline. Leases
// and startup slots are scalar limits, not a simulation of IO or model contention.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { BenchTimeline, type TimelineRun } from "../packages/orbit/src/contracts/bench.ts";
import { isTerminal, RunState } from "../packages/orbit/src/contracts/runs.ts";

type Span = {
  submitted: number;
  leased: number;
  started: number;
  released: number;
};
type Work = Span & {
  id: string;
  verify: boolean;
  ended: number;
  children: Work[];
};

function workFor(run: TimelineRun): Work {
  const { at, phase, runId: id } = run;
  if (run.measurement?.remote) throw new Error(`${id}: remote Runs are unsupported`);
  if (run.measurement && run.measurement.cleanup !== "done")
    throw new Error(`${id}: cleanup not confirmed`);
  if (phase !== "solve" && phase !== "verify") throw new Error(`${id}: unsupported phase`);
  if (!isTerminal(RunState.parse(run.state))) throw new Error(`${id}: Run has not ended`);
  if (!id || !run.trials.length || run.trials.some((t) => !t))
    throw new Error(`${id}: missing trial references`);
  if (phase === "verify" && run.trials.length > 1)
    throw new Error(`${id}: shared verification Runs are unsupported`);
  const time = (name: keyof Span | "ended") => {
    const timestamp = at[name];
    const ms = timestamp ? Date.parse(timestamp) : NaN;
    if (!Number.isFinite(ms)) throw new Error(`${id}: missing or invalid ${name}`);
    return ms;
  };
  const submitted = time("submitted");
  const leased = time("leased");
  const started = time("started");
  const ended = time("ended");
  const released = time("released");
  if (submitted > leased || leased > started || started > ended || ended > released)
    throw new Error(`${id}: non-monotone Run timestamps`);
  return {
    id,
    verify: phase === "verify",
    submitted,
    leased,
    started,
    ended,
    released,
    children: [],
  };
}

function workload({ runs, analysis, schemaVersion }: BenchTimeline) {
  if (
    analysis?.complete === false ||
    (schemaVersion === 2 && (!analysis || runs.some((r) => !r.measurement)))
  )
    throw new Error("incomplete timeline");
  const work: Work[] = [];
  if (!runs.length) throw new Error("no Runs to replay");
  if (new Set(runs.map((r) => r.runId)).size !== runs.length) throw new Error("duplicate Run id");
  const solves = new Map<string, Work>();
  const verifies = new Map<string, Work>();
  for (const run of runs) {
    const item = workFor(run);
    work.push(item);
    const owners = item.verify ? verifies : solves;
    for (const trial of run.trials) {
      if (owners.has(trial)) throw new Error(`${trial}: multiple ${run.phase} attempts`);
      owners.set(trial, item);
    }
  }
  if (analysis) {
    if (
      analysis.trialCount !== solves.size ||
      analysis.trials.length !== solves.size ||
      new Set(analysis.trials.map((t) => t.id)).size !== solves.size
    )
      throw new Error("incomplete trial coverage");
    for (const t of analysis.trials) {
      if (t.imported || t.priorAttempts || t.priorScorings)
        throw new Error(`${t.id}: imports, retries and rescoring are unsupported`);
      if (
        solves.get(t.id)?.id !== t.solveRunId ||
        (verifies.get(t.id)?.id ?? null) !== t.verifyRunId
      )
        throw new Error(`${t.id}: inconsistent trial references`);
    }
  }
  // An after phase or an in-process verifier stays inside its single solve lease.
  for (const [trial, verify] of verifies) {
    const parent = solves.get(trial);
    if (!parent) throw new Error(`${trial}: verify without solve`);
    if (verify.submitted < parent.ended) throw new Error(`${trial}: verify before solve ended`);
    parent.children.push(verify);
  }
  return { work, trials: solves.size };
}

type Arrival = { work: Work; at: number };
type Order = (a: Arrival, b: Arrival) => number;
const fifo: Order = (a, b) => a.at - b.at || a.work.id.localeCompare(b.work.id);
const policies = new Map<string, Order>([
  ["observed", (a, b) => a.work.leased - b.work.leased || fifo(a, b)],
  ["fifo", fifo],
  ["verify-first", (a, b) => Number(b.work.verify) - Number(a.work.verify) || fifo(a, b)],
]);

// Keep the next event at the end so tie-breaking does not depend on input order.
function queue(order: Order) {
  const items: Arrival[] = [];
  return {
    next: () => items.at(-1),
    take() {
      const item = items.pop();
      assert(item);
      return item;
    },
    add(item: Arrival) {
      let left = 0;
      let right = items.length;
      while (left < right) {
        const mid = (left + right) >>> 1;
        const pivot = items[mid];
        assert(pivot);
        if (order(pivot, item) < 0) right = mid;
        else left = mid + 1;
      }
      items.splice(left, 0, item);
    },
  };
}

type Limits = { leases: number; starting: number };

function simulate(work: Work[], limits: Limits, order: Order) {
  const arrivals = queue(fifo);
  const ready = queue(order);
  for (const item of work) {
    if (!item.verify) arrivals.add({ at: item.submitted, work: item });
  }
  const result: Span[] = [];
  let active: Span[] = [];
  const first = arrivals.next();
  assert(first);
  let now = first.at;
  while (result.length < work.length) {
    while ((arrivals.next()?.at ?? Infinity) <= now) ready.add(arrivals.take());
    active = active.filter((s) => s.released > now);
    const starting = active.filter((s) => s.started > now);
    if (ready.next() && active.length < limits.leases && starting.length < limits.starting) {
      const { work: item, at } = ready.take();
      const shift = now - item.leased;
      const span = {
        submitted: at,
        leased: now,
        started: item.started + shift,
        released: item.released + shift,
      };
      active.push(span);
      result.push(span);
      // Verify may be submitted before solve cleanup releases its lease.
      for (const child of item.children) arrivals.add({ work: child, at: child.submitted + shift });
      continue;
    }
    let next = arrivals.next()?.at ?? Infinity;
    for (const s of active) next = Math.min(next, s.started > now ? s.started : s.released);
    if (!Number.isFinite(next)) throw new Error("no next event for pending work");
    now = next;
  }
  return result;
}

function metrics(spans: Span[], trials: number) {
  let first = Infinity;
  let last = -Infinity;
  let leaseMs = 0;
  let queueMs = 0;
  const events: [number, number, number][] = [];
  for (const s of spans) {
    first = Math.min(first, s.submitted);
    last = Math.max(last, s.released);
    leaseMs += s.released - s.leased;
    queueMs += s.leased - s.submitted;
    events.push([s.leased, 1, 1], [s.started, 0, -1], [s.released, -1, 0]);
  }
  let leases = 0;
  let starting = 0;
  let peakLeases = 0;
  let peakStarting = 0;
  // Half-open intervals: slots released at t are available for new leases at t.
  for (const [, dl, ds] of events.sort((a, b) => a[0] - b[0] || a[1] - b[1])) {
    leases += dl;
    starting += ds;
    peakLeases = Math.max(peakLeases, leases);
    peakStarting = Math.max(peakStarting, starting);
  }
  const wallSeconds = (last - first) / 1000;
  if (wallSeconds <= 0) throw new Error("cannot compare a zero-length execution window");
  return {
    wallSeconds,
    peakLeases,
    peakStarting,
    meanLeases: leaseMs / (last - first),
    queueRunSeconds: queueMs / 1000,
    referencedTrialsPerHour: (trials * 3600) / wallSeconds,
  };
}

export function replayTimeline(input: unknown, limits: Limits, policy?: string) {
  const trace = BenchTimeline.parse(input);
  if (!trace.endedAt) throw new Error("job has not ended");
  for (const [name, n] of Object.entries(limits)) {
    if (!Number.isSafeInteger(n) || n < 1) throw new Error(`${name} must be a positive integer`);
  }
  const { work, trials } = workload(trace);
  const measured = metrics(work, trials);
  const simulations = (policy === undefined ? [...policies.keys()] : [policy]).map((name) => {
    const order = policies.get(name);
    if (!order) throw new Error(`unknown policy: ${name}`);
    const stats = metrics(simulate(work, limits, order), trials);
    return {
      policy: name,
      ...stats,
      absoluteErrorPct: 100 * Math.abs(stats.wallSeconds / measured.wallSeconds - 1),
    };
  });
  return { jobId: trace.jobId, limits, runs: work.length, trials, measured, simulations };
}

if (import.meta.main) {
  try {
    const { positionals, values } = parseArgs({
      allowPositionals: true,
      options: {
        leases: { type: "string" },
        starting: { type: "string" },
        policy: { type: "string" },
      },
    });
    if (positionals.length !== 1 || !positionals[0] || !values.leases || !values.starting)
      throw new Error(
        "usage: node scripts/scheduling-replay.ts <timeline.json> --leases N --starting N [--policy observed|fifo|verify-first]",
      );
    const input = JSON.parse(readFileSync(positionals[0], "utf8"));
    const limits = { leases: Number(values.leases), starting: Number(values.starting) };
    console.log(JSON.stringify(replayTimeline(input, limits, values.policy), null, 2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
