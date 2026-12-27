// The trial state machine (design §7): each Trial goes pending → solving → verifying → done, driven
// by changes of its Runs. Job-level operations (submit, cancel, rescore, consolidate) live in
// BenchService and reach trials only through the public methods here.

import {
  accessSync,
  appendFileSync,
  type BigIntStats,
  closeSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  rmdirSync,
  rmSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { setImmediate } from "node:timers/promises";
import type { AuthStore } from "../auth/index.ts";
import {
  checkedRecordDirectory,
  dataDirectoryIssue,
  ensureDataTree,
  type OrbitPaths,
} from "../config/paths.ts";
import {
  type AdapterSolveBatch,
  type AgentDefinition,
  type BenchJob,
  type Benchmark,
  fitRunName,
  isCliMethod,
  isTerminal,
  type Method,
  type Outcome,
  planRank,
  type Run,
  type RunSpecInput,
  type ScoreResult,
  type ServiceSpec,
  sampleIdentity,
  sampleLabel,
  type Trial,
  TrialVerification,
  trialRunIds,
} from "../contracts/index.ts";
import { metricValue, resolveMetrics } from "../contracts/metrics.ts";
import { LAUNCH_PARTS } from "../harness/identity.ts";
import { stagedDirectories } from "../lib/creation.ts";
import { isStorageFailure, NotFoundError, StorageUnavailable, UserError } from "../lib/errors.ts";
import { nowIso } from "../lib/ids.ts";
import { verifyInputs } from "../lib/input-pins.ts";
import { openPrivateAppend, readRegular } from "../lib/safe-fs.ts";
import { requireStateDisk, stateDiskCheck } from "../resources/disk.ts";
import type { RunService } from "../runs/service.ts";
import { type AgentFailure, loadRunAgentTranscript, runAgentFailure } from "../sessions/index.ts";
import type { Store } from "../store/index.ts";
import type { DatasetRegistry } from "../workspace/datasets.ts";
import { type CalibrationLifecycle, ownedRuns, policyDeadline } from "./calibration.ts";
import { classify, cleanupOf, shouldCheckAgentFailure, solveVerdict } from "./classify.ts";
import { benchGroup } from "./consolidate.ts";
import { pinEnvironment } from "./evidence/environment.ts";
import { type AdapterClient, AdapterError, type TrialInput } from "./library/adapter-client.ts";
import { trialInputs } from "./library/content.ts";
import { preparationBundle } from "./library/preparation-recipes.ts";
import { applyOverride } from "./library/resources.ts";
import { retainedSolveDigest, solveInputsDirectory, stageSolveInputs } from "./portable.ts";
import { toRunSpec } from "./run-spec.ts";

export interface TrialMachineDeps {
  store: Store;
  runs: RunService;
  datasets: DatasetRegistry;
  paths: OrbitPaths;
  auth?: AuthStore;
  log?: (msg: string) => void;
  calibrations: CalibrationLifecycle;
  /** Whether the bench service has stopped; then Run changes are ignored. */
  stopped: () => boolean;
  benchmark: (name: string) => Benchmark;
  adapter: (b: Benchmark) => AdapterClient;
  agentDef: (m: Method) => AgentDefinition;
  /** Append a report revision once a job's last trial has ended. */
  report: (jobId: string, pendingTrial?: string) => void;
}

function manualRescore(t: Trial): boolean {
  return t.history.length > 0 && !t.history.at(-1)?.automaticRetry;
}

function retryLimit(): number {
  const raw = process.env.ORBIT_BENCH_SCORER_RETRIES;
  return raw === "1" || raw === "2" ? Number(raw) : 0;
}

/** Verification could not be set up: keep the solve's issues and add why. */
function failed(solve: Run, issues: string[], issue: string): Outcome {
  const c = classify(solve, null, null, issues);
  return {
    ...c,
    evaluation: "invalid",
    issues: [...c.issues.filter((i) => i !== "verify not run"), issue],
  };
}

/**
 * Who verifies a solve, from its Run: the tag written at submission, else (Runs submitted before
 * the tag existed) what a reply without `verification` means.
 */
export function verificationOf(solve: Run): TrialVerification {
  const [by, environment] = (solve.spec.tags.verification ?? "").split(":");
  const parsed = TrialVerification.safeParse({ by, environment });
  if (parsed.success) return parsed.data;
  return { by: "orbit", environment: solve.spec.after ? "shared" : "separate" };
}

// The bundled SWE grader runs native tests in a fresh container. Both scripts must
// be covered by the job's input pins, checked before verify() and again at launch.
function localSweGrader(job: BenchJob, trial: Trial, spec: RunSpecInput): boolean {
  const b = job.benchmarkSnapshot;
  if (
    !b ||
    !job.benchmarkContent ||
    trial.verification?.by !== "orbit" ||
    trial.verification.environment !== "separate" ||
    b.passEnv.length ||
    Object.keys(b.env).length ||
    (spec.backend ?? "docker") !== "docker" ||
    spec.services?.length ||
    spec.hooks?.length ||
    spec.entrypoint ||
    spec.hostNetwork ||
    spec.agent ||
    spec.auth ||
    spec.command.length !== 3 ||
    spec.command[0] !== "python" ||
    spec.command[1] !== "/adapter/runtime.py" ||
    spec.command[2] !== "verify"
  )
    return false;
  let root: string;
  try {
    root = join(preparationBundle(), "examples/bench-adapters/swebench");
  } catch {
    return false;
  }
  const runtime = join(root, "runtime.py");
  const pins = job.benchmarkContent.shared;
  return (
    b.adapter === join(root, "adapter.py") &&
    pins.some((p) => p.path === b.adapter) &&
    pins.some((p) => p.path === runtime) &&
    Boolean(
      spec.mounts?.some(
        (m) => m.source === runtime && m.target === "/adapter/runtime.py" && m.mode === "ro",
      ),
    )
  );
}

function stagingKey(stat: BigIntStats): string {
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}

export class TrialMachine {
  private readonly deps: TrialMachineDeps;
  /** Trials being advanced, and those changed meanwhile (advanced once more afterwards). */
  private readonly busy = new Set<string>();
  private readonly again = new Set<string>();
  private readonly batchBusy = new Set<string>();
  private readonly temporaryStaging = new Map<string, string>();
  private cleanupReports?: Set<string>;
  private readonly sampleRanks = new WeakMap<BenchJob, ReadonlyMap<string, number>>();
  private readonly deferred = new Set<string>();
  private readonly pendingStops = new Set<string>();
  private readonly pendingChanges = new Map<string, { state: Run["state"]; jobId?: string }>();
  private retryTimer?: NodeJS.Timeout;
  /** Live Runs from before Run submission and Trial linkage became atomic. */
  private readonly liveAtStart = new Map<string, Map<string, string>>();
  /** A null claim means more than one Run matched the same frozen plan. */
  private readonly batchesAtStart = new Map<string, string | null>();

  constructor(deps: TrialMachineDeps) {
    this.deps = deps;
  }

  stop(): void {
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    this.deferred.clear();
    this.pendingStops.clear();
    this.pendingChanges.clear();
    this.temporaryStaging.clear();
  }

  /** Open Trials need a directory on restart. Only claim roots created by this process. */
  reserveStaging(id: string, reservation?: string): void {
    const { paths, store } = this.deps;
    if (!reservation) ensureDataTree(paths, "bench");
    const root = checkedRecordDirectory(paths, "bench", id);
    const existing = lstatSync(root, { bigint: true, throwIfNoEntry: false });
    if (!existing && !reservation) mkdirSync(root, { mode: 0o700 });
    const stat = existing ?? lstatSync(root, { bigint: true });
    if (!stat.isDirectory() || Number(stat.uid) !== process.getuid?.())
      throw new StorageUnavailable(`${root}: expected a directory owned by the current user`);
    if (reservation && reservation !== `${stat.dev}:${stat.ino}`)
      throw new StorageUnavailable(`${root}: staging directory changed`);
    if (existing && !reservation) {
      try {
        accessSync(root, constants.W_OK | constants.X_OK);
      } catch {
        throw new StorageUnavailable(`${root}: staging directory is not writable`);
      }
      return;
    }
    const key = stagingKey(stat);
    store.afterCommit(() => this.temporaryStaging.set(id, key));
  }

  /** A failed transition retries from its last committed Trial. Other Trials can still advance. */
  private defer(id: string): void {
    if (this.deps.stopped()) return;
    this.deferred.add(id);
    this.scheduleRetry();
  }

  private scheduleRetry(): void {
    this.retryTimer ??= setTimeout(async () => {
      const timer = this.retryTimer;
      // Reapply durable cancellations even while low free space blocks new submissions.
      if (this.pendingStops.size) await this.stopRuns([...this.pendingStops]);
      if (this.deps.stopped()) return;
      for (const [id, change] of [...this.pendingChanges])
        this.handleRun(id, change.state, change.jobId);
      const space = this.deferred.size ? await stateDiskCheck(this.deps.paths) : null;
      if (timer !== this.retryTimer) return;
      this.retryTimer = undefined;
      if (this.pendingStops.size || this.pendingChanges.size) this.scheduleRetry();
      if (this.deps.stopped() || !this.deferred.size) return;
      if (!space?.ok || dataDirectoryIssue(this.deps.paths)) return this.scheduleRetry();
      const ids = [...this.deferred];
      this.deferred.clear();
      this.advanceAll(ids);
    }, 3_000).unref();
  }

  /** Whether a trial is being advanced right now (job operations wait for it). */
  isBusy(id: string): boolean {
    return this.busy.has(id);
  }

  /** Remember active Runs before RunService schedules recovered work. */
  captureLiveRuns(): void {
    this.liveAtStart.clear();
    for (const { id, grp, job, phase, trial, batch } of this.deps.store.liveTrialRuns()) {
      if (!job || grp !== benchGroup(job)) continue;
      const runs = this.liveAtStart.get(job) ?? new Map<string, string>();
      const key = phase === "solve" && batch ? `batch:${batch}` : `${phase}:${trial}`;
      if (!runs.has(key)) runs.set(key, id);
      this.liveAtStart.set(job, runs);
    }
  }

  /** New shared solves link their members atomically. Scan for older claims once on recovery. */
  recover(): void {
    const ids: string[] = [];
    const plans = new Map<string, { group: string; digest: string }>();
    for (const { id, job, batch, digest } of this.deps.store.recoveryTrials()) {
      ids.push(id);
      if (batch && digest) plans.set(batch, { group: benchGroup(job), digest });
    }
    this.batchesAtStart.clear();
    const groups = new Set(Array.from(plans.values(), (plan) => plan.group));
    for (const { id, grp, batch, digest } of this.deps.store.batchRuns([...groups])) {
      const plan = plans.get(batch);
      if (plan?.group === grp && plan.digest === digest)
        this.batchesAtStart.set(batch, this.batchesAtStart.has(batch) ? null : id);
    }
    this.advanceAll(ids);
  }

  hasLiveRuns(jobId: string): boolean {
    return this.liveAtStart.has(jobId);
  }

  /** Advance trials one after another in the background (each may run adapter processes). */
  advanceAll(ids: string[]): void {
    void (async () => {
      let advanced = 0;
      for (const id of ids) {
        if (this.deps.stopped()) return;
        await this.advance(id);
        if (++advanced % 32 === 0) await setImmediate();
      }
    })();
  }

  onRun(run: Run): void {
    if (this.deps.stopped()) return;
    if (run.state === "queued" && run.stopRequested === "cancel") return;
    if (!("bench" in run.spec.tags) && !run.spec.group?.startsWith("bench-")) return;
    this.handleRun(run.id, run.state, run.spec.tags.job);
  }

  private handleRun(id: string, state: Run["state"], jobId?: string): void {
    this.pendingChanges.delete(id);
    try {
      // Active trials wait for an exit. A cancelled Job may still need to stop a live Run.
      const { store } = this.deps;
      const running = Boolean(jobId && store.jobState(jobId) === "running");
      if (!running || isTerminal(state))
        this.groupCleanupReports(() => {
          for (const trial of store.trialIdsByRun(id)) void this.advance(trial);
        });
      if (jobId) this.deps.calibrations.onRun(jobId, running);
    } catch (error) {
      if (!isStorageFailure(error)) {
        this.deps.log?.(`bench Run ${id}: ${(error as Error).message}`);
        return;
      }
      this.pendingChanges.set(id, { state, jobId });
      this.scheduleRetry();
    }
  }

  private async advance(id: string): Promise<void> {
    if (this.busy.has(id)) {
      this.again.add(id);
      return;
    }
    this.busy.add(id);
    try {
      do {
        this.again.delete(id);
        await this.step(id);
      } while (this.again.has(id) && !this.deps.stopped());
    } catch (e) {
      if (isStorageFailure(e)) return this.defer(id);
      this.deps.log?.(`bench trial ${id}: ${(e as Error).message}`);
    } finally {
      this.busy.delete(id);
    }
  }

  private context(job: BenchJob, t: Trial): { b: Benchmark; trial: TrialInput } {
    const method = job.spec.methods.find((m) => m.name === t.method);
    if (!method) throw new Error(`method ${t.method} not in job ${job.id}`);
    const plan = job.spec.samplePlan;
    if (t.sampleRef && plan && !this.sampleRanks.has(job))
      this.sampleRanks.set(job, planRank(plan));
    const rank = t.sampleRef ? this.sampleRanks.get(job)?.get(t.sampleRef) : undefined;
    const sample = rank === undefined ? undefined : plan?.items[rank];
    const binding = job.resolvedBindings?.[t.method];
    if (t.sampleRef && (!sample || sample.taskId !== t.task || !binding))
      throw new Error("trial sample reference or binding does not match its frozen job");
    ensureDataTree(this.deps.paths, "bench");
    return {
      b: job.benchmarkSnapshot ?? this.deps.benchmark(job.spec.benchmark),
      trial: {
        id: t.id,
        task: t.task,
        method,
        ...sampleIdentity(t),
        ...(t.sampleRef ? { sample, binding } : {}),
        ...(t.batch ? { batch: t.batch } : {}),
        options: job.spec.options,
        timeoutMin: job.spec.timeoutMin ?? job.resources?.[t.task]?.timeoutMin,
        resources: job.resources?.[t.task],
        staging: join(this.deps.paths.bench, job.id, t.id),
        hostNetwork: method.auth
          ? Boolean(this.deps.auth?.get(method.auth)?.profile.hostNetwork)
          : false,
      },
    };
  }

  private ref(run: Run) {
    // Keep scheduling hints and admission metadata out of adapter inputs.
    const { workload: _workload, ...spec } = run.spec;
    const { inferenceFree: _inferenceFree, ...record } = run;
    return { run: { ...record, spec }, output: this.deps.runs.dirs(run.id).output };
  }

  private verificationInputs(job: BenchJob, t: Trial, solve: Run) {
    const pins = trialInputs(job, t.task);
    if (!solve.remote) return pins;
    const digest = retainedSolveDigest(solve);
    if (!digest)
      throw new UserError(
        solve.remoteOutput && "error" in solve.remoteOutput
          ? solve.remoteOutput.error
          : "missing remote solve output",
      );
    return [...(pins ?? []), { path: this.deps.runs.dirs(solve.id).output, digest }];
  }

  /** Leave open trials for recovery if shutdown interrupts an adapter or preflight. */
  private requireRunning(): void {
    if (this.deps.stopped()) throw new UserError("bench stopped before Run submission");
  }

  private async submitRun(
    job: BenchJob,
    t: Trial,
    phase: "solve" | "verify",
    spec: RunSpecInput,
    onAccepted: (run: Run) => undefined,
    verification?: TrialVerification,
  ) {
    this.requireRunning();
    if (job.spec.calibration?.mode === "policy") {
      const deadline = policyDeadline(this.deps.store.trialJob(job.id) ?? job);
      const cancelled = this.cancelled(job.id, t);
      const expired = deadline !== null && Date.now() >= deadline;
      if (expired) await this.deps.calibrations.expire(job.id);
      if (cancelled || expired)
        throw new UserError("policy integration check stopped before Run submission");
    }
    const sample = t.sampleRef || (job.spec.seeds ?? 1) > 1 ? ` #${sampleLabel(t)}` : "";
    const submitted = this.deps.runs.submit(
      {
        ...spec,
        ...(job.spec.workload && { workload: job.spec.workload }),
        ...(phase === "solve" && job.spec.checkpoint ? { checkpoint: job.spec.checkpoint } : {}),
        resources: {
          ...spec.resources,
          node: spec.solveInputs ? undefined : this.deps.runs.nodeName,
        },
        name: fitRunName(t.task, ` · ${t.method}${sample} · ${phase}`),
        group: benchGroup(job.id),
        tags: {
          ...spec.tags,
          bench: job.spec.benchmark,
          job: job.id,
          trial: t.id,
          ...(t.sampleRef ? { execution_trial: t.id } : {}),
          ...(t.batch && phase === "solve"
            ? {
                execution_batch: t.batch.plan.id,
                batch_attempt: t.batch.plan.attemptId,
                batch_size: String(t.batch.plan.members.length),
              }
            : {}),
          // Who verifies, so a solve adopted after a restart keeps it (see verificationOf).
          ...(verification
            ? { verification: `${verification.by}:${verification.environment}` }
            : {}),
          phase,
        },
        params: {
          task: t.task,
          method: t.method,
          ...(t.sampleRef ? { sampleRef: t.sampleRef } : { seed: String(t.seed) }),
          phase,
          ...(t.batch && phase === "solve" ? { batchDigest: t.batch.plan.digest } : {}),
        },
      },
      {
        inferenceFree: phase === "verify" && localSweGrader(job, t, spec),
        onAccepted: (run) => {
          this.requireRunning();
          // Preflight is asynchronous. A concurrent cancellation can still veto admission.
          if (
            this.cancelled(job.id, t) &&
            !(phase === "verify" && t.batch && job.spec.calibration?.mode !== "policy")
          )
            throw new UserError("job cancelled before Run submission");
          run.folder = this.deps.store.jobFolder(job.id) ?? job.folder;
          onAccepted(run);
        },
      },
    );
    return submitted.catch((error) => {
      if (this.deps.stopped()) throw error;
      // An after-commit observer can fail after both writes are durable.
      const current = this.deps.store.getTrial(t.id);
      const id = phase === "solve" ? current?.solveRunId : current?.verifyRunId;
      const committed = id && this.deps.runs.get(id);
      if (!committed) throw error;
      this.deps.log?.(`bench trial ${t.id}: Run ${id} committed before error: ${String(error)}`);
      return committed;
    });
  }

  /** Observe a new evaluation only once cleanup is confirmed. Only the last trial can publish. */
  private saveOutcome(t: Trial): boolean {
    const { store, runs } = this.deps;
    store.putTrial(t);
    const { observeEvaluation } = runs;
    const { solveRunId, outcome } = t;
    if (
      observeEvaluation &&
      solveRunId &&
      !t.history.length &&
      !t.source &&
      !t.priorAttempts?.length &&
      outcome?.cleanup === "done" &&
      (outcome.execution === "succeeded" || outcome.execution === "failed") &&
      outcome.evaluation !== "unknown"
    ) {
      const state = store.jobState(t.jobId);
      if (state && state !== "cancelled") {
        const valid = outcome.evaluation === "valid";
        store.afterCommit(() => observeEvaluation(solveRunId, valid));
      }
    }
    return !store.hasOpenTrials(t.jobId);
  }

  private finish(t: Trial, outcome: Outcome): void {
    t.state = "done";
    t.outcome = outcome;
    t.endedAt = nowIso();
    const { store } = this.deps;
    store.tx(() => {
      const last = this.saveOutcome(t);
      store.afterCommit(() => this.cleanupStaging(t, last));
      if (!last) return;
      const job = store.getJob(t.jobId);
      if (!job) return;
      const reason =
        job.state === "running"
          ? "finished"
          : manualRescore(t)
            ? "rescore"
            : job.state === "cancelled"
              ? "cancelled"
              : "finished";
      if (job.state === "running") {
        job.state = "done";
        job.endedAt = t.endedAt;
      }
      job.reportDue = { reason };
      store.putJob(job);
      // End the execution budget on the last verdict, even if publication still awaits cleanup.
      if (job.spec.calibration?.mode === "policy") this.deps.calibrations.settle(job);
      store.afterCommit(() =>
        this.deps.report(job.id, outcome.cleanup === "pending" ? t.id : undefined),
      );
    });
  }

  private cleanupStaging(t: Trial, last: boolean): void {
    const key = this.temporaryStaging.get(t.jobId);
    if (last) this.temporaryStaging.delete(t.jobId);
    try {
      const staging = checkedRecordDirectory(this.deps.paths, "bench", t.jobId, t.id);
      const root = dirname(staging);
      if (key) {
        const stat = lstatSync(root, { bigint: true, throwIfNoEntry: false });
        if (!stat || stagingKey(stat) !== key) return;
      }
      rmSync(staging, { recursive: true, force: true });
      rmSync(solveInputsDirectory(staging), { recursive: true, force: true });
      if (!last || !key || this.deps.store.hasOpenTrials(t.jobId)) return;
      try {
        rmdirSync(root);
      } catch (error) {
        const { code } = error as NodeJS.ErrnoException;
        if (code !== "ENOENT" && code !== "ENOTEMPTY" && code !== "EEXIST") throw error;
      }
    } catch (e) {
      this.deps.log?.(`bench trial ${t.id}: staging cleanup: ${(e as Error).message}`);
    }
  }

  /**
   * Whether the job was cancelled under this trial. A rescore runs after the job has ended, so a
   * trial being rescored is never affected by an earlier cancel.
   */
  private cancelled(jobId: string, t: Trial): boolean {
    if (this.deps.store.jobState(jobId) !== "cancelled") return false;
    if (!manualRescore(t)) return true;
    const job = this.deps.store.trialJob(jobId);
    return job?.spec.calibration?.mode === "policy" && !job.calibrationExecutionEndedAt;
  }

  /**
   * Runs a cancelled job must stop: policy checks stop everything they own; ordinary jobs stop
   * their active Runs, including unlinked legacy submissions. Explicit later rescores and
   * verification of completed batch evidence are allowed on cancelled jobs.
   */
  stopPlan(job: BenchJob) {
    const { store, runs } = this.deps;
    const policy = job.spec.calibration?.mode === "policy";
    const trials = policy ? store.trials(job.id) : store.openTrials(job.id);
    const pending = trials.filter((t) => t.state !== "done").map((t) => t.id);
    if (policy) {
      const targets = job.calibrationExecutionEndedAt
        ? []
        : Array.from(ownedRuns(runs, job, trials).values()).flatMap((run) =>
            run && !isTerminal(run.state) && run.stopRequested !== "cancel" ? [run.id] : [],
          );
      return { pending, targets };
    }
    const active = new Set<string>();
    for (const t of trials) {
      if (manualRescore(t)) continue;
      if (t.state === "solving" && t.solveRunId) active.add(t.solveRunId);
      if (t.state === "verifying" && !t.batch && t.verifyRunId) active.add(t.verifyRunId);
    }
    for (const run of store.liveTrialRuns({ group: benchGroup(job.id), job: job.id })) {
      if (run.stop === "cancel") continue;
      if (run.phase === "solve") active.add(run.id);
      if (run.phase === "verify" && run.trial) {
        const t = store.getTrial(run.trial);
        if (t?.jobId === job.id && !t.batch && !manualRescore(t)) active.add(run.id);
      }
    }
    return { pending, targets: [...active] };
  }

  async stopRuns(ids: string[]): Promise<void> {
    let stopped = 0;
    for (const runId of ids) {
      if (this.deps.stopped()) return;
      await this.stopRun(runId);
      if (++stopped % 32 === 0) await setImmediate();
    }
  }

  private async stopRun(id: string): Promise<void> {
    try {
      await this.deps.runs.cancel(id);
      this.pendingStops.delete(id);
    } catch (error) {
      if (this.deps.stopped() || error instanceof NotFoundError) {
        this.pendingStops.delete(id);
        return;
      }
      // A committed stop excludes this Run from scheduling. Only cancellation can finish it.
      if (!this.pendingStops.has(id) && !isStorageFailure(error))
        this.deps.log?.(`bench Run ${id}: cancellation could not be confirmed, retrying`);
      this.pendingStops.add(id);
      this.scheduleRetry();
    }
  }

  /**
   * Adopt an unlinked legacy Run once. Never reuse a previous scoring of the same solve.
   */
  private claimedRun(job: BenchJob, t: Trial, phase: "solve" | "verify"): Run | null {
    const batch = phase === "solve" ? t.batch?.plan : undefined;
    const key = batch ? `batch:${batch.id}` : `${phase}:${t.id}`;
    const id = this.liveAtStart.get(job.id)?.get(key);
    if (!id || trialRunIds(t).includes(id)) return null;
    const run = this.deps.runs.get(id);
    return batch && run?.spec.params.batchDigest !== batch.digest ? null : run;
  }

  /** A job cancelled while a run was being submitted: cancel that run too. */
  private async cancelIfJobCancelled(jobId: string, t: Trial, runId: string): Promise<void> {
    if (!this.cancelled(jobId, t)) return;
    if (
      t.batch &&
      runId === t.verifyRunId &&
      this.deps.store.trialJob(jobId)?.spec.calibration?.mode !== "policy"
    )
      return;
    const run = this.deps.store.getRun(runId);
    if (run && !isTerminal(run.state) && run.stopRequested !== "cancel") await this.stopRun(runId);
  }

  /** Why the Agent in a solve run could not work (credentials, quota, model endpoint), or null. */
  agentFailure(solve: Run): Promise<AgentFailure | null> {
    if (!shouldCheckAgentFailure(solve)) return Promise.resolve(null);
    const dirs = this.deps.runs.dirs(solve.id);
    const redactor = this.deps.runs.redactor(solve);
    const launcher =
      solve.spec.auth && (solve.exitCode === 126 || solve.exitCode === 127)
        ? solve.spec.command?.[0]
        : undefined;
    return runAgentFailure(
      dirs.agent,
      dirs.log,
      (text) => redactor.apply(text),
      launcher,
      solve.transcript,
    ).catch(() => null);
  }

  private skipped(t: Trial, evaluation: Outcome["evaluation"], issue: string, run?: Run): void {
    this.finish(t, {
      execution: "skipped",
      evaluation,
      score: null,
      maxScore: 1,
      issues: [...t.issues, issue],
      cleanup: run ? cleanupOf(run) : "done",
      review: null,
    });
  }

  recoverCleanup(): void {
    this.groupCleanupReports(() => {
      for (const t of this.deps.store.pendingTrialCleanup()) {
        if (this.reconcileCleanup(t))
          this.deps.log?.(`bench trial ${t.id}: repaired outcome cleanup`);
      }
    });
  }

  /** A shared Run can repair many Trials synchronously. Publish once per Job for this change. */
  private groupCleanupReports(repair: () => void): void {
    if (this.cleanupReports) {
      repair();
      return;
    }
    const jobs = new Set<string>();
    this.cleanupReports = jobs;
    try {
      repair();
    } finally {
      this.cleanupReports = undefined;
      for (const id of jobs) this.deps.report(id);
    }
  }

  reconcileCleanup(t: Trial): boolean {
    if (t.state !== "done" || !t.outcome || t.outcome.cleanup === "done") return false;
    // Archived verifiers retain their own status. Only the adopted pair gates this revision.
    const runs = [t.solveRunId, t.verifyRunId]
      .filter((id): id is string => !!id)
      .map((id) => this.deps.runs.get(id));
    const cleanup = runs.includes(null) ? "failed" : cleanupOf(...runs);
    if (cleanup === "pending" || cleanup === t.outcome.cleanup) return false;
    t.outcome.cleanup = cleanup;
    const { store } = this.deps;
    store.tx(() => {
      if (!this.saveOutcome(t) || this.cleanupReports?.has(t.jobId)) return;
      if (!store.hasDueReport(t.jobId)) {
        const job = store.getJob(t.jobId);
        if (!job) return;
        job.reportDue = { reason: "backfill" };
        store.putJob(job);
      }
      store.afterCommit(() => {
        if (this.cleanupReports) this.cleanupReports.add(t.jobId);
        else this.deps.report(t.jobId);
      });
    });
    return true;
  }

  private async step(id: string): Promise<void> {
    this.deferred.delete(id);
    const t = this.deps.store.getTrial(id);
    if (!t) return;
    if (t.state === "done") {
      if (t.outcome?.cleanup !== "done" && this.deps.store.hasJob(t.jobId))
        this.reconcileCleanup(t);
      return;
    }
    const job = this.deps.store.trialJob(t.jobId);
    if (!job) return;
    if (dataDirectoryIssue(this.deps.paths) && !this.cancelled(job.id, t)) return this.defer(id);
    if (t.state === "pending") return this.stepPending(job, t);
    const solve = t.solveRunId ? this.deps.runs.get(t.solveRunId) : null;
    if (!solve) return this.skipped(t, "unknown", "solve run missing");
    if (t.state === "solving") return this.stepSolving(job, t, solve);
    return this.stepVerifying(job, t, solve);
  }

  private async stepPending(job: BenchJob, t: Trial): Promise<void> {
    if (job.state === "cancelled") {
      const claimed = this.claimedRun(job, t, "solve");
      if (!claimed) return this.skipped(t, "unknown", "job cancelled");
      if (!isTerminal(claimed.state) && claimed.stopRequested !== "cancel")
        await this.stopRun(claimed.id);
      t.solveRunId = claimed.id;
      return this.skipped(t, "unknown", "job cancelled", this.deps.runs.get(claimed.id) ?? claimed);
    }
    if (t.batch) return this.stepBatchPending(job, t);
    const claimed = this.claimedRun(job, t, "solve");
    if (claimed) {
      // Submitted before a restart, linkage not yet written: adopt it instead of solving twice.
      t.solveRunId = claimed.id;
      t.verification = verificationOf(claimed);
      t.state = "solving";
      this.deps.store.putTrial(t);
      this.again.add(t.id);
      return;
    }
    try {
      using scope = new DisposableStack();
      const staging = stagedDirectories(scope);
      const { spec, issues, verification } = await this.solveSpec(job, t, staging.reserve);
      t.issues.push(...issues);
      const run = await this.submitRun(
        job,
        t,
        "solve",
        spec,
        (solve) => {
          this.deps.store.putTrial({ ...t, solveRunId: solve.id, verification, state: "solving" });
          this.deps.store.afterCommit(staging.keep);
        },
        verification,
      );
      await this.cancelIfJobCancelled(job.id, t, run.id);
    } catch (e) {
      if (this.deps.stopped()) return;
      if (this.cancelled(job.id, t)) return this.skipped(t, "unknown", "job cancelled");
      if (isStorageFailure(e) || dataDirectoryIssue(this.deps.paths)) return this.defer(t.id);
      return this.skipped(t, "invalid", `solve rejected: ${(e as Error).message}`);
    }
  }

  private async solveSpec(
    job: BenchJob,
    t: Trial,
    onStaged: (directory: string) => void,
    batch?: AdapterSolveBatch,
  ) {
    await requireStateDisk(this.deps.paths);
    this.requireRunning();
    const { b, trial } = this.context(job, t);
    const inputs = trialInputs(job, ...(batch?.trials.map((item) => item.task) ?? [t.task]));
    await verifyInputs(inputs);
    this.requireRunning();
    const response = await this.deps.adapter(b).solve(trial, batch);
    this.requireRunning();
    const reply = { ...response, spec: structuredClone(response.spec) };
    if (trial.method.agent === "policy") {
      const definition = trial.method.policySnapshot;
      if (!definition) throw new Error("missing frozen policy definition");
      const services = (reply.spec.services ?? []) as ServiceSpec[];
      if (services.some((service) => service.name === "policy" || service.role === "policy"))
        throw new Error("the benchmark adapter may not define the independent policy service");
      const service = {
        ...structuredClone(definition.service),
        name: "policy",
        ...(definition.service.gpusOf ? {} : { role: "policy" as const }),
      };
      if (definition.weights) {
        const source = this.deps.datasets.path(definition.weights.dataset);
        if (!source)
          throw new Error(`policy dataset not registered: ${definition.weights.dataset}`);
        service.binds.push({ source, target: definition.weights.target, mode: "ro" });
      }
      reply.spec.services = [...services, service];
      reply.spec.dependsOn = [
        ...new Set([...((reply.spec.dependsOn ?? []) as string[]), "policy"]),
      ];
    }

    // A runner applies the time budget (trial.timeoutMin) to its own agent phase and sets the Run's
    // limit to cover setup and verification too; the budget must not replace that limit.
    const runnerVerified = reply.verification?.by === "runner";
    const override = job.resources?.[t.task];
    const spec = applyOverride(
      toRunSpec(
        reply.spec,
        reply.spec.agentTask && isCliMethod(trial.method)
          ? { ...trial.method, model: job.revisions[t.method]?.basis.model ?? trial.method.model }
          : trial.method,
        b,
        "solve",
        () => this.deps.agentDef(trial.method),
        {
          staging: trial.staging,
          expectedBundleDigest: job.revisions[trial.method.name]?.basis.bundleDigest,
          identity: trial,
          prompt: job.spec.taskPrompts?.[t.task],
          onStaged,
        },
      ),
      runnerVerified
        ? { ...override, timeoutMin: undefined }
        : batch && override?.timeoutMin
          ? { ...override, timeoutMin: override.timeoutMin * batch.trials.length }
          : override,
      runnerVerified || job.spec.timeoutMin === undefined
        ? undefined
        : job.spec.timeoutMin * (batch?.trials.length ?? 1),
    );
    if (inputs) spec.inputPins = inputs;
    // A trusted process runner resolves verifier templates itself. Its Agent gets a separate handoff.
    if (runnerVerified && spec.backend === "process" && b.passEnv.length) {
      if (
        trial.method.agent === "external" ||
        (reply.spec.agentTask && !reply.spec.agentTask.wrapper?.length)
      )
        throw new Error("a verifier environment needs a process runner separate from the Agent");
      spec.passEnv = b.passEnv;
    }
    // Dependencies identified at submission must still be what starts (checked again at launch).
    const parts = job.revisions[trial.method.name]?.identity?.parts ?? {};
    for (const m of spec.mounts ?? []) {
      const digest = parts[`mount:${m.target}`];
      if (digest && m.source && m.mode === "ro") m.digest = digest;
    }
    if (spec.auth) {
      const pin = Object.fromEntries(
        LAUNCH_PARTS.flatMap((part) => (parts[part] ? [[part, parts[part] as string]] : [])),
      );
      if (Object.keys(pin).length) spec.agentPin = pin;
    }
    if (batch && (spec.after || reply.verification))
      throw new Error("shared solves require independent verification by Orbit");
    if (reply.verification && spec.after)
      throw new Error("a solve verified by its runner cannot also define an after phase");
    const verification: TrialVerification = reply.verification ?? {
      by: "orbit",
      environment: spec.after ? "shared" : "separate",
    };
    if (
      this.deps.runs.hasWorkers &&
      !job.spec.checkpoint &&
      !batch &&
      verification.by === "orbit" &&
      verification.environment === "separate"
    )
      spec.solveInputs = await stageSolveInputs(spec, trial.staging, b.adapter);
    return { spec, issues: reply.issues, verification };
  }

  private async stepBatchPending(job: BenchJob, t: Trial): Promise<void> {
    const plan = t.batch?.plan;
    if (!plan || this.batchBusy.has(plan.id)) return;
    this.batchBusy.add(plan.id);
    try {
      const members = plan.members.map((member) => this.deps.store.getTrial(member.trialId));
      if (members.some((member) => !member || member.batch?.plan.digest !== plan.digest))
        throw new Error("fixed batch membership differs from its frozen plan");
      const trials = members as Trial[];
      const existing = this.batchesAtStart.get(plan.id);
      if (existing === null) throw new Error("multiple runs claim one fixed batch attempt");
      const bind = (solve: Run, issues: string[]) => {
        for (const member of trials) {
          const fresh = this.deps.store.getTrial(member.id) as Trial;
          fresh.solveRunId = solve.id;
          fresh.verification = { by: "orbit", environment: "separate" };
          if (fresh.state === "pending") fresh.state = "solving";
          if (fresh.state === "done" && fresh.outcome) fresh.outcome.cleanup = cleanupOf(solve);
          fresh.issues = [...new Set([...fresh.issues, ...issues])];
          this.deps.store.putTrial(fresh);
        }
      };
      let run: Run;
      if (existing) {
        const previous = this.deps.runs.get(existing);
        if (!previous || previous.spec.params.batchDigest !== plan.digest)
          throw new Error("recovered fixed batch attempt changed before binding");
        this.deps.store.tx(() => bind(previous, []));
        this.batchesAtStart.delete(plan.id);
        run = previous;
      } else {
        const first = trials[0] as Trial;
        using scope = new DisposableStack();
        const staging = stagedDirectories(scope);
        const reply = await this.solveSpec(job, first, staging.reserve, {
          plan,
          trials: trials.map((member) => this.context(job, member).trial),
        });
        if (this.deps.stopped()) return;
        if (this.deps.store.jobState(job.id) === "cancelled") return;
        run = await this.submitRun(
          job,
          first,
          "solve",
          reply.spec,
          (solve) => {
            bind(solve, reply.issues);
            this.deps.store.afterCommit(staging.keep);
          },
          reply.verification,
        );
      }
      await this.cancelIfJobCancelled(job.id, t, run.id);
      this.advanceAll(trials.map((member) => member.id));
    } catch (e) {
      if (this.deps.stopped()) return;
      if (isStorageFailure(e) || dataDirectoryIssue(this.deps.paths)) return this.defer(t.id);
      for (const member of this.deps.store.pendingBatchTrials(job.id, plan.id))
        this.skipped(
          member,
          this.cancelled(job.id, member) ? "unknown" : "invalid",
          `batch solve rejected: ${(e as Error).message}`,
        );
    } finally {
      this.batchBusy.delete(plan.id);
    }
  }

  hasEpisodeEvidence(t: Trial, solve: Run): boolean {
    const member = t.batch?.plan.members[t.batch.index];
    return Boolean(
      member &&
        existsSync(
          join(
            this.deps.runs.dirs(solve.id).output,
            "episodes",
            member.episodeId,
            "evidence-manifest.json",
          ),
        ),
    );
  }

  private batchEpisodeNotStarted(t: Trial, solve: Run): boolean {
    if (!t.batch) return false;
    const { plan, index } = t.batch;
    try {
      const file = join(this.deps.runs.dirs(solve.id).output, "batch-result.json");
      const receipt = JSON.parse(readRegular(file, 4096));
      // Progress writes can still report not_started for the next episode when a Run is killed.
      // Only the final write includes the cancellation flag.
      return (
        receipt?.planDigest === plan.digest &&
        typeof receipt.cancelled === "boolean" &&
        Array.isArray(receipt.states) &&
        receipt.states.length === plan.members.length &&
        receipt.states[index] === "not_started"
      );
    } catch {
      return false;
    }
  }

  private async stepSolving(job: BenchJob, t: Trial, solve: Run): Promise<void> {
    if (!isTerminal(solve.state)) return this.cancelIfJobCancelled(job.id, t, solve.id);
    if (
      solve.remote &&
      solve.recordSync === "pending" &&
      solve.cleanup !== "failed" &&
      solveVerdict(solve).verify &&
      !this.cancelled(job.id, t)
    )
      return;
    if (t.batch && solve.cleanup === "pending") return;
    if (job.spec.calibration?.mode === "policy" && this.cancelled(job.id, t)) {
      const outcome = classify(solve, null, null, t.issues);
      outcome.evaluation = "unknown";
      outcome.score = null;
      outcome.issues.push(
        job.calibrationExpiredAt
          ? "policy calibration budget exhausted"
          : "policy integration check cancelled",
      );
      return this.finish(t, outcome);
    }
    const claimed = this.claimedRun(job, t, "verify");
    if (claimed) {
      this.deps.store.putTrial({ ...t, verifyRunId: claimed.id, state: "verifying" });
      this.again.add(t.id);
      return;
    }
    const batchEvidence = this.hasEpisodeEvidence(t, solve);
    if (!batchEvidence && this.batchEpisodeNotStarted(t, solve))
      return this.skipped(t, "unknown", "shared batch stopped before this episode started", solve);
    const sv = solveVerdict(solve);
    // An Agent that could not reach or use its model left nothing worth verifying; an explicit
    // rescore (history kept) verifies anyway, and an after phase has already verified.
    const runner = t.verification?.by === "runner";
    const agent = t.history.length === 0 && !runner ? await this.agentFailure(solve) : null;
    if (agent && !solve.spec.after)
      return this.finish(t, classify(solve, null, null, t.issues, agent));
    const withoutVerify = () => {
      const outcome = classify(solve, null, null, t.issues);
      if (sv.verify) {
        outcome.evaluation = "unknown";
        outcome.issues.push("job cancelled before verification");
      }
      return this.finish(t, outcome);
    };
    if ((!sv.verify || this.cancelled(job.id, t)) && !batchEvidence) return withoutVerify();
    // The verifier ran in the solve container (its after phase) or inside the upstream runner:
    // score from the solve run.
    if (solve.spec.after || runner) return this.score(job, t, solve, solve);
    if (!(await stateDiskCheck(this.deps.paths)).ok) return this.defer(t.id);
    if (this.deps.stopped()) return;
    let spec: RunSpecInput;
    try {
      const { b, trial } = this.context(job, t);
      const pins = this.verificationInputs(job, t, solve);
      await verifyInputs(pins);
      if (this.deps.stopped()) return;
      const reply = await this.deps.adapter(b).verify(trial, this.ref(solve));
      if (this.deps.stopped()) return;
      spec = toRunSpec(reply.spec, trial.method, b, "verify", () =>
        this.deps.agentDef(trial.method),
      );
      if (pins) spec.inputPins = pins;
      // A rescore asks again; the same solve output yields the same issues.
      t.issues = [...new Set([...t.issues, ...reply.issues])];
    } catch (e) {
      if (this.deps.stopped()) return;
      if (isStorageFailure(e) || dataDirectoryIssue(this.deps.paths)) return this.defer(t.id);
      const outcome = failed(solve, t.issues, `verify spec: ${(e as Error).message}`);
      if (solve.remote && !(e instanceof AdapterError)) outcome.failure = "infra";
      return this.finish(t, outcome);
    }
    try {
      const run = await this.submitRun(job, t, "verify", spec, (verify) => {
        this.deps.store.putTrial({ ...t, verifyRunId: verify.id, state: "verifying" });
      });
      await this.cancelIfJobCancelled(job.id, { ...t, verifyRunId: run.id }, run.id);
    } catch (e) {
      if (this.deps.stopped()) return;
      if (this.cancelled(job.id, t) && !batchEvidence) return withoutVerify();
      if (isStorageFailure(e) || dataDirectoryIssue(this.deps.paths)) return this.defer(t.id);
      return this.finish(t, failed(solve, t.issues, `verify rejected: ${(e as Error).message}`));
    }
  }

  private async stepVerifying(job: BenchJob, t: Trial, solve: Run): Promise<void> {
    // verifying
    const verify = t.verifyRunId ? this.deps.runs.get(t.verifyRunId) : null;
    if (!verify)
      return this.finish(t, classify(solve, null, null, [...t.issues, "verify run missing"]));
    if (!isTerminal(verify.state)) return this.cancelIfJobCancelled(job.id, t, verify.id);
    return this.score(job, t, solve, verify);
  }

  /** Score a trial whose verification has ended; `verify` is the solve run for an after phase. */
  private async score(job: BenchJob, t: Trial, solve: Run, verify: Run): Promise<void> {
    const budget = retryLimit();
    const retryable =
      budget > 0 &&
      job.state === "running" &&
      !job.spec.calibration &&
      !t.batch &&
      !manualRescore(t) &&
      solve.state === "succeeded" &&
      (t.verification?.by === "runner" || verify.id !== solve.id) &&
      t.history.length + (t.priorAttempts?.length ?? 0) < budget;
    // A retry can reuse a trial workspace only after both Run leases are gone.
    if (retryable && cleanupOf(solve, verify) === "pending") return;
    const inline = verify.id === solve.id;
    const runner = inline && t.verification?.by === "runner";
    const ran = runner
      ? solve.startedAt !== null && (solve.state === "succeeded" || solve.state === "failed")
      : inline
        ? solve.after?.state === "succeeded" || solve.after?.state === "failed"
        : verify.startedAt && verify.state !== "cancelled" && verify.state !== "lost";
    let score: ScoreResult | null = null;
    if (ran) {
      try {
        const { b, trial } = this.context(job, t);
        await verifyInputs(this.verificationInputs(job, t, solve));
        score = await this.deps.adapter(b).score(trial, this.ref(solve), this.ref(verify));
        if (dataDirectoryIssue(this.deps.paths)) return this.defer(t.id);
      } catch (e) {
        if (isStorageFailure(e) || dataDirectoryIssue(this.deps.paths)) return this.defer(t.id);
        const message = (e as Error).message;
        // A failing adapter is the benchmark's scorer; anything else is Orbit's own fault.
        const own = !(e instanceof AdapterError);
        if (own) this.deps.log?.(`bench trial ${t.id}: scoring: ${(e as Error).stack ?? message}`);
        score = {
          score: null,
          maxScore: 1,
          issues: [own ? `score: Orbit error: ${message}` : `score: ${message}`],
          invalid: true,
          ...(own ? { failure: "infra" as const } : {}),
        };
      }
    }
    if (score) {
      const dirs = this.deps.runs.dirs(solve.id);
      const transcript = await loadRunAgentTranscript(dirs.agent, solve.transcript).catch(
        () => null,
      );
      const messages = transcript?.messages ?? [];
      const mcpTools = [
        ...new Set(
          messages
            .filter(
              (message) => message.kind === "tool_call" && /^mcp[_.]/.test(message.name ?? ""),
            )
            .map((message) => message.name as string),
        ),
      ];
      if (mcpTools.length) {
        score.review ??= { files: [], items: [], details: {} };
        score.review.details = { ...score.review.details, mcpToolsUsed: mcpTools.join(", ") };
      }
    }
    // A runner that started an Orbit-prepared Agent returns its home, so the same check applies.
    const agent = await this.agentFailure(solve);
    const outcome = classify(solve, verify, score, t.issues, agent, {
      independentEpisode: Boolean(t.batch),
      runner,
    });
    if (outcome.review?.files.length)
      await pinEnvironment(
        outcome,
        this.deps.runs.dirs(solve.id).output,
        this.deps.runs.dirs(verify.id).output,
      );
    if (
      retryable &&
      outcome.evaluation === "invalid" &&
      outcome.failure === "scorer_error" &&
      outcome.cleanup === "done" &&
      this.deps.store.jobState(job.id) === "running"
    ) {
      if (runner) {
        // Runner-owned verification lost its environment. Keep the entire attempt.
        t.priorAttempts = [
          ...(t.priorAttempts ?? []),
          {
            solveRunId: solve.id,
            verifyRunId: null,
            verification: t.verification,
            outcome,
            history: t.history,
          },
        ];
        t.solveRunId = null;
        delete t.verification;
        t.history = [];
        t.issues = [];
        t.state = "pending";
      } else {
        t.history.push({
          automaticRetry: true,
          verifyRunId: verify.id,
          outcome,
          endedAt: nowIso(),
        });
        t.verifyRunId = null;
        t.state = "solving";
      }
      this.deps.store.putTrial(t);
      this.again.add(t.id);
    } else {
      this.finish(t, outcome);
    }
    // A rolled-back verdict must not leave a score in the Run's metric history.
    this.recordMetrics(job, verify, outcome);
  }

  /**
   * The trial's metric values as one line of the verify run's metrics (`bench/<name>`), so the run
   * page and run comparison show them like any other run's metrics.
   */
  private recordMetrics(job: BenchJob, verify: Run, o: Outcome): void {
    const line: Record<string, number> = {};
    for (const m of resolveMetrics(job.metrics)) {
      const v = metricValue(o, m.name);
      if (v !== null) line[`bench/${m.name}`] = v;
    }
    if (Object.keys(line).length === 0) return;
    try {
      checkedRecordDirectory(this.deps.paths, "runs", verify.id, "orbit");
      const { fd } = openPrivateAppend(this.deps.runs.dirs(verify.id).metrics);
      try {
        appendFileSync(fd, `${JSON.stringify(line)}\n`);
      } finally {
        closeSync(fd);
      }
    } catch (e) {
      this.deps.log?.(`bench trial metrics of ${verify.id}: ${(e as Error).message}`);
    }
  }
}
