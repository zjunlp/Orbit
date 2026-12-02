// A benchmark's resources file (design §7): per-task solve resources that override what the adapter
// asks for, written by people (or their Agent) from evidence, and checked against measured use with
// `orbit bench usage`, which only suggests changes.
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import {
  type BenchJob,
  type BenchJobDetail,
  BenchResources,
  type BenchUsageRow,
  isAgentMethod,
  isTerminal,
  type ResourceOverride,
  type Run,
  type RunSpecInput,
  type Trial,
} from "../contracts/index.ts";
import { UserError } from "../runs/errors.ts";
import { tokenUsage } from "../sessions/tokens.ts";
import { timedOut } from "./classify.ts";
import { benchmarkExecutionSettings } from "./revision.ts";

/** Read and validate a resources file; errors name the file and the offending field. */
export function loadResources(file: string): BenchResources {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    throw new UserError(`resources file ${file}: ${(e as Error).message}`);
  }
  const r = BenchResources.safeParse(raw);
  if (!r.success)
    throw new UserError(
      `resources file ${file}: ${r.error.issues.map((i) => `${i.path.join(".") || "file"}: ${i.message}`).join("; ")}`,
    );
  return r.data;
}

const FIELDS = ["cpus", "memGB", "gpus", "gpuMemGB", "gpuReservationGB", "timeoutMin"] as const;

/** The overrides for one task: its entry over `default`, without the human-only fields. */
export function taskOverride(r: BenchResources, task: string): ResourceOverride {
  const out: ResourceOverride = {};
  for (const src of [r.default, r.tasks[task] ?? {}])
    for (const k of FIELDS) if (src[k] !== undefined) out[k] = src[k];
  return out;
}

/** Overrides for the given tasks; task ids in the file that the benchmark does not list are errors. */
export function resolveResources(
  r: BenchResources,
  tasks: string[],
  known: string[],
): Record<string, ResourceOverride> {
  const knownTasks = new Set(known);
  const unknown = Object.keys(r.tasks).filter((t) => !knownTasks.has(t));
  if (unknown.length)
    throw new UserError(`resources file names unknown tasks: ${unknown.join(", ")}`);
  return Object.fromEntries(tasks.map((t) => [t, taskOverride(r, t)]));
}

/** Apply overrides to a solve run; `--timeout` given at submit stays in charge of the timeout. */
export function applyOverride(
  spec: RunSpecInput,
  o: ResourceOverride | undefined,
  timeoutMin?: number,
): RunSpecInput {
  const { timeoutMin: taskTimeout, ...res } = o ?? {};
  return {
    ...spec,
    resources: { ...spec.resources, ...res },
    timeoutMin: timeoutMin ?? taskTimeout ?? spec.timeoutMin,
  };
}

// ---- suggestions from measured use ----

const MEM_STEPS = [2, 4, 8, 12, 16, 24, 32, 48, 64, 96, 128, 192, 256];
const CPU_STEPS = [1, 2, 4, 8, 16, 32, 64];
/** Headroom over the largest measured peak (Autopilot-style: peak plus a safety margin). */
const MARGIN = 1.2;

const step = (steps: number[], v: number) => steps.find((s) => s >= v) ?? Math.ceil(v);
const roundHour = (min: number) => Math.ceil(min / 60) * 60;
const max = (xs: (number | null | undefined)[]) => {
  let largest: number | null = null;
  for (const x of xs)
    if (typeof x === "number") largest = largest === null ? x : Math.max(largest, x);
  return largest;
};

const sharedSolve = (r: Run) => Number(r.spec.tags?.batch_size ?? 1) > 1;
const durationMinutes = (r: Run) =>
  r.startedAt && r.endedAt ? (Date.parse(r.endedAt) - Date.parse(r.startedAt)) / 60_000 : null;

const gpuServices = (r: Run) =>
  (r.spec.services ?? []).some((s) => (s.gpus ?? 0) > 0 || s.gpusOf !== undefined);
