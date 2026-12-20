// Job timing is a read-only projection of recorded events and lease boundaries.
import {
  type BenchJob,
  type BenchReport,
  type BenchTimeline,
  type Run,
  type RunEvent,
  type RunMeasurement,
  SchedulingDecision,
  type TimelineAnalysis,
  type TimelineRun,
  type Trial,
  trialRunIds,
} from "../contracts/index.ts";
import { timedOut } from "./classify.ts";

function secondsBetween(a: string | null, b: string | null): number | null {
  if (!a || !b) return null;
  const ms = Date.parse(b) - Date.parse(a);
  return Number.isFinite(ms) && ms >= 0 ? ms / 1000 : null;
}

type Wait = RunMeasurement["waits"][number];

function category(message: string): Wait["category"] {
  // Multi-node diagnostics combine several simultaneous constraints.
  if (message.startsWith("waiting for GPU")) return "gpu";
  if (message.startsWith("waiting for CPU")) return "cpu";
  if (message.startsWith("waiting for memory")) return "memory";
  if (message.startsWith("waiting for devices")) return "device";
  if (message.startsWith("waiting for Docker concurrency")) return "concurrency";
  if (message.startsWith("waiting for queued run")) return "protection";
  if (/^waiting for \d+ starting run/.test(message)) return "startup";
  if (message.startsWith("host protection: the data disk")) return "disk";
  return "other";
}

function queueSpans(created: string, leased: string | null, waiting: RunEvent[]): Wait[] {
  const spans: Wait[] = [];
  let at = created;
  let reason: Wait["category"] = "unattributed";
  for (const event of waiting) {
    if (
      secondsBetween(at, event.at) === null ||
      (leased && secondsBetween(event.at, leased) === null)
    )
      continue;
    const next = category(event.message);
    if (reason === next) continue;
    if (Date.parse(event.at) > Date.parse(at))
      spans.push({ at, category: reason, seconds: secondsBetween(at, event.at) });
    at = event.at;
    reason = next;
  }
  spans.push({ at, category: reason, seconds: secondsBetween(at, leased) });
  return spans;
}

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
  const leased = run.lease?.createdAt ?? first("leased");
  const started = run.startedAt ?? first("started");
  const released = run.lease
    ? run.lease.state === "released"
      ? run.lease.releasedAt
      : null
    : first("cleanup", (m) => m.includes("lease released"));
  const waiting = events.filter((e) => e.kind === "waiting");
  const imageReady = first("image_ready");
  const containerStart = first("container_start");
  const installFailure = first("agent_install_failed");
  const at = {
    mountsReady: first("mounts_ready"),
    networkStart: first("network_start"),
    networkReady: first("network_ready"),
    agentPrepare: first("agent_prepare"),
    agentReady: first("agent_ready"),
    containerCreated: first("container_created"),
    containerRunning: first("container_running"),
    installEnded: installFailure ?? first("agent_installed"),
    commandEnded: first("command"),
  };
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
      imageReady,
      containerStart,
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
    waitedFor: [...new Set(waiting.map((e) => e.message))],
    measurement: {
      reserved: run.lease
        ? { cpus: run.lease.cpus, memGB: run.lease.memGB, gpus: new Set(run.lease.gpuIds).size }
        : null,
      remote: run.remote,
      cleanup: run.cleanup,
      timedOut: timedOut(run),
      usage,
      tokens: run.tokens,
      waits: queueSpans(run.createdAt, leased, waiting),
      after: run.after
        ? {
            state: run.after.state,
            exitCode: run.after.exitCode,
            startedAt: run.after.startedAt,
            endedAt: run.after.endedAt,
          }
        : null,
      phases: run.phases.map(({ reason: _, ...phase }) => phase),
      at,
      install: installFailure ? "failed" : at.installEnded ? "installed" : null,
      seconds: {
        image: secondsBetween(leased, imageReady),
        mounts: secondsBetween(imageReady, at.mountsReady),
        network: secondsBetween(at.networkStart, at.networkReady),
        agentPrepare: secondsBetween(at.agentPrepare, at.agentReady),
        containerStart: secondsBetween(containerStart, started),
        agentInstall: secondsBetween(at.containerRunning, at.installEnded),
        command: secondsBetween(started, at.commandEnded),
        postCommand: secondsBetween(at.commandEnded, run.endedAt),
        lease: secondsBetween(leased, released),
      },
    },
  };
}

