import { BenchTimeline, type TimelineRun } from "../packages/orbit/src/contracts/bench.ts";
import { isTerminal, RunState } from "../packages/orbit/src/contracts/runs.ts";

export type Span = {
  submitted: number;
  leased: number;
  started: number;
  released: number;
};
export type Work = Span & {
  request: TimelineRun["requested"];
  cohort: string;
  failed: boolean;
  timedOut: boolean;
  id: string;
  verify: boolean;
  ended: number;
  children: Work[];
};

function workFor(run: TimelineRun, jobId: string, analysis: BenchTimeline["analysis"]): Work {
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
  const method = run.method ? analysis?.methods[run.method] : undefined;
  // A display name alone cannot identify a candidate across jobs.
  const candidate =
    method?.revision || method?.identity ? [method.revision, method.identity] : [jobId];
  return {
    id,
    request: run.measurement?.reserved ?? run.requested,
    cohort: JSON.stringify([
      analysis?.benchmark,
      analysis?.benchmarkDigest,
      phase,
      run.tasks,
      run.method,
      candidate,
      run.backend,
      run.requested,
    ]),
    failed: run.state !== "succeeded",
    timedOut: run.measurement?.timedOut === true,
    verify: phase === "verify",
    submitted,
    leased,
    started,
    ended,
    released,
    children: [],
  };
}

export function workload(input: unknown) {
  const { jobId, endedAt, runs, analysis, schemaVersion } = BenchTimeline.parse(input);
  if (!jobId) throw new Error("missing Job id");
  if (!endedAt) throw new Error("job has not ended");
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
    const item = workFor(run, jobId, analysis);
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
  if (
    analysis &&
    analysis.validExecuted !== analysis.trials.filter((t) => t.evaluation === "valid").length
  )
    throw new Error("inconsistent valid trial count");
  return {
    id: jobId,
    work,
    trials: solves.size,
    valid: analysis?.validExecuted,
    published: analysis
      ? analysis.report?.deliverable === true && analysis.publicationSeconds !== null
      : undefined,
    publicationMs: (analysis?.publicationSeconds ?? 0) * 1000,
  };
}

export function metrics(spans: Span[], trials: number) {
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
