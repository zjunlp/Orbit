// A job's timeline (contracts.BenchTimeline): what each of its Runs requested and measured, and when
// it was queued, leased, started, ended and released. Pure over records; nothing is re-measured.
import {
  type BenchJob,
  type BenchTimeline,
  type Run,
  type RunEvent,
  SchedulingDecision,
  type TimelineRun,
  type Trial,
} from "../contracts/index.ts";

const secondsBetween = (a: string | null, b: string | null): number | null =>
  a && b ? Math.max(0, (Date.parse(b) - Date.parse(a)) / 1000) : null;

function schedulingDecision(runId: string, events: RunEvent[]) {
  for (const event of events) {
    if (event.kind !== "scheduling" || event.runId !== runId) continue;
    try {
      const parsed = SchedulingDecision.safeParse(JSON.parse(event.message));
      if (parsed.success && parsed.data.id === runId) return parsed.data;
    } catch {
      // Malformed diagnostics must not hide the underlying lease and cleanup times.
    }
  }
}

export function timelineRun(run: Run, events: RunEvent[], trials: Trial[]): TimelineRun {
  const first = (kind: string, match?: (message: string) => boolean) =>
    events.find((e) => e.kind === kind && (!match || match(e.message)))?.at ?? null;
  const leased = first("leased");
  const started = run.startedAt ?? first("started");
  const released = first("cleanup", (m) => m.includes("lease released"));
  const waitedFor = [...new Set(events.filter((e) => e.kind === "waiting").map((e) => e.message))];
  const usage = run.usage;
  const scheduling = schedulingDecision(run.id, events);
  return {
    runId: run.id,
    ...(scheduling && { scheduling }),
    phase: run.spec.tags.phase ?? null,
    trials: trials.map((t) => t.id),
    tasks: [...new Set(trials.map((t) => t.task))],
    method: trials[0]?.method ?? null,
    backend: run.spec.backend,
    state: run.state,
    requested: {
      cpus: run.spec.resources.cpus,
      memGB: run.spec.resources.memGB,
      gpus: run.spec.resources.gpus,
    },
    usage: usage
      ? { peakCpus: usage.peakCpus, meanCpus: usage.meanCpus, peakMemGB: usage.peakMemGB }
      : null,
    at: {
      submitted: run.createdAt,
      leased,
      imageReady: first("image_ready"),
      containerStart: first("container_start"),
      started,
      ended: run.endedAt,
      released,
    },
    seconds: {
      queue: secondsBetween(run.createdAt, leased),
      start: secondsBetween(leased, started),
      run: secondsBetween(started, run.endedAt),
      cleanup: secondsBetween(run.endedAt, released),
    },
    waitedFor,
  };
}

export function jobTimeline(
  job: BenchJob,
  runs: Run[],
  events: (runId: string) => RunEvent[],
  trialsOf: (runId: string) => Trial[],
): BenchTimeline {
  return {
    jobId: job.id,
    createdAt: job.createdAt,
    endedAt: job.endedAt,
    runs: runs
      .map((run) => timelineRun(run, events(run.id), trialsOf(run.id)))
      .sort(
        (a, b) => a.at.submitted.localeCompare(b.at.submitted) || a.runId.localeCompare(b.runId),
      ),
  };
}