// Integrate half-open lease intervals, not sums of per-trial wall times.
function analyze(
  job: BenchJob,
  runs: TimelineRun[],
  trials: Trial[],
  report: BenchReport | null,
): TimelineAnalysis {
  const releases = new Map<string, string>();
  const changes = new Map<number, number>();
  const change = (at: string, delta: number) => {
    const t = Date.parse(at);
    changes.set(t, (changes.get(t) ?? 0) + delta);
  };
  let held = 0;
  let last: string | null = null;
  for (const r of runs) {
    const { leased, released } = r.at;
    if (
      !leased ||
      !released ||
      r.measurement?.remote ||
      r.measurement?.cleanup !== "done" ||
      r.seconds.queue === null ||
      r.seconds.cleanup === null ||
      r.measurement.seconds.lease === null
    )
      continue;
    releases.set(r.runId, released);
    change(leased, 1);
    change(released, -1);
    held += r.measurement.seconds.lease;
    if (!last || Date.parse(last) < Date.parse(released)) last = released;
  }
  const samples = trials.map((t) => {
    let releasedAt: string | null = null;
    for (const id of trialRunIds(t)) {
      const at = releases.get(id);
      if (!at) {
        releasedAt = null;
        break;
      }
      if (!releasedAt || Date.parse(at) > Date.parse(releasedAt)) releasedAt = at;
    }
    return {
      id: t.id,
      state: t.state,
      evaluation: t.outcome?.evaluation ?? null,
      imported: Boolean(t.source),
      solveRunId: t.solveRunId,
      verifyRunId: t.verifyRunId,
      priorAttempts: t.priorAttempts?.length ?? 0,
      priorScorings: t.history.length,
      releasedAt,
    };
  });
  const validExecuted = samples.filter(
    (t) => t.evaluation === "valid" && !t.imported && t.solveRunId && t.releasedAt,
  ).length;
  const complete = Boolean(
    job.endedAt &&
      job.state !== "running" &&
      runs.length &&
      releases.size === runs.length &&
      samples.length &&
      samples.every((t) => !t.imported && t.state === "done" && t.releasedAt) &&
      runs.every((r) => r.trials.length),
  );
  const executionSeconds = complete && runs[0] ? secondsBetween(runs[0].at.submitted, last) : null;
  const ends = complete
    ? samples
        .flatMap((s) => (s.releasedAt ? [s.releasedAt] : []))
        .sort((a, b) => Date.parse(a) - Date.parse(b))
    : [];
  let active = 0;
  let peak = 0;
  for (const [, delta] of [...changes].sort(([a], [b]) => a - b)) {
    active += delta;
    peak = Math.max(peak, active);
  }
  const publication =
    report && !job.reportDue && job.state !== "running"
      ? {
          revision: report.revision,
          createdAt: report.createdAt,
          deliverable: report.deliverable ?? null,
        }
      : null;
  const publicationSeconds =
    complete && publication ? secondsBetween(last, publication.createdAt) : null;
  const elapsed = publication ? secondsBetween(job.createdAt, publication.createdAt) : null;
  return {
    asOf: new Date().toISOString(),
    benchmark: job.spec.benchmark,
    benchmarkDigest: job.benchmarkContent?.digest ?? null,
    methods: Object.fromEntries(
      Object.entries(job.revisions).map(([key, r]) => [
        key,
        { revision: r.revision, identity: r.identity?.digest ?? null },
      ]),
    ),
    report: publication,
    complete,
    trialCount: samples.length,
    validExecuted,
    measuredRuns: releases.size,
    peakLeases: complete ? peak : null,
    meanLeases: executionSeconds ? held / executionSeconds : null,
    executionSeconds,
    lastTrialSeconds: secondsBetween(ends.at(-2) ?? null, ends.at(-1) ?? null),
    publicationSeconds,
    validPerHour:
      elapsed && publication?.deliverable && publicationSeconds !== null
        ? (3600 * validExecuted) / elapsed
        : null,
    trials: samples,
  };
}

export function jobTimeline(
  job: BenchJob,
  runs: Run[],
  events: (id: string) => RunEvent[],
  trials: Trial[],
  report: BenchReport | null,
): BenchTimeline {
  const owners = new Map<string, Trial[]>();
  for (const trial of trials) {
    for (const id of new Set(trialRunIds(trial))) {
      const group = owners.get(id) ?? [];
      group.push(trial);
      owners.set(id, group);
    }
  }
  const rows = runs
    .map((run) => timelineRun(run, events(run.id), owners.get(run.id) ?? []))
    .sort(
      (a, b) =>
        Date.parse(a.at.submitted) - Date.parse(b.at.submitted) || a.runId.localeCompare(b.runId),
    );
  return {
    schemaVersion: 2,
    jobId: job.id,
    createdAt: job.createdAt,
    endedAt: job.endedAt,
    runs: rows,
    analysis: analyze(job, rows, trials, report),
  };
}