const hasMemoryReading = (r: Run) =>
  r.usage &&
  (r.usage.memorySamples === undefined
    ? r.usage.peakMemGB > 0 || r.usage.samples > 0
    : r.usage.memorySamples > 0);
const hasCpuReading = (r: Run) => (r.usage?.samples ?? 0) > 0;
const hasGpuReading = (r: Run) =>
  r.usage &&
  (r.usage.gpuSamples === undefined
    ? r.usage.peakGpuMemGB !== null || r.usage.peakGpuMemPerCardGB != null
    : r.usage.gpuSamples > 0);
const perCardPeak = (r: Run) => {
  if (r.usage?.peakGpuMemPerCardGB != null) return r.usage.peakGpuMemPerCardGB;
  if (r.spec.resources?.gpus === 1 && !gpuServices(r)) return r.usage?.peakGpuMemGB ?? null;
  return null;
};

/**
 * Measured solve use of one task over its runs, and the resource fields worth changing: memory and
 * per-card GPU memory from peak × 1.2 rounded up to a step, RAM raised after an OOM, CPUs from the peak, the
 * timeout from the longest standalone episode × 1.5 rounded to hours (raised after a timeout); memory is lowered
 * only when all included attempts succeeded without memory kills, with samples and positive RAM peaks, across at least two
 * distinct runs. Rounding alone never justifies increasing an adequate request. GPU counts are never
 * suggested: whether a task needs one is a task decision. Service CPU/RAM totals cannot size main;
 * a confirmed main-container OOM remains independent evidence. Failure increases use each
 * affected Run's own budget. Timing evidence does not depend on resource samples.
 */
