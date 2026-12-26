// Calibration jobs after submission (design §7.7): the one rescore from saved evidence once all
// trials have ended and, for policy integration checks, the time budget and when execution ended.
import {
  type BenchJob,
  type BenchRescoreInput,
  type BenchRescoreResult,
  type CalibrationReport,
  type CalibrationRun,
  calibrationExecutionEnd,
  calibrationReport,
  calibrationRunsClean,
  type Run,
  type Trial,
  trialRunIds,
} from "../contracts/index.ts";
import { StorageUnavailable, UserError } from "../lib/errors.ts";
import { nowIso } from "../lib/ids.ts";
import type { RunService } from "../runs/service.ts";
import type { Store } from "../store/index.ts";
import { benchGroup } from "./consolidate.ts";

export interface CalibrationDeps {
  store: Store;
  runs: RunService;
  log?: (msg: string) => void;
  /** Whether the bench service has stopped; then no timer or rescore is started. */
  stopped: () => boolean;
  cancel: (id: string) => Promise<unknown>;
  rescore: (id: string, input: BenchRescoreInput) => BenchRescoreResult;
}

/** Linked Runs plus every Run tagged for the job, including ones persisted before linkage. */
export function ownedRuns(
  runs: RunService,
  job: BenchJob,
  trials: Trial[],
): Map<string, CalibrationRun | null> {
  const owned = new Map<string, CalibrationRun | null>();
  const include = (run: Run) => {
    const { id, state, cleanup, endedAt, stopRequested, lease, spec } = run;
    owned.set(id, {
      id,
      state,
      cleanup,
      endedAt,
      stopRequested,
      lease: lease && { state: lease.state },
      spec: {
        tags: { batch_attempt: spec.tags.batch_attempt },
        params: { batchDigest: spec.params.batchDigest },
        resources: { gpus: spec.resources.gpus },
        services: spec.services.map(({ name }) => ({ name })),
      },
    });
  };
  // Older daemons could persist a Run before linking it to its Trials.
  for (const run of runs.groupRuns(benchGroup(job.id), job.id)) include(run);
  for (const t of trials)
    for (const id of trialRunIds(t))
      if (!owned.has(id)) {
        const run = runs.get(id);
        if (run) include(run);
        else owned.set(id, null);
      }
  return owned;
}

/** When a policy check's budget runs out (epoch ms); null for other jobs and ended checks. */
export function policyDeadline(job: BenchJob): number | null {
  const c = job.spec.calibration;
  return c?.mode === "policy" && !job.calibrationExecutionEndedAt
    ? Date.parse(job.createdAt) + (c.budgetMin as number) * 60_000
    : null;
}

export class CalibrationLifecycle {
  private readonly deps: CalibrationDeps;
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly completions = new Map<string, () => void>();

  constructor(deps: CalibrationDeps) {
    this.deps = deps;
  }

  /** The report of a calibration job, or null for other jobs. */
  report(job: BenchJob, trials: Trial[]): CalibrationReport | null {
    const runs =
      job.spec.calibration?.mode === "policy" ? ownedRuns(this.deps.runs, job, trials) : undefined;
    return calibrationReport(job, trials, runs);
  }

  /** Expire a policy check when its budget runs out. */
  arm(job: BenchJob): void {
    const deadline = policyDeadline(job);
    if (deadline !== null) this.scheduleBudget(job.id, Math.max(1, deadline - Date.now()));
  }

  private retryDelay(activity: string, previous: number, error: unknown): number {
    if (!previous) this.deps.log?.(`${activity}: ${String(error)}. Retrying.`);
    return previous ? Math.min(15_000, previous * 2) : 1_000;
  }

  private scheduleBudget(id: string, delay: number, retry = false): void {
    if (this.deps.stopped() || this.timers.has(id)) return;
    const timer = setTimeout(() => {
      this.timers.delete(id);
      void this.expire(id).catch((error) => {
        if (this.deps.stopped()) return;
        const wait = this.retryDelay(`calibration budget ${id}`, retry ? delay : 0, error);
        this.scheduleBudget(id, wait, true);
      });
    }, delay);
    this.timers.set(id, timer.unref());
  }

  disarm(id: string): void {
    clearTimeout(this.timers.get(id));
    this.timers.delete(id);
  }

  stop(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    for (const cancel of this.completions.values()) cancel();
    this.completions.clear();
  }

  /** Settle a stored job and expire it if its budget ran out while the daemon was down. */
  async expireIfDue(id: string): Promise<void> {
    // Restoring cancellation can finish the last Trial while awaiting stopRuns.
    const stored = this.deps.store.getJob(id);
    if (!stored) return;
    const deadline = policyDeadline(this.settle(stored));
    if (deadline !== null && Date.now() >= deadline) await this.expire(stored.id);
  }

