import { lstat, realpath } from "node:fs/promises";
import { join } from "node:path";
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
import { STARTED } from "../executor/process/shim.ts";
import { NotFoundError, UserError } from "../lib/errors.ts";
import type { RunService } from "../runs/service.ts";
import type { Store } from "../store/index.ts";
import { attachAgentTiming } from "./agent-timing.ts";
import { benchGroup } from "./consolidate.ts";
import { attachHarborStages, enrichScheduleRun, type ScheduleJob } from "./schedule-stages.ts";
import { timelineRun } from "./timeline.ts";

const ms = (time?: string | null) => (time == null ? undefined : Date.parse(time));

function traceRun(
  jobId: string,
  run: Run,
  events: RunEvent[],
  trials: Trial[],
  snapshot: number,
): ScheduleRun {
  const { at, tasks, phase, trials: trialIds, scheduling } = timelineRun(run, events, trials);
  const row: ScheduleRun = {
    id: run.id,
    jobId,
    trialIds,
    ...(scheduling?.policy && { policy: scheduling.policy }),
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

async function composeStart(
  row: ScheduleRun,
  root: string,
  execution: ScheduleSpan,
  running: boolean,
) {
  try {
    const dir = join(await realpath(root), "compose");
    if ((await realpath(dir)) !== dir) return;
    const marker = await lstat(join(dir, STARTED));
    // Subsequent compose projects overwrite the same marker. Its mtime would overcount.
    const at = Math.trunc(marker.birthtimeMs);
    if (marker.isFile() && at >= execution.startMs && at <= execution.endMs)
      row.startingUntilMs = at;
  } catch (error) {
    if (running && (error as NodeJS.ErrnoException).code === "ENOENT")
      row.startingUntilMs = execution.endMs;
  }
}

interface Source {
  recordsRead?(): void;
  store: Pick<Store, "getJob" | "trialsByRun" | "listRuns">;
  runs: Pick<RunService, "events"> & {
    dirs(id: string): { agent: string; output?: string; root?: string };
  };
}

// Keep full Run documents (including specs) in memory for only one page at a time.
function* jobRuns(source: Source, groups: string[]) {
  const group = groups.length === 1 ? groups[0] : groups;
  let remaining = SCHEDULE_TRACE_LIMITS.runs;
  let before: RunCursor | undefined;
  for (;;) {
    const limit = Math.min(1024, remaining + 1);
    const page = source.store.listRuns({ group, limit, before });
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

export async function scheduleTrace(
  { jobIds, title, fromMs, toMs, ...limits }: ScheduleTraceRequest,
  source: Source,
  snapshot = Date.now(),
): Promise<ScheduleTrace> {
  const evidence: {
    row: ScheduleRun;
    home?: string;
    execution: ScheduleSpan;
    harbor: boolean;
    compose: boolean;
    trial?: string;
    running: boolean;
  }[] = [];
  const rows: ScheduleRun[] = [];
  let startMs = Infinity;
  let endMs = 0;
  const jobs = new Map<string, ScheduleJob>();
  for (const id of jobIds) {
    const job = source.store.getJob(id);
    if (!job) throw new NotFoundError(`bench job not found: ${id}`);
    startMs = Math.min(startMs, Date.parse(job.createdAt));
    endMs = Math.max(endMs, ms(job.endedAt) ?? snapshot);
    const { benchmark, workload } = job.spec;
    jobs.set(benchGroup(id), { id, spec: { benchmark, workload } });
  }
  for (const run of jobRuns(source, [...jobs.keys()])) {
    const job = jobs.get(run.spec.group as string) as ScheduleJob;
    if (toMs !== undefined && Date.parse(run.createdAt) >= toMs) continue;
    if (fromMs !== undefined && run.lease?.releasedAt && Date.parse(run.lease.releasedAt) <= fromMs)
      continue;
    const events = source.runs.events(run.id);
    const trials = source.store.trialsByRun(run.id);
    const row = traceRun(job.id, run, events, trials, snapshot);
    if (fromMs !== undefined && (row.releasedMs ?? row.cancelledMs ?? snapshot) <= fromMs) continue;
    enrichScheduleRun(row, run, events, trials, job, snapshot);
    rows.push(row);
    const execution = row.spans.find((s) => s.kind === "solve" || s.kind === "run");
    const harbor =
      run.spec.backend === "process" && !!run.spec.tags.verification?.startsWith("runner:");
    const compose = run.spec.composeProjects !== undefined && !run.remote;
    if (execution && (run.transcript?.home || harbor || compose)) {
      const disabled = run.spec.env?.SOLVER_TIMING === "0";
      if (disabled) row.timingIssue = "Disabled";
      evidence.push({
        row,
        execution,
        compose,
        home: disabled ? undefined : run.transcript?.home,
        harbor,
        trial: run.spec.tags.execution_trial ?? run.spec.tags.source_trial,
        running: !run.endedAt,
      });
    }
    startMs = Math.min(startMs, row.submittedMs);
    endMs = Math.max(endMs, row.releasedMs ?? row.cancelledMs ?? snapshot);
  }
  source.recordsRead?.();
  let total = 0;
  for (let i = 0; i < evidence.length; i += 8) {
    await Promise.all(
      evidence
        .slice(i, i + 8)
        .map(async ({ row, home, execution, harbor, trial, running, compose }) => {
          const dirs = source.runs.dirs(row.id);
          if (compose && dirs.root) await composeStart(row, dirs.root, execution, running);
          if (home) await attachAgentTiming(row, dirs.agent, home, execution, running);
          if (harbor && dirs.output) await attachHarborStages(row, dirs.output, trial);
          total += (row.calls?.length ?? 0) + (row.pending?.length ?? 0);
        }),
    );
    if (total > SCHEDULE_TRACE_LIMITS.calls)
      throw new UserError("schedule trace exceeds the call limit, select fewer jobs");
  }
  return ScheduleTrace.parse({
    format: "orbit.schedule",
    version: 3,
    title: title ?? (jobIds.length === 1 ? jobIds[0] : `Orbit · ${jobIds.length} jobs`),
    startMs,
    endMs: Math.max(startMs + 1, endMs),
    ...limits,
    runs: rows.sort((a, b) => a.submittedMs - b.submittedMs || a.id.localeCompare(b.id)),
  });
}
