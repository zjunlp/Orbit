// The trial state machine (design §7): each Trial goes pending → solving → verifying → done, driven
// by changes of its Runs. Job-level operations (submit, cancel, rescore, consolidate) live in
// BenchService and reach trials only through the public methods here.

import { appendFileSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { AuthStore } from "../auth/index.ts";
import { ensurePrivateDir, type OrbitPaths } from "../config/paths.ts";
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
  type Run,
  type RunSpecInput,
  RunState,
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
import { UserError } from "../lib/errors.ts";
import { nowIso } from "../lib/ids.ts";
import { verifyInputs } from "../lib/input-pins.ts";
import { readRegular } from "../lib/safe-fs.ts";
import type { RunService } from "../runs/service.ts";
import { type AgentFailure, loadRunAgentTranscript, runAgentFailure } from "../sessions/index.ts";
import type { Store } from "../store/index.ts";
import { DatasetRegistry } from "../workspace/datasets.ts";
import { type CalibrationLifecycle, ownedRuns, policyDeadline } from "./calibration.ts";
import { classify, cleanupOf, shouldCheckAgentFailure, solveVerdict } from "./classify.ts";
import { benchGroup } from "./consolidate.ts";
import { pinEnvironment } from "./evidence/environment.ts";
import { type AdapterClient, AdapterError, type TrialInput } from "./library/adapter-client.ts";
import { trialInputs } from "./library/content.ts";
import { preparationBundle } from "./library/preparation-recipes.ts";
import { applyOverride } from "./library/resources.ts";
import { retainedSolveDigest, stageSolveInputs } from "./portable.ts";
import { toRunSpec } from "./run-spec.ts";

export interface TrialMachineDeps {
  store: Store;
  runs: RunService;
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
  report: (jobId: string) => void;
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

export class TrialMachine {
  private readonly deps: TrialMachineDeps;
  /** Trials being advanced, and those changed meanwhile (advanced once more afterwards). */
  private readonly busy = new Set<string>();
  private readonly again = new Set<string>();
  private readonly batchBusy = new Set<string>();
  /** Live Runs from before Run submission and Trial linkage became atomic. */
  private readonly liveAtStart = new Map<string, Map<string, string>>();

  constructor(deps: TrialMachineDeps) {
    this.deps = deps;
  }

  /** Whether a trial is being advanced right now (job operations wait for it). */
  isBusy(id: string): boolean {
    return this.busy.has(id);
  }

  /** Remember active Runs before RunService schedules recovered work. */
  captureLiveRuns(): void {
    this.liveAtStart.clear();
    const live = RunState.options.filter((state) => !isTerminal(state));
    for (const run of this.deps.runs.storeList({ states: live, limit: 100_000 })) {
      const { job, phase, trial, execution_batch } = run.spec.tags;
      if (!job || run.spec.group !== benchGroup(job)) continue;
      const runs = this.liveAtStart.get(job) ?? new Map<string, string>();
      const key =
        phase === "solve" && execution_batch ? `batch:${execution_batch}` : `${phase}:${trial}`;
      if (!runs.has(key)) runs.set(key, run.id);
      this.liveAtStart.set(job, runs);
    }
  }

  hasLiveRuns(jobId: string): boolean {
    return this.liveAtStart.has(jobId);
  }

  /** Advance trials one after another in the background (each may run adapter processes). */
  advanceAll(ids: string[]): void {
    void (async () => {
      for (const id of ids) await this.advance(id);
    })();
  }

  onRun(run: Run): void {
    if (this.deps.stopped()) return;
    if (!("bench" in run.spec.tags) && !run.spec.group?.startsWith("bench-")) return;
    for (const t of this.deps.store.trialsByRun(run.id)) void this.advance(t.id);
    const job = this.deps.store.getJob(run.spec.tags.job ?? "");
    if (job?.spec.calibration?.mode === "policy")
      setImmediate(() => {
        if (!this.deps.stopped() && !this.deps.store.hasOpenTrials(job.id))
          this.deps.calibrations.afterTrials(job.id);
      });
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
      } while (this.again.has(id));
    } catch (e) {
      this.deps.log?.(`bench trial ${id}: ${(e as Error).message}`);
    } finally {
      this.busy.delete(id);
    }
  }

  private context(job: BenchJob, t: Trial): { b: Benchmark; trial: TrialInput } {
    const method = job.spec.methods.find((m) => m.name === t.method);
    if (!method) throw new Error(`method ${t.method} not in job ${job.id}`);
    const sample = t.sampleRef
      ? job.spec.samplePlan?.items.find((s) => s.sampleId === t.sampleRef)
      : undefined;
    const binding = job.resolvedBindings?.[t.method];
    if (t.sampleRef && (!sample || sample.taskId !== t.task || !binding))
      throw new Error("trial sample reference or binding does not match its frozen job");
    ensurePrivateDir(this.deps.paths.bench);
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

  private async submitRun(
    job: BenchJob,
    t: Trial,
    phase: "solve" | "verify",
    spec: RunSpecInput,
    onAccepted: (run: Run) => undefined,
    verification?: TrialVerification,
  ) {
    const fresh = this.deps.store.getJob(job.id) ?? job;
    const deadline = policyDeadline(fresh);
    if (
      fresh.spec.calibration?.mode === "policy" &&
      (this.cancelled(job.id, t) || (deadline !== null && Date.now() >= deadline))
    ) {
      if (deadline !== null && Date.now() >= deadline) await this.deps.calibrations.expire(job.id);
      throw new UserError("policy integration check stopped before Run submission");
    }
    // Read again: the job may have been moved to another folder meanwhile.
    const folder = this.deps.store.getJob(job.id)?.folder ?? job.folder;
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
        folder,
        inferenceFree: phase === "verify" && localSweGrader(job, t, spec),
        onAccepted: (run) => {
          // Preflight is asynchronous. A concurrent cancellation can still veto admission.
          if (
            this.cancelled(job.id, t) &&
            !(phase === "verify" && t.batch && job.spec.calibration?.mode !== "policy")
          )
            throw new UserError("job cancelled before Run submission");
          onAccepted(run);
        },
      },
    );
    return submitted.catch((error) => {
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
  private saveOutcome(t: Trial): BenchJob | null {
    const { store, runs } = this.deps;
    store.putTrial(t);
    const open = store.hasOpenTrials(t.jobId);
    const { observeEvaluation } = runs;
    if (open && !observeEvaluation) return null;
    const job = store.getJob(t.jobId);
    if (!job) return null;
    const { solveRunId, outcome } = t;
    if (
      observeEvaluation &&
      solveRunId &&
      !t.history.length &&
      !t.source &&
      !t.priorAttempts?.length &&
      job.state !== "cancelled" &&
      outcome?.cleanup === "done" &&
      (outcome.execution === "succeeded" || outcome.execution === "failed") &&
      outcome.evaluation !== "unknown"
    ) {
      const valid = outcome.evaluation === "valid";
      store.afterCommit(() => observeEvaluation(solveRunId, valid));
    }
    return open ? null : job;
  }

  private finish(t: Trial, outcome: Outcome): void {
    t.state = "done";
    t.outcome = outcome;
    t.endedAt = nowIso();
    const { store } = this.deps;
    store.tx(() => {
      const job = this.saveOutcome(t);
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
      store.afterCommit(() => this.deps.report(job.id));
    });
    try {
      rmSync(join(this.deps.paths.bench, t.jobId, t.id), { recursive: true, force: true });
    } catch (e) {
      this.deps.log?.(`bench trial ${t.id}: staging cleanup: ${(e as Error).message}`);
    }
  }

  /**
   * Whether the job was cancelled under this trial. A rescore runs after the job has ended, so a
   * trial being rescored is never affected by an earlier cancel.
   */
  private cancelled(jobId: string, t: Trial): boolean {
    const job = this.deps.store.getJob(jobId);
    return (
      job?.state === "cancelled" &&
      (!manualRescore(t) ||
        (job.spec.calibration?.mode === "policy" && !job.calibrationExecutionEndedAt))
    );
  }

  /**
   * Runs a cancelled job must stop: policy checks stop everything they own; ordinary jobs stop
   * their active Runs, including unlinked legacy submissions. Explicit later rescores and
   * verification of completed batch evidence are allowed on cancelled jobs.
   */
  private stopRunIds(job: BenchJob, all: Trial[]): string[] {
    const owned = ownedRuns(this.deps.runs, job, all);
    const live = (run: Run | null | undefined): run is Run =>
      Boolean(run && !isTerminal(run.state) && run.stopRequested !== "cancel");
    if (job.spec.calibration?.mode === "policy")
      return job.calibrationExecutionEndedAt
        ? []
        : [...owned.values()].filter(live).map((run) => run.id);
    const linked = new Set(all.flatMap(trialRunIds));
    const active = all
      .filter(
        (t) => t.state !== "done" && !manualRescore(t) && !(t.batch && t.state === "verifying"),
      )
      .map((t) =>
        t.state === "solving" ? t.solveRunId : t.state === "verifying" ? t.verifyRunId : null,
      )
      .filter((id): id is string => id !== null);
    const unlinked = [...owned.values()]
      .filter((run) => {
        if (!live(run) || linked.has(run.id)) return false;
        if (run.spec.tags.phase === "solve") return true;
        if (run.spec.tags.phase !== "verify") return false;
        const owner = all.find((t) => t.id === run.spec.tags.trial);
        return owner && !owner.batch && !manualRescore(owner);
      })
      .map((run) => (run as Run).id);
    return [...new Set([...active, ...unlinked])];
  }

  async stopRuns(job: BenchJob, all: Trial[]): Promise<void> {
    for (const runId of this.stopRunIds(job, all))
      await this.deps.runs.cancel(runId).catch(() => undefined);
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
    if (
      t.batch &&
      runId === t.verifyRunId &&
      this.deps.store.getJob(jobId)?.spec.calibration?.mode !== "policy"
    )
      return;
    const run = this.deps.store.getRun(runId);
    if (this.cancelled(jobId, t) && run && !isTerminal(run.state) && run.stopRequested !== "cancel")
      await this.deps.runs.cancel(runId).catch(() => undefined);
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
      const job = this.saveOutcome(t);
      if (!job) return;
      if (!job.reportDue) {
        job.reportDue = { reason: "backfill" };
        store.putJob(job);
      }
      store.afterCommit(() => this.deps.report(job.id));
    });
    return true;
  }

  private async step(id: string): Promise<void> {
    const t = this.deps.store.getTrial(id);
    const job = t ? this.deps.store.getJob(t.jobId) : null;
    if (!t || !job) return;
    if (t.state === "done") {
      this.reconcileCleanup(t);
      return;
    }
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
        await this.deps.runs.cancel(claimed.id).catch(() => undefined);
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
      const { spec, issues, verification } = await this.solveSpec(job, t);
      t.issues.push(...issues);
      const run = await this.submitRun(
        job,
        t,
        "solve",
        spec,
        (solve) => {
          this.deps.store.putTrial({ ...t, solveRunId: solve.id, verification, state: "solving" });
        },
        verification,
      );
      await this.cancelIfJobCancelled(job.id, t, run.id);
    } catch (e) {
      if (this.cancelled(job.id, t)) return this.skipped(t, "unknown", "job cancelled");
      return this.skipped(t, "invalid", `solve rejected: ${(e as Error).message}`);
    }
  }

  private async solveSpec(job: BenchJob, t: Trial, batch?: AdapterSolveBatch) {
    const { b, trial } = this.context(job, t);
    const inputs = trialInputs(job, ...(batch?.trials.map((item) => item.task) ?? [t.task]));
    await verifyInputs(inputs);
    const response = await this.deps.adapter(b).solve(trial, batch);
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
        const source = new DatasetRegistry(this.deps.paths.datasets).path(
          definition.weights.dataset,
        );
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
        trial.staging,
        job.revisions[trial.method.name]?.basis.bundleDigest,
        trial,
        job.spec.taskPrompts?.[t.task],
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
      const existing = this.deps.runs
        .storeList({ group: benchGroup(job.id), limit: 100_000 })
        .filter(
          (run) =>
            run.spec.tags.execution_batch === plan.id &&
            run.spec.params.batchDigest === plan.digest,
        );
      if (existing.length > 1) throw new Error("multiple runs claim one fixed batch attempt");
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
      const previous = existing[0];
      if (previous) {
        this.deps.store.tx(() => bind(previous, []));
        run = previous;
      } else {
        const first = trials[0] as Trial;
        const reply = await this.solveSpec(job, first, {
          plan,
          trials: trials.map((member) => this.context(job, member).trial),
        });
        if (this.deps.store.getJob(job.id)?.state === "cancelled") return;
        run = await this.submitRun(
          job,
          first,
          "solve",
          reply.spec,
          (solve) => {
            bind(solve, reply.issues);
          },
          reply.verification,
        );
      }
      await this.cancelIfJobCancelled(job.id, t, run.id);
      this.advanceAll(trials.map((member) => member.id));
    } catch (e) {
      for (const member of this.deps.store.trials(job.id))
        if (member.batch?.plan.id === plan.id && member.state === "pending")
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
    let spec: RunSpecInput;
    try {
      const { b, trial } = this.context(job, t);
      const pins = this.verificationInputs(job, t, solve);
      await verifyInputs(pins);
      const reply = await this.deps.adapter(b).verify(trial, this.ref(solve));
      spec = toRunSpec(reply.spec, trial.method, b, "verify", () =>
        this.deps.agentDef(trial.method),
      );
      if (pins) spec.inputPins = pins;
      // A rescore asks again; the same solve output yields the same issues.
      t.issues = [...new Set([...t.issues, ...reply.issues])];
    } catch (e) {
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
      if (this.cancelled(job.id, t) && !batchEvidence) return withoutVerify();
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
      } catch (e) {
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
    this.recordMetrics(job, verify, outcome);
    if (
      retryable &&
      outcome.evaluation === "invalid" &&
      outcome.failure === "scorer_error" &&
      outcome.cleanup === "done" &&
      this.deps.store.getJob(job.id)?.state === "running"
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
      return;
    }
    this.finish(t, outcome);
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
      appendFileSync(this.deps.runs.dirs(verify.id).metrics, `${JSON.stringify(line)}\n`);
    } catch (e) {
      this.deps.log?.(`bench trial metrics of ${verify.id}: ${(e as Error).message}`);
    }
  }
}