export function usageRow(
  task: string,
  requested: ResourceOverride,
  runs: Run[],
  sharedRunIds?: ReadonlySet<string>,
): BenchUsageRow {
  const hasServices = runs.some(
    (r) => (r.spec.services?.length ?? 0) > 0 || (r.services?.length ?? 0) > 0,
  );
  const measured = runs.filter((r) => hasMemoryReading(r) || hasCpuReading(r) || hasGpuReading(r));
  const memoryMeasured = runs.filter(hasMemoryReading);
  const cpuMeasured = runs.filter(hasCpuReading);
  const gpuTotalMeasured = runs.filter(hasGpuReading);
  const gpuMeasured = gpuTotalMeasured.filter((r) => perCardPeak(r) !== null);
  const maxMinutes = max(runs.map(durationMinutes));
  const timeouts = runs.filter(timedOut);
  const hasSharedSolve = runs.some((r) => sharedSolve(r) || sharedRunIds?.has(r.id));
  const row: BenchUsageRow = {
    task,
    runs: measured.length,
    totalRuns: runs.length,
    memoryMeasuredRuns: memoryMeasured.length,
    cpuMeasuredRuns: cpuMeasured.length,
    requested,
    peakMemGB: max(memoryMeasured.map((r) => r.usage?.peakMemGB)),
    peakGpuMemGB: max(gpuTotalMeasured.map((r) => r.usage?.peakGpuMemGB)),
    peakGpuMemPerCardGB: max(gpuMeasured.map(perCardPeak)),
    gpuMeasuredRuns: gpuMeasured.length,
    peakCpus: max(cpuMeasured.map((r) => r.usage?.peakCpus)),
    meanCpus: max(cpuMeasured.map((r) => r.usage?.meanCpus)),
    maxMinutes: maxMinutes === null ? null : Math.round(maxMinutes * 10) / 10,
    oomKilled: runs.filter((r) => r.usage?.oomKilled).length,
    oomKills: runs.filter((r) => (r.usage?.oomKills ?? 0) > 0).length,
    timeouts: timeouts.length,
    suggest: {},
    notes: [],
    tokenUsage: tokenUsage(runs),
  };
  if (hasSharedSolve)
    row.notes.push(
      "shared solve timings cover the entire batch; per-episode timeout advice unavailable",
    );
  if (hasServices)
    row.notes.push(
      "CPU/RAM peaks include services; main-container sizing from peaks is unavailable",
    );
  const timeoutMin = requested.timeoutMin;
  const failedTimeout = max(
    timeouts.map((r) => r.spec.timeoutMin ?? Number(r.reason?.split(" ")[2])),
  );
  if (row.timeouts)
    row.notes.push(
      `timed out in ${row.timeouts} run(s); largest affected timeout ${failedTimeout} min`,
    );
  if (!hasSharedSolve && timeoutMin !== undefined) {
    const needed = Math.max(maxMinutes ?? 0, failedTimeout ?? 0) * 1.5;
    if (needed > timeoutMin) row.suggest.timeoutMin = roundHour(needed);
  }
  const memReq = requested.memGB;
  const oomRuns = runs.filter(
    (r) => r.usage?.oomKilled || (!hasServices && (r.usage?.oomKills ?? 0) > 0),
  );
  const failedMemory = max(oomRuns.map((r) => r.spec.resources.memGB));
  const oomIncrease =
    memReq !== undefined && failedMemory !== null && failedMemory >= memReq
      ? step(MEM_STEPS, failedMemory + 0.01)
      : null;
  if (oomRuns.length) {
    row.notes.push(
      `${hasServices ? "main container " : ""}killed for memory in ${oomRuns.length} run(s); largest affected main limit ${failedMemory} GiB` +
        (hasServices ? "; inspect service budgets separately" : ""),
    );
    if (memReq !== undefined && failedMemory !== null && memReq > failedMemory)
      row.notes.push("current RAM request already exceeds the affected limits");
  }
  if (oomIncrease !== null) row.suggest.memGB = oomIncrease;
  if (hasServices) {
    if (oomRuns.length === 0 && row.oomKills > 0)
      row.notes.push(
        "memory kills observed across Run containers; inspect main and service limits",
      );
  } else if (row.peakMemGB !== null && memReq !== undefined) {
    const needed = row.peakMemGB * MARGIN;
    const want = Math.max(step(MEM_STEPS, needed), oomIncrease ?? 0);
    if ((needed > memReq || oomIncrease !== null) && want > memReq) row.suggest.memGB = want;
    else if (want <= memReq / 2) {
      const complete =
        oomRuns.length === 0 &&
        runs.every(
          (r) =>
            r.state === "succeeded" &&
            r.usage &&
            (r.usage.memorySamples ?? r.usage.samples) > 0 &&
            Number.isFinite(r.usage.peakMemGB) &&
            r.usage.peakMemGB > 0,
        );
      if (complete && new Set(runs.map((r) => r.id)).size >= 2) row.suggest.memGB = want;
      else
        row.notes.push(
          "RAM reduction withheld: all included attempts must succeed without memory kills and report measured RAM; at least two distinct runs are required",
        );
    }
  }
  if (measured.length === 0) {
    row.notes.push("no measured runs");
    return row;
  }
  if (requested.gpus) {
    const hasGpuServices = runs.some(gpuServices);
    if (gpuMeasured.length < runs.length)
      row.notes.push(
        `per-card GPU memory measured in ${gpuMeasured.length}/${runs.length} run(s); missing peaks are unknown`,
      );
    if (hasGpuServices)
      row.notes.push("GPU peaks include services; per-role GPU sizing advice unavailable");
    else if (row.peakGpuMemPerCardGB != null) {
      const needed = row.peakGpuMemPerCardGB * MARGIN;
      const want = step(MEM_STEPS, needed);
      if (requested.gpuMemGB !== undefined && needed > requested.gpuMemGB)
        row.suggest.gpuMemGB = want;
      if (requested.gpuReservationGB !== undefined && needed > requested.gpuReservationGB)
        row.suggest.gpuReservationGB = want;
      if (row.peakGpuMemPerCardGB < 0.3)
        row.notes.push(
          "GPU leased but hardly used in sampled runs; check whether the task needs one",
        );
    }
    if (requested.gpuReservationGB !== undefined)
      row.notes.push(
        "shared GPU reservations are raised from observed per-card peaks, never lowered automatically or enforced as memory limits",
      );
  }
  if (
    !hasServices &&
    row.peakCpus !== null &&
    requested.cpus !== undefined &&
    row.peakCpus > requested.cpus
  )
    row.suggest.cpus = step(CPU_STEPS, row.peakCpus);
  if (measured.length < 3) row.notes.push(`only ${measured.length} run(s) measured`);
  return row;
}