  /** The budget ran out: record it, cancel the job and finish it once no trial is open. */
  async expire(id: string): Promise<void> {
    const stored = this.deps.store.getJob(id);
    if (!stored) return;
    const job = this.settle(stored);
    const deadline = policyDeadline(job);
    if (deadline === null) return;
    if (Date.now() < deadline) return this.arm(job);
    if (!job.calibrationExpiredAt) {
      job.calibrationExpiredAt = nowIso();
      this.deps.store.putJob(job);
    }
    await this.deps.cancel(id);
    this.afterTrials(id);
  }

  /** Defer until the finishing Trial is no longer busy. Coalesce Run and report notifications. */
  deferAfterTrials(id: string): void {
    if (this.deps.stopped() || this.completions.has(id)) return;
    const handle = setImmediate(() => this.afterTrials(id));
    this.completions.set(id, () => clearImmediate(handle));
  }

  /** Live policy checks have a budget timer. Cancelled checks can outlive that timer. */
  onRun(id: string, running: boolean): void {
    if (
      this.timers.has(id) ||
      (!running && this.deps.store.trialJob(id)?.spec.calibration?.mode === "policy")
    )
      this.deferAfterTrials(id);
  }

  afterTrials(id: string): void {
    this.complete(id, 0);
  }

  private complete(id: string, retry: number): void {
    this.completions.get(id)?.();
    this.completions.delete(id);
    if (this.deps.stopped()) return;
    try {
      this.finish(id);
    } catch (error) {
      const delay = this.retryDelay(`calibration ${id}`, retry, error);
      const timer = setTimeout(() => this.complete(id, delay), delay).unref();
      this.completions.set(id, () => clearTimeout(timer));
    }
  }

  /** A calibration job's trials have all ended: rescore it once from saved evidence, then finish. */
  private finish(id: string): void {
    if (this.deps.store.hasOpenTrials(id)) return;
    const job = this.deps.store.getJob(id);
    const c = job?.spec.calibration;
    if (!job || !c) return;
    if (c.mode === "policy" && this.settle(job).calibrationExecutionEndedAt) return;
    if (job.reportDue || job.rescore?.state === "done") return;
    const done = (note?: string) => {
      const fresh = this.deps.store.getJob(id) ?? job;
      fresh.rescore = { state: "done", ...(note ? { note } : {}) };
      this.deps.store.putJob(fresh);
      this.settle(fresh);
    };
    const skip =
      job.rescore?.state === "started"
        ? (job.rescore.note ?? null)
        : !c.rescore
          ? "disabled"
          : job.state === "cancelled"
            ? "job cancelled"
            : job.capabilities?.rescore === "none"
              ? "the benchmark declares no rescore"
              : undefined;
    if (skip !== undefined) {
      done(skip ?? undefined);
      return;
    }
    try {
      const first = c.mode === "policy" ? this.deps.store.trials(id)[0]?.id : undefined;
      this.deps.store.tx(() => {
        job.rescore = { state: "started" };
        this.deps.store.putJob(job);
        const r = this.deps.rescore(id, first ? { trials: [first] } : {});
        if (!r.skipped.length) return;
        const fresh = this.deps.store.getJob(id) ?? job;
        fresh.rescore = {
          state: fresh.rescore?.state ?? "started",
          note: `${r.skipped.length} trial(s) not rescored: ${r.skipped[0]?.reason}`,
        };
        this.deps.store.putJob(fresh);
      });
    } catch (e) {
      if (!(e instanceof UserError) || e instanceof StorageUnavailable) throw e;
      done(`rescore refused: ${e.message}`);
    }
  }

  /**
   * Record when a policy check's execution ended, and end the job once its Runs are cleaned up.
   * Other jobs are returned unchanged.
   */
  settle(job: BenchJob): BenchJob {
    if (job.spec.calibration?.mode !== "policy") return job;
    const trials = this.deps.store.trials(job.id);
    const runs = ownedRuns(this.deps.runs, job, trials);
    const ended = calibrationExecutionEnd(job, trials, runs);
    if (!ended) return job;
    let changed = false;
    if (!job.calibrationExecutionEndedAt) {
      job.calibrationExecutionEndedAt = ended;
      job.rescore = { ...job.rescore, state: "done" };
      job.endedAt = null;
      const deadline =
        Date.parse(job.createdAt) + (job.spec.calibration.budgetMin as number) * 60_000;
      if (Date.parse(ended) > deadline && !job.calibrationExpiredAt)
        job.calibrationExpiredAt = ended;
      changed = true;
    }
    if (!job.endedAt && !this.deps.store.hasOpenTrials(job.id) && calibrationRunsClean(runs)) {
      job.endedAt = nowIso();
      changed = true;
    }
    if (changed) {
      this.deps.store.putJob(job);
      this.deps.store.afterCommit(() => this.disarm(job.id));
    }
    return job;
  }
}
