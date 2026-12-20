import {
  type Run,
  type RunCursor,
  type RunEvent,
  type ScheduleRun,
  type ScheduleSpan,
  ScheduleTrace,
  type ScheduleTraceRequest,
  type Trial,
} from "../contracts/index.ts";
import { SCHEDULE_TRACE_LIMITS } from "../contracts/schedule-trace.ts";
import { NotFoundError, UserError } from "../lib/errors.ts";
import type { RunService } from "../runs/service.ts";
import type { Store } from "../store/index.ts";
import { benchGroup } from "./consolidate.ts";
import { timelineRun } from "./timeline.ts";

const ms = (time?: string | null) => (time == null ? undefined : Date.parse(time));

function traceRun(
  jobId: string,
  run: Run,
  events: RunEvent[],
  trials: Trial[],
  snapshot: number,
): ScheduleRun {
  const { at, tasks, phase, trials: trialIds } = timelineRun(run, events, trials);
  const row: ScheduleRun = {
    id: run.id,
    jobId,
    trialIds,
    ...(tasks.length === 1 && { task: tasks[0] }),
    ...(run.spec.workload && { chain: run.spec.workload.chain, batch: run.spec.workload.batch }),
    node: run.node,
    phase: phase === "solve" || phase === "verify" ? phase : "run",
    state: run.state,
    submittedMs: Date.parse(at.submitted),
    spans: [],
  };

  // Older records may have only events. An active lease stays open even after execution ended.
  const leased = ms(run.lease?.createdAt ?? at.leased);
  const released = ms(run.lease ? run.lease.releasedAt : at.released);
  const started = ms(at.started);
  const ended = ms(at.ended);
  if (leased === undefined) {
    if (
      started !== undefined ||
      released !== undefined ||
      run.state === "starting" ||
      run.state === "running"
    )
      throw new UserError(`run ${run.id} has no recorded lease time`);
    if (ended !== undefined) row.cancelledMs = ended;
    return row;
  }
  row.leasedMs = leased;
  if (released !== undefined) row.releasedMs = released;
  const stop = released ?? snapshot;
  const executionEnd = ended ?? stop;
  let cursor = leased;
  function until(kind: ScheduleSpan["kind"], endMs: number, label?: string) {
    if (!(cursor <= endMs && endMs <= stop))
      throw new UserError(`run ${run.id} has inconsistent ${kind} timestamps`);
    if (cursor < endMs) row.spans.push({ kind, startMs: cursor, endMs, ...(label && { label }) });
    cursor = endMs;
  }

  const process = run.spec.backend === "process";
  const imageReady = ms(at.imageReady);
  const containerStart = ms(at.containerStart);
  if (imageReady !== undefined) until("image", imageReady);
  if (containerStart !== undefined) until("prepare", containerStart);
  if (started === undefined && (run.state === "running" || run.state === "succeeded"))
    until("unknown", executionEnd);
  else if (started === undefined && imageReady !== undefined && containerStart === undefined)
    until("prepare", executionEnd);
  else until("start", started ?? executionEnd, process ? "Process launch" : undefined);

  if (started !== undefined) {
    // Docker's command exit and same-lease verifier are timed independently. A runner's
    // internal solve and grading have no such boundary in the process lifecycle.
    const afterStart = ms(run.after?.startedAt);
    const commandEnd =
      ms(events.find((event) => event.kind === "command")?.at) ??
      ms(run.phases.find((p) => p.startedAt)?.startedAt) ??
      afterStart ??
      executionEnd;
    const bundled = run.spec.tags.verification?.startsWith("runner:");
    until(
      row.phase,
      commandEnd,
      bundled ? "Runner (includes verification)" : process ? "Process execution" : undefined,
    );
    if (afterStart !== undefined) {
      until("finish", afterStart);
      until("verify", ms(run.after?.endedAt) ?? executionEnd);
    }
    until("finish", executionEnd);
  }
  until("cleanup", stop);
  return row;
}

interface Source {
  store: Pick<Store, "getJob" | "trialsByRun">;
  runs: Pick<RunService, "storeList" | "events">;
}

// Keep full Run documents (including specs) in memory for only one page at a time.
function* jobRuns(source: Source, id: string, remaining: number) {
  let before: RunCursor | undefined;
  for (;;) {
    const limit = Math.min(1024, remaining + 1);
    const page = source.runs.storeList({ group: benchGroup(id), limit, before });
    if (page.length > remaining)
      throw new UserError(
        `schedule trace exceeds ${SCHEDULE_TRACE_LIMITS.runs} runs; select fewer jobs`,
      );
    yield* page;
    const last = page.at(-1);
    if (!last || page.length < limit) return;
    before = { createdAt: last.createdAt, id: last.id };
    remaining -= page.length;
  }
}

export function scheduleTrace(
  { jobIds, title, ...limits }: ScheduleTraceRequest,
  source: Source,
  snapshot = Date.now(),
): ScheduleTrace {
  const rows: ScheduleRun[] = [];
  let startMs = Infinity;
  let endMs = 0;
  for (const id of jobIds) {
    const job = source.store.getJob(id);
    if (!job) throw new NotFoundError(`bench job not found: ${id}`);
    startMs = Math.min(startMs, Date.parse(job.createdAt));
    endMs = Math.max(endMs, ms(job.endedAt) ?? snapshot);
    const remaining = SCHEDULE_TRACE_LIMITS.runs - rows.length;
    for (const run of jobRuns(source, id, remaining)) {
      const row = traceRun(
        id,
        run,
        source.runs.events(run.id),
        source.store.trialsByRun(run.id),
        snapshot,
      );
      rows.push(row);
      startMs = Math.min(startMs, row.submittedMs);
      endMs = Math.max(endMs, row.releasedMs ?? row.cancelledMs ?? snapshot);
    }
  }
  return ScheduleTrace.parse({
    format: "orbit.schedule",
    version: 1,
    title: title ?? (jobIds.length === 1 ? jobIds[0] : `Orbit · ${jobIds.length} jobs`),
    startMs,
    endMs: Math.max(startMs + 1, endMs),
    ...limits,
    runs: rows.sort((a, b) => a.submittedMs - b.submittedMs || a.id.localeCompare(b.id)),
  });
}