function usageSetup(job: BenchJob) {
  const snapshot = job.benchmarkSnapshot;
  return {
    name: job.spec.benchmark,
    benchmark: snapshot
      ? {
          ...benchmarkExecutionSettings(snapshot),
          resources: undefined,
          passEnv: [...new Set(snapshot.passEnv)].sort(),
        }
      : null,
    source: job.source ? { commit: job.source.commit, dirty: job.source.dirty } : null,
    options: job.spec.options,
    conditions: job.capabilities?.conditions ?? {},
    embodied: job.capabilities?.embodied ?? null,
  };
}

export function usageRows(
  jobs: BenchJobDetail[],
  getRun: (id: string) => Run | null,
): BenchUsageRow[] {
  const first = jobs[0]?.job;
  if (!first) return [];
  const setup = usageSetup(first);
  for (const { job } of jobs)
    if (!isDeepStrictEqual(setup, usageSetup(job)))
      throw new UserError(
        `cannot combine usage for jobs ${first.id} and ${job.id}: benchmark or frozen execution setup differs; run orbit bench usage for each setup separately`,
      );
  const runs = new Map<string, Map<string, Run>>();
  const sharedRunIds = new Set<string>();
  for (const d of jobs) {
    // Only Agent methods show what a task needs; oracle and empty runs say nothing about it.
    const agents = new Set(d.job.spec.methods.filter(isAgentMethod).map((m) => m.name));
    for (const t of d.trials) {
      if (!agents.has(t.method)) continue;
      for (const { solveRunId: id, batch } of [...(t.priorAttempts ?? []), t]) {
        const r = id ? getRun(id) : null;
        if (!r || !isTerminal(r.state)) continue;
        if (batch && batch.plan.members.length > 1) sharedRunIds.add(r.id);
        const own = runs.get(t.task) ?? new Map<string, Run>();
        own.set(r.id, r);
        runs.set(t.task, own);
      }
    }
  }
  return [...runs.keys()].sort().map((task) => {
    const own = [...(runs.get(task)?.values() ?? [])].sort(
      (a, b) =>
        (Date.parse(a.createdAt) || 0) - (Date.parse(b.createdAt) || 0) ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
    const latest = own[own.length - 1] as Run;
    const s = latest.spec;
    const { cpus, memGB, gpus, gpuMemGB, gpuReservationGB } = s.resources;
    const row = usageRow(
      task,
      {
        cpus,
        memGB,
        gpus,
        ...(gpuMemGB ? { gpuMemGB } : {}),
        ...(gpuReservationGB ? { gpuReservationGB } : {}),
        timeoutMin: s.timeoutMin,
      },
      own,
      sharedRunIds,
    );
    row.notes.unshift(
      `Request baseline: latest finished solve Run ${latest.id} (created ${latest.createdAt})`,
    );
    if (!first.benchmarkSnapshot)
      row.notes.push(
        "Legacy jobs lack frozen benchmark setup; verify that their environments match before applying suggestions",
      );
    return row;
  });
}

/** Selected and prior solve attempts, shared batch runs counted once. */
export function solveRuns(trials: Trial[], getRun: (id: string) => Run | null): Run[] {
  const ids = new Set(
    trials
      .flatMap((t) => [t.solveRunId, ...(t.priorAttempts ?? []).map((a) => a.solveRunId)])
      .filter((id): id is string => Boolean(id)),
  );
  return [...ids].flatMap((id) => {
    const run = getRun(id);
    return run ? [run] : [];
  });
}
