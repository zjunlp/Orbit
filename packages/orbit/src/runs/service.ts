import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import type { AuthStore } from "../auth/index.ts";
import { type OrbitPaths, type RunDirs, runDirs } from "../config/paths.ts";
import { DEFAULT_SAMPLING, type SamplingConfig } from "../config/sampling.ts";
import type { AtifSource, AtifTrajectory } from "../contracts/index.ts";
import {
  type AuthTestResult,
  type DoctorCheck,
  type DoctorReport,
  Folder,
  isTerminal,
  type Lease,
  type NodeResources,
  type PlacementPreview,
  type RemoteSubmit,
  type RoleAllocation,
  type Run,
  type RunDeletion,
  type RunEvent,
  type RunFilter,
  RunPlacement,
  RunResume,
  type RunResumeInput,
  RunSpec,
  type RunSpecInput,
  RunSubmissionEnvelope,
  type RunSubmissionIdentity,
  type RunSubmissionInput,
  type RunSubmissionLookup,
  RunSubmissionRequestId,
  type SchedulingDecision,
} from "../contracts/index.ts";
import * as agentSetup from "../executor/container/agent-setup.ts";
import * as launch from "../executor/container/launch.ts";
import * as phases from "../executor/container/phases.ts";
import { keepsContainer } from "../executor/container/phases.ts";
import * as watch from "../executor/container/watch.ts";
import { type Control, containerName, DOCKER_RETRY_MS } from "../executor/control.ts";
import * as docker from "../executor/docker.ts";
import { UsageHistory } from "../executor/history.ts";
import * as processBackend from "../executor/process/backend.ts";
import { SECRET_NAME } from "../executor/process/group.ts";
import type { UsageSampler } from "../executor/usage.ts";
import { agentCommand } from "../harness/index.ts";
import { type AgentRegistry, builtinRegistry } from "../harness/registry.ts";
import { contentDigest } from "../lib/content-digest.ts";
import { createWithId } from "../lib/creation.ts";
import { NotFoundError, UserError } from "../lib/errors.ts";
import { nowIso } from "../lib/ids.ts";
import { Redactor } from "../lib/redact.ts";
import { cpuCapacity, memoryCapacity } from "../resources/allocate.ts";
import { gpuCapacity } from "../resources/gpu-capacity.ts";
import { createNodeSampler } from "../resources/sampling.ts";
import { resolveAgentRef } from "../sessions/index.ts";
import { trajectoryTokens } from "../sessions/tokens.ts";
import {
  readTrajectoryVersion,
  redactTrajectory,
  trajectorySummary,
} from "../sessions/trajectory.ts";
import type { Store } from "../store/index.ts";
import type { DatasetRegistry } from "../workspace/datasets.ts";
import { snapshotProject } from "../workspace/snapshot.ts";
import { prepareRunAgent } from "./agent.ts";
import * as checkpoint from "./checkpoint.ts";
import * as cleanup from "./cleanup.ts";
import type { RunContext } from "./context.ts";
import { RunSubmissionConflict } from "./errors.ts";
import {
  holdsDocker,
  holdsInference,
  MANUAL_REASON,
  placementBlocker,
  type RemoteNode,
  type RemotePlacement,
} from "./placement.ts";
import * as preflight from "./preflight.ts";
import { type ReconcileResult, reconcile as reconcileRuns } from "./reconcile.ts";
import * as remoteRuns from "./remote.ts";
import { Scheduler } from "./scheduler.ts";
import { initializeRun, insertRun } from "./submission.ts";
import { runTrajectory } from "./trajectory.ts";

export interface RunServiceDeps {
  store: Store;
  paths: OrbitPaths;
  probe: () => Promise<NodeResources>;
  /** Credential profiles for `spec.auth`; runs with auth are rejected without it. */
  auth?: AuthStore;
  /** Agent definitions known on this node; runs with auth need one for the profile's harness. */
  agents?: AgentRegistry;
  /** Named datasets on this node, for `dataset` mounts. */
  datasets?: DatasetRegistry;
  /** Scheduler period; the loop also runs after every submit/finish. */
  tickMs?: number;
  /** Period of reconciling Docker resources and leases with the ledger (default 10 min; 0 disables). */
  reconcileMs?: number;
  /**
   * Runs that may be starting (pulling, building, creating containers and services) at once on this
   * node; more wait (default `ORBIT_MAX_STARTING` or 4). Heavy environments unpack images and VMs.
   */
  maxStarting?: number;
  /** Grace before queued requests protect capacity; default 5 minutes. */
  queueGraceMs?: number;
  /**
   * Command prefix that runs this orbit binary (`node [execArgv] <entry>`); process runs get a
   * `docker` shim calling `<prefix> __docker-shim`. Without it process runs are rejected.
   */
  shim?: string[];
  sampling?: SamplingConfig;
  /** Override the per-Run period in tests. */
  usageMs?: number;
}

export interface RunChange {
  run: Run;
  event?: RunEvent;
}

interface SubmitOptions {
  /** The Trial machine alone certifies independent local verifiers. */
  inferenceFree?: boolean;
  folder?: string;
  restoreFrom?: Run;
  /** Synchronous local linkage in the same transaction as a new Run, before events. */
  onAccepted?: (run: Run) => undefined;
}

const PROBE_TTL_MS = 2000;
const SubmissionEnvelope = RunSubmissionEnvelope.extend({ spec: z.unknown() });
/** Group of the runs created by `testAuth`. */
export const AUTH_TEST_GROUP = "auth-test";

/**
 * The single owner of Run state on this node: submission, queueing, leases, container lifecycle,
 * evidence collection and cleanup. Emits "change" for every persisted update.
 */
export class RunService extends EventEmitter<{ change: [RunChange]; deleted: [string[]] }> {
  private readonly store: Store;
  private readonly paths: OrbitPaths;
  private readonly probeFn: () => Promise<NodeResources>;
  /** Agent definitions; built-ins when the caller (tests, embedders) did not supply a registry. */
  private readonly agents: AgentRegistry;
  private readonly homeLabel: string;
  private readonly node: string;
  /** Worker nodes; set by the daemon when the cluster module starts. */
  private remote: RemotePlacement | null = null;
  /** `<run>@<node>` pairs whose node refused the run: not placed there again for a while. */
  private readonly refused = new Map<string, { why: string; until: number }>();
  /** Stops requested for local runs not watched yet (see `control`). */
  private readonly stopIntent = new Map<string, "cancel" | "timeout">();
  /** Resource samplers of the runs this node executes. */
  private readonly samplers = new Map<string, UsageSampler>();
  /** Runs from a primary still being received (see `submitRemote`). */
  private readonly receiving = new Map<string, Promise<Run>>();
  private readonly submissions = new Map<string, { digest: string; promise: Promise<Run> }>();
  private readonly gpuMode = docker.gpuModeProbe();
  private cached: { at: number; value: NodeResources } | null = null;
  private resourceProbe: Promise<NodeResources> | null = null;
  private timer: NodeJS.Timeout | null = null;
  private recoveryTimer: NodeJS.Timeout | null = null;
  private reconcileTimer: NodeJS.Timeout | null = null;
  private reconciling: Promise<ReconcileResult> | null = null;
  private ticking: Promise<void> | null = null;
  private tickAgain = false;
  private cleaning: Promise<void> | null = null;
  private stopped = false;
  /** Runs with an active launch/watch task in this process. */
  private readonly active = new Map<string, Control>();
  private readonly restoring = new Map<string, number>();
  private readonly deleting = new Set<string>();
  private readonly trajectoryJobs = new Map<string, Promise<AtifTrajectory | null>>();

  private readonly deps: RunServiceDeps;

  private readonly context: RunContext;
  private readonly scheduler: Scheduler;
  observeEvaluation?: (solveRunId: string, valid: boolean) => void;

  constructor(deps: RunServiceDeps) {
    super();
    this.setMaxListeners(20);
    const service = this;
    const sampling = deps.sampling ?? DEFAULT_SAMPLING;
    const usageHistory = sampling.historySec
      ? new UsageHistory(
          sampling,
          (id, message) => deps.store.addEvent(id, "resource_sample", message),
          () =>
            createNodeSampler(
              deps.paths.gpus,
              sampling.inferenceFile ?? process.env.ORBIT_ADAPTIVE_INFERENCE_FILE,
            ),
          (writes) => deps.store.tx(writes),
        )
      : undefined;
    this.context = {
      get store() {
        return service.store;
      },
      get paths() {
        return service.paths;
      },
      get node() {
        return service.node;
      },
      get homeLabel() {
        return service.homeLabel;
      },
      get gpuMode() {
        return service.gpuMode();
      },
      get stopped() {
        return service.stopped;
      },
      get shim() {
        return service.deps.shim;
      },
      usageHistory,
      usageMs: deps.usageMs ?? sampling.runSec * 1000,
      get active() {
        return service.active;
      },
      get samplers() {
        return service.samplers;
      },
      get cgroupDirs() {
        return service.cgroupDirs;
      },
      get staticChains() {
        return service.scheduler.staticChains;
      },
      get deps() {
        return service.deps;
      },
      get remote() {
        return service.remote;
      },
      get refused() {
        return service.refused;
      },
      get receiving() {
        return service.receiving;
      },
      dirs: (id) => this.dirs(id),
      mustGet: (id) => this.mustGet(id),
      save: (run, kind, message) => this.save(run, kind, message),
      changed: (run, event) => this.changed(run, event),
      finalize: (run, state, exitCode, reason) =>
        cleanup.finalize(this.context, run, state, exitCode, reason),
      control: (id) => this.control(id),
      armTimeout: (run) => this.armTimeout(run),
      disarmTimeout: (id) => this.disarmTimeout(id),
      redactor: (run) => this.redactor(run),
      datasetPath: (name) => this.deps.datasets?.path(name) ?? null,
      prepareAgent: async (run, dirs) => {
        const prepared = await prepareRunAgent(
          { auth: this.deps.auth, agents: this.agents, store: this.store },
          run,
          dirs,
        );
        run.transcript = prepared.transcript;
        this.save({ ...this.mustGet(run.id), transcript: run.transcript });
        return prepared;
      },
      captureCheckpoint: (id, containerId, executionMin) =>
        checkpoint.capture(this.context, id, containerId, executionMin),
      tick: () => this.tick(),
      resources: (force) => this.resources(force),
      trajectory: (id, finalized) => this.trajectory(id, false, finalized),
      finishAuth: (run) => this.finishAuth(run),
      requeueRemote: (id, why) => this.requeueRemote(id, why),
      loseRemote: (id, why) => this.loseRemote(id, why),
      localBlocker: (spec, snapshot) => this.localBlocker(spec, snapshot),
    };
    this.deps = deps;
    this.store = deps.store;
    this.paths = deps.paths;
    this.probeFn = deps.probe;
    this.agents = deps.agents ?? builtinRegistry();
    this.node = deps.paths.node;
    this.homeLabel = createHash("sha256")
      .update(resolve(deps.paths.home))
      .digest("hex")
      .slice(0, 12);
    this.scheduler = new Scheduler(this.context, {
      lease: (run, roles, decision) => this.leaseLocal(run, roles, decision),
      cancel: (id) => this.cancel(id),
    });
    const controller = this.scheduler.adaptive;
    if (controller) {
      this.observeEvaluation = (solveRunId, valid) => {
        const solve = this.store.getRun(solveRunId);
        if (solve?.lease && (!valid || solve.startedAt) && !solve.remote && holdsDocker(solve.spec))
          controller.observeTrial(valid);
      };
    }
  }

  // ---- public API ----

  async start(): Promise<void> {
    for (const run of this.store.legacyWarmRuns()) {
      if (run.stopRequested === "cancel") continue;
      this.store.addEvent(
        run.id,
        "retired",
        "Warm workflow retired; cancelling through the Run lifecycle",
      );
      await this.cancel(run.id);
    }
    await this.recover();
    void cleanup.measureMissing(this.context);
    this.timer = setInterval(() => void this.tick(), this.deps.tickMs ?? 3000);
    void this.tick();
    const every = this.deps.reconcileMs ?? 600_000;
    if (every > 0) {
      this.reconcileTimer = setInterval(() => void this.reconcile(), every);
      this.reconcileTimer.unref();
      // A first round soon after start: leftovers of a crash are found without waiting a period.
      setTimeout(
        () => void (this.stopped ? null : this.reconcile()),
        Math.min(every, 60_000),
      ).unref();
    }
  }

  /** One reconciliation round (at most one at a time); see `runs/reconcile.ts`. */
  reconcile(): Promise<ReconcileResult> {
    this.reconciling ??= reconcileRuns(this.context)
      .then((r) => {
        if (r.removed.length || r.released.length || r.failed.length)
          console.error(
            `orbit reconcile: removed ${r.removed.length}, released ${r.released.length} lease(s)${r.failed.length ? `, ${r.failed.length} removal(s) failed` : ""}`,
          );
        return r;
      })
      .finally(() => {
        this.reconciling = null;
      });
    return this.reconciling;
  }

  /** This node's name in the cluster. */
  get nodeName(): string {
    return this.node;
  }

  setRemote(remote: RemotePlacement | null): void {
    this.remote = remote;
  }

  get hasWorkers(): boolean {
    return Boolean(this.remote?.nodes().length);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    if (this.recoveryTimer) clearTimeout(this.recoveryTimer);
    if (this.reconcileTimer) clearInterval(this.reconcileTimer);
    this.timer = null;
    await this.ticking;
    await this.cleaning;
    await this.reconciling?.catch(() => null);
    for (const a of this.active.values()) {
      a.logs?.kill();
      clearTimeout(a.timeout);
      clearTimeout(a.setupTimeout);
    }
    for (const u of this.samplers.values()) u.halt();
    this.context.usageHistory?.stop();
  }

  private async probeResources(): Promise<NodeResources> {
    const readings = [...this.samplers].map(
      ([id, sampler]) => [id, sampler.residentMemoryGB()] as const,
    );
    const probed = await this.probeFn();
    const usedByRunGB = { ...probed.memory.usedByRunGB };
    for (const [id, used] of readings) {
      if (used === null) delete usedByRunGB[id];
      else usedByRunGB[id] = used;
    }
    const usedByRunCpus = { ...probed.cpu.usedByRunCpus };
    for (const [id, sampler] of this.samplers) {
      const used = sampler.meter.currentCpus();
      if (used === null) delete usedByRunCpus[id];
      else usedByRunCpus[id] = used;
    }
    const value = {
      ...probed,
      cpu: { ...probed.cpu, usedByRunCpus },
      memory: { ...probed.memory, usedByRunGB },
    };
    this.cached = { at: Date.now(), value };
    return value;
  }

  async resources(force = false): Promise<NodeResources> {
    let value: NodeResources;
    if (!force && this.cached && Date.now() - this.cached.at < PROBE_TTL_MS) {
      value = this.cached.value;
    } else {
      this.resourceProbe ??= this.probeResources().finally(() => {
        this.resourceProbe = null;
      });
      value = await this.resourceProbe;
    }
    const leases = this.store.activeLeases();
    return {
      ...value,
      admission: this.scheduler.admission(value, leases),
      cpu: { ...value.cpu, scheduling: cpuCapacity(value.cpu, leases) },
      memory: { ...value.memory, scheduling: memoryCapacity(value.memory, leases) },
      gpus: value.gpus.map((gpu) => ({ ...gpu, scheduling: gpuCapacity(gpu, leases) })),
    };
  }

  get(id: string): Run | null {
    return this.store.getRun(id);
  }

  /**
   * Why a run cannot be deleted, or null. Only finished runs whose cleanup is confirmed (and, for a
   * mirror of a remote run, whose mirroring is over); runs of a bench trial go with their job.
   */
  deleteBlocker(run: Run, forJob = false): string | null {
    if (this.deleting.has(run.id)) return `${run.id}: deletion is in progress`;
    if (this.trajectoryJobs.has(run.id)) return `${run.id}: trajectory is being generated`;
    if (this.restoring.has(run.id)) return `${run.id}: checkpoint is being restored`;
    if (!isTerminal(run.state))
      return `${run.id} is ${run.state}; cancel it and wait for it to end`;
    if (
      run.checkpoint?.imageId &&
      this.store
        .listRuns({ states: ["queued", "starting", "running"], limit: 10_000 })
        .some((r) => r.spec.image === run.checkpoint?.imageId)
    )
      return `${run.id}: checkpoint is used by an active restored run`;
    if (run.cleanup !== "done")
      return `${run.id}: cleanup is ${run.cleanup}; its container or processes may still exist`;
    if (this.active.has(run.id)) return `${run.id} is still being finalized`;
    if (run.remote && this.store.getSync(run.id)?.done === false)
      return `${run.id} is still being mirrored from ${run.node}`;
    if (!forJob) {
      const t = this.store.trialsByRun(run.id)[0];
      if (t) return `${run.id} belongs to bench job ${t.jobId}; delete the job instead`;
    }
    return null;
  }

  /**
   * Delete finished runs: their records, events and leases, and their directory (logs, outputs,
   * code snapshot, Agent home). All are checked before anything is removed. Irreversible.
   */
  async delete(ids: string[], opts: { jobId?: string } = {}): Promise<RunDeletion> {
    const unique = [...new Set(ids)];
    const runs = unique.map((id) => {
      const r = this.store.getRun(id);
      if (!r) throw new NotFoundError(`run not found: ${id}`);
      return r;
    });
    const blocked = runs
      .map((r) => this.deleteBlocker(r, opts.jobId !== undefined))
      .filter(Boolean);
    if (blocked.length) throw new UserError(blocked.join("; "));
    for (const id of unique) this.deleting.add(id);
    try {
      this.store.deleteRuns(unique, opts.jobId);
      this.scheduler.forecasts.clear();
      const leftovers: string[] = [];
      for (const r of runs) {
        if (r.checkpoint?.imageId) {
          const tag = checkpoint.checkpointTag(r.id);
          if (!(await docker.removeCheckpoint(tag).catch(() => false))) leftovers.push(tag);
        }
        if (!(await cleanup.removeDir(this.context, r).catch(() => false)))
          leftovers.push(this.dirs(r.id).root);
      }
      this.emit("deleted", unique);
      return { deleted: unique, leftovers };
    } finally {
      for (const id of unique) this.deleting.delete(id);
    }
  }

  storeList(filter: RunFilter): Run[] {
    return this.store.listRuns(filter);
  }

  logGeneration(id: string): number {
    return this.store.eventsPage(id, { kind: "recovered", limit: 1 })[0]?.seq ?? 0;
  }

  events(id: string, afterSeq = 0): RunEvent[] {
    return this.store.events(id, afterSeq);
  }

  async submit(input: RunSubmissionInput, opts: SubmitOptions = {}): Promise<Run> {
    if (input?.requestId === undefined) return this.createSubmission(input, opts);
    if (opts.restoreFrom) throw new UserError("requestId cannot be used with checkpoint restore");
    if (opts.onAccepted)
      throw new UserError("requestId cannot be used with an acceptance callback");
    const envelope = SubmissionEnvelope.parse(structuredClone(input));
    const folder = Folder.parse(opts.folder ?? "");
    const submission = {
      requestId: envelope.requestId,
      payloadDigest: contentDigest({ spec: envelope.spec, folder }),
    };
    const accepted = this.acceptedSubmission(submission);
    if (accepted) return accepted;
    const pending = this.submissions.get(submission.requestId);
    if (pending) {
      if (pending.digest !== submission.payloadDigest)
        throw new RunSubmissionConflict("requestId already belongs to a different Run request");
      return pending.promise;
    }
    const promise = Promise.resolve().then(() =>
      this.createSubmission(envelope.spec, { folder }, submission),
    );
    this.submissions.set(submission.requestId, { digest: submission.payloadDigest, promise });
    try {
      return await promise;
    } finally {
      this.submissions.delete(submission.requestId);
    }
  }

  submission(requestId: string): RunSubmissionLookup {
    return { run: this.store.runBySubmission(RunSubmissionRequestId.parse(requestId)) };
  }

  private acceptedSubmission(identity: RunSubmissionIdentity): Run | null {
    const accepted = this.store.runBySubmission(identity.requestId);
    if (accepted && accepted.submission?.payloadDigest !== identity.payloadDigest)
      throw new RunSubmissionConflict("requestId already belongs to a different Run request");
    return accepted;
  }

  private async createSubmission(
    input: unknown,
    opts: SubmitOptions,
    submission?: RunSubmissionIdentity,
  ): Promise<Run> {
    const spec = RunSpec.parse(input);
    if (spec.solveInputs && !opts.onAccepted)
      throw new UserError("only evaluation trials can stage portable solve inputs");
    const folder = Folder.safeParse(opts.folder ?? "");
    if (!folder.success) throw new UserError(folder.error.issues[0]?.message ?? "invalid folder");
    const failed = (await this.preflight(spec)).find((c) => !c.ok);
    if (failed) throw new UserError(failed.detail);
    if (spec.agent) spec.agent = await resolveAgentRef(spec.agent);

    return createWithId(this.paths.runs, async (id, keep) => {
      const dirs = runDirs(this.paths, id);
      initializeRun(dirs);
      let code: Run["code"] = null;
      if (spec.project && spec.snapshot) {
        try {
          code = await snapshotProject(spec.project, dirs.workspace, dirs.diff);
        } catch (e) {
          throw new UserError(`snapshot failed: ${(e as Error).message}`);
        }
      }
      const run: Run = {
        id,
        ...(opts.onAccepted &&
          !opts.restoreFrom &&
          opts.inferenceFree && { inferenceFree: true as const }),
        ...(submission ? { submission } : {}),
        spec,
        ...(spec.manual && { placement: { mode: "manual" } }),
        state: "queued",
        reason: spec.manual ? MANUAL_REASON : null,
        exitCode: null,
        node: this.node,
        image: spec.image ?? null,
        containerId: null,
        lease: null,
        code,
        proc: null,
        cleanup: "pending",
        checkpoint: null,
        remote: false,
        origin: null,
        imageId: null,
        note: "",
        folder: folder.data,
        usage: null,
        trajectory: null,
        tokens: null,
        services: [],
        after: null,
        phases: [],
        stopRequested: null,
        sizeBytes: null,
        createdAt: nowIso(),
        startedAt: null,
        endedAt: null,
      };
      if (opts.restoreFrom) {
        try {
          await checkpoint.restore(this.context, opts.restoreFrom, run);
        } catch (e) {
          throw new UserError(`checkpoint restore failed: ${(e as Error).message}`);
        }
      }
      const accepted = this.store.tx(() => {
        const existing = submission && this.acceptedSubmission(submission);
        if (existing) return existing;
        insertRun(
          this.context,
          run,
          keep,
          code
            ? `snapshot ${code.commit?.slice(0, 8) ?? "(no commit)"}${code.dirty ? " +dirty" : ""}, ${code.fileCount} files`
            : "no snapshot",
        );
        opts.onAccepted?.(run);
        return null;
      });
      if (accepted) return accepted;
      if (code?.skippedSubmodules.length) {
        const event = this.store.addEvent(
          run.id,
          "warning",
          `submodule contents are not snapshotted: ${code.skippedSubmodules.join(", ")}`,
        );
        this.changed(run, event);
      }
      void this.tick();
      return run;
    });
  }

  async previewPlacement(id: string, input: RunPlacement): Promise<PlacementPreview> {
    const before = this.mustGet(id);
    const preview = await preflight.previewPlacement(
      this.context,
      before,
      RunPlacement.parse(input),
    );
    const reason = placementBlocker(this.mustGet(id), before);
    return reason ? { status: "blocked", reason } : preview;
  }

  async place(id: string, input: RunPlacement): Promise<Run> {
    const placement = RunPlacement.parse(input);
    const before = this.mustGet(id);
    const preview = await preflight.previewPlacement(this.context, before, placement, true);
    if (preview.status === "blocked") throw new UserError(preview.reason);
    // An admission probe may yield to scheduling, cancellation or a concurrent drop.
    const run = this.mustGet(id);
    const invalid = placementBlocker(run, before);
    if (invalid) throw new UserError(invalid);
    if (JSON.stringify(run.placement ?? { mode: "auto" }) === JSON.stringify(placement)) return run;
    run.placement = placement;
    delete run.queue;
    run.reason = placement.mode === "manual" ? MANUAL_REASON : null;
    this.save(run, "placement", JSON.stringify(placement));
    void this.tick();
    return run;
  }

  async resume(id: string, input: RunResumeInput = {}): Promise<Run> {
    const run = this.mustGet(id);
    if (
      this.deleting.has(id) ||
      run.remote ||
      run.origin ||
      !isTerminal(run.state) ||
      run.cleanup !== "done" ||
      this.active.has(id)
    )
      throw new UserError("resume requires a local finished run with confirmed cleanup");
    const { command } = RunResume.parse(input);
    const spec = checkpoint.resumeSpec(run, command, this.agents);
    this.restoring.set(id, (this.restoring.get(id) ?? 0) + 1);
    try {
      if (!(await docker.imageExists(spec.image as string)))
        throw new UserError("checkpoint image is no longer available on this node");
      return await this.submit(spec, { folder: run.folder, restoreFrom: run });
    } finally {
      const remaining = (this.restoring.get(id) ?? 1) - 1;
      if (remaining) this.restoring.set(id, remaining);
      else this.restoring.delete(id);
    }
  }

  async cancel(id: string): Promise<Run> {
    const run = this.mustGet(id);
    const sync = run.remote ? this.store.getSync(id) : null;
    const lostRemote =
      run.remote && run.state === "lost" && run.cleanup !== "done" && sync?.done === false;
    if (isTerminal(run.state) && !lostRemote) return run;
    if (run.state === "queued") {
      return cleanup.finalize(this.context, run, "cancelled", null, "cancelled while queued");
    }
    if (run.remote) {
      if (!sync?.cancel || run.stopRequested !== "cancel") {
        run.stopRequested = "cancel";
        this.store.tx(() => {
          if (sync) this.store.putSync({ ...sync, cancel: true });
          this.save(
            run,
            "cancel",
            `cancel requested on ${run.node}; waiting for worker confirmation`,
          );
        });
      }
      void this.remote?.cancel(run).catch(() => {});
      return this.mustGet(id);
    }
    this.requestStop(run, "cancel");
    return this.mustGet(id);
  }

  /** Resolves with the run once it is terminal and cleaned up (or failed to clean up). */
  waitDone(id: string): Promise<Run> {
    const settled = (r: Run) => isTerminal(r.state) && r.cleanup !== "pending";
    const now = this.mustGet(id);
    if (settled(now)) return Promise.resolve(now);
    return new Promise((resolve) => {
      const onChange = ({ run }: RunChange) => {
        if (run.id !== id || !settled(run)) return;
        this.off("change", onChange);
        resolve(run);
      };
      this.on("change", onChange);
    });
  }

  /**
   * Check a profile end to end: a small real run asks the Agent for a fixed answer. The answer is not in
   * the prompt, so finding it in the log means the model replied.
   */
  async testAuth(name: string, image = "python:3.12-slim"): Promise<AuthTestResult> {
    const entry = this.deps.auth?.get(name);
    if (!entry) throw new NotFoundError(`auth profile not found: ${name}`);
    const prompt =
      "Reply with the word ORBIT_AUTH immediately followed by _OK, as one token, and nothing else.";
    const def = this.agents.get(entry.profile.harness);
    if (!def) throw new UserError(`unknown Agent: ${entry.profile.harness}`);
    const command = agentCommand(
      def,
      { name: "auth-test", agent: def.name, auth: name, model: entry.profile.model },
      prompt,
    );
    const run = await this.submit({
      name: `auth-test ${name}`,
      group: AUTH_TEST_GROUP,
      image,
      command,
      auth: name,
      snapshot: false,
      resources: { gpus: 0, cpus: 1, memGB: 2, node: this.node },
      timeoutMin: 5,
      tags: { auth: name },
    });
    const done = await this.waitDone(run.id);
    const log = readFileSync(this.dirs(run.id).log, "utf8");
    const ok = done.state === "succeeded" && log.includes("ORBIT_AUTH_OK");
    const tail = log.trim().split("\n").slice(-5).join("\n");
    return {
      ok,
      runId: run.id,
      detail: ok
        ? "agent replied ORBIT_AUTH_OK"
        : `${done.state}: ${done.reason ?? ""}\n${tail}`.trim(),
    };
  }

  /** File runs in a folder (`""` for none); returns the runs that changed. */
  setFolder(ids: string[], folder: string): Run[] {
    const runs = ids.map((id) => this.mustGet(id));
    const changed = runs.filter((r) => r.folder !== folder);
    for (const r of changed) {
      r.folder = folder;
      this.save(r, "folder", folder || "(none)");
    }
    return changed;
  }

  setNote(id: string, note: string): Run {
    const run = this.mustGet(id);
    run.note = note;
    this.save(run, "note", note.length > 200 ? `${note.slice(0, 200)}…` : note);
    return run;
  }

  ledger(): { leases: Lease[]; queued: { runId: string; reason: string | null }[] } {
    return {
      leases: this.store.activeLeases(),
      queued: this.store.queuedRuns().map((r) => ({ runId: r.id, reason: r.reason })),
    };
  }

  dirs(id: string): RunDirs {
    return runDirs(this.paths, id);
  }

  // ---- scheduling ----

  /** Run one scheduling pass; concurrent calls coalesce into at most one extra pass. */
  tick(): Promise<void> {
    if (this.stopped) return this.ticking ?? Promise.resolve();
    if (this.ticking) {
      this.tickAgain = true;
      return this.ticking;
    }
    this.ticking = (async () => {
      try {
        do {
          this.tickAgain = false;
          await this.scheduler.pass();
          if (this.stopped) return;
          this.retryCleanup();
        } while (this.tickAgain && !this.stopped);
      } catch (e) {
        console.error("orbit scheduler:", e);
      } finally {
        this.ticking = null;
      }
    })();
    return this.ticking;
  }

  /**
   * Retry failed cleanups beside the scheduling passes (at most one round at a time): a slow
   * container removal must not hold back dispatch. Released leases are seen by the next pass.
   */
  private retryCleanup(): void {
    this.cleaning ??= cleanup
      .retryCleanup(this.context)
      .catch((e) => console.error("orbit cleanup:", e))
      .finally(() => {
        this.cleaning = null;
      });
  }

  /**
   * Check a run before submitting it: the same validation as `submit`, plus (as `full`) whether the
   * image and datasets are there, the output disk has room, and where and when it would start.
   */
  async check(input: RunSpecInput): Promise<DoctorReport> {
    const checks = await this.preflight(RunSpec.parse(input), true);
    return { ok: checks.every((c) => c.ok), checks };
  }

  private leaseLocal(run: Run, roles: RoleAllocation[], decision?: SchedulingDecision): void {
    const gpuIds = roles.flatMap((x) => x.gpuIds);
    const lease: Lease = {
      id: `lease-${run.id}`,
      runId: run.id,
      node: this.node,
      gpuIds,
      roles,
      cpus: roles.reduce((n, role) => n + role.cpus, 0),
      memGB: roles.reduce((n, role) => n + role.memGB, 0),
      state: "active",
      createdAt: nowIso(),
      releasedAt: null,
    };
    delete run.queue;
    run.lease = lease;
    run.state = "starting";
    run.reason = null;
    this.store.tx(() => {
      this.store.putLease(lease);
      if (decision) this.store.addEvent(run.id, "scheduling", JSON.stringify(decision));
      else if (run.spec.workload)
        this.store.addEvent(run.id, "scheduling_policy", this.scheduler.policy ?? "fifo");
      this.save(run, "leased", gpuIds.length ? `GPUs ${gpuIds.join(", ")}` : "no GPUs");
    });
    void this.launch(run.id).catch((e) =>
      console.error(`orbit: run ${run.id}:`, (e as Error).message),
    );
  }

  /** Submission admission: the checks a spec must pass before it is accepted (`full`: also its start). */
  private preflight(spec: RunSpec, full = false): Promise<DoctorCheck[]> {
    return preflight.preflight(this.context, spec, full);
  }

  /** L3 -> L4: start a leased run on the execution backend its spec names. */
  private launch(id: string): Promise<void> {
    const run = this.mustGet(id);
    if (run.spec.backend !== "process") return launch.launch(this.context, id);
    return processBackend.launchProcess(this.context, run, this.dirs(id), this.control(id));
  }

  /**
   * Admission's hard constraints for this node (pinning, datasets, Agent and credentials,
   * resources that can never fit); null when the run may wait for capacity here.
   */
  private localBlocker(spec: RunSpec, snapshot?: NodeResources): Promise<string | null> {
    return preflight.localBlocker(this.context, spec, snapshot);
  }

  /** The start check of preflight: whether this node or a worker can ever run the spec. */
  private startCheck(spec: RunSpec, here: boolean, candidates: RemoteNode[]): Promise<DoctorCheck> {
    return preflight.startCheck(this.context, spec, here, candidates);
  }

  // ---- runs on other nodes (primary side) ----

  /** The run never started on its node: queue it here again (or finish a requested cancel). */
  requeueRemote(id: string, why: string): void {
    remoteRuns.requeueRemote(this.context, id, why);
  }

  /** The node no longer knows a run it had accepted, or the node was removed. */
  loseRemote(id: string, why: string): void {
    remoteRuns.loseRemote(this.context, id, why);
  }

  /**
   * Mirror the worker's record of a run: its new events (with their original times), state, outcome,
   * container and cleanup. Emits "change" per event so notifications and benchmarks see the
   * terminal event as for a local run.
   */
  applyRemote(id: string, remote: Run, events: RunEvent[]): Run {
    return remoteRuns.applyRemote(this.context, id, remote, events);
  }

  /** Publish solve output retention and the final record state atomically. */
  completeRemoteSync(id: string, output?: Run["remoteOutput"]): void {
    const run = this.mustGet(id);
    const sync = this.store.getSync(id);
    if (!run.remote || !sync || sync.done || !isTerminal(run.state) || run.cleanup !== "done")
      return;
    this.store.tx(() => {
      let message = `logs and metrics synced from ${run.node}`;
      if (output) {
        run.remoteOutput = output;
        this.store.putRun(run);
        message += "error" in output ? `, ${output.error}` : ", solve output retained";
      }
      this.store.putSync({ ...sync, done: true });
      this.changed(run, this.store.addEvent(id, "records", message));
    });
  }

  // ---- runs from a primary (worker side) ----

  /**
   * Accept a run placed here by another node. Idempotent by id. Its code arrives as bundles already
   * stored under `cache/bundles`; secrets, datasets and auth come from this node's own configuration.
   */
  /** An interrupted POST may still be copying the snapshot before the first durable write. */
  async receivedRun(id: string): Promise<Run | null> {
    await this.receiving.get(id)?.catch(() => {});
    return this.get(id);
  }

  submitRemote(input: RemoteSubmit): Promise<Run> {
    return remoteRuns.submitRemote(this.context, input);
  }

  /** Execution and Agent installation deadlines are anchored to container start, including recovery. */
  private armTimeout(run: Run): void {
    const dirs = this.dirs(run.id);
    if (
      this.stopped ||
      run.exitCode !== null ||
      phases.readCode(join(dirs.orbit, "phases", "main.exit")) !== null
    )
      return;
    this.disarmTimeout(run.id);
    const ctl = this.control(run.id);
    const started = run.startedAt ? Date.parse(run.startedAt) : Date.now();
    const setupBudgetSec = phases.readCode(join(dirs.root, agentSetup.AGENT_SETUP_BUDGET));
    const setupTimeoutFile = join(dirs.root, agentSetup.AGENT_SETUP_TIMEOUT);
    const installing = () =>
      !existsSync(join(dirs.agent, agentSetup.AGENT_SETUP_DONE)) &&
      !existsSync(join(dirs.agent, agentSetup.AGENT_SETUP_FAILED));
    if (run.containerId && setupBudgetSec && existsSync(setupTimeoutFile)) {
      void docker.stopContainer(run.containerId);
      return;
    }
    if (run.containerId && setupBudgetSec && installing()) {
      ctl.setupTimeout = setTimeout(
        () => {
          const current = this.store.getRun(run.id);
          if (
            !current?.containerId ||
            current.state !== "running" ||
            current.exitCode !== null ||
            current.stopRequested ||
            !installing()
          )
            return;
          const reason = `${agentSetup.AGENT_INSTALL_FAILED} (timed out after ${setupBudgetSec}s); see orbit/agent/setup.log`;
          writeFileSync(setupTimeoutFile, reason);
          this.store.addEvent(run.id, "harness", reason);
          this.disarmTimeout(run.id);
          void docker.stopContainer(current.containerId);
        },
        Math.max(0, started + setupBudgetSec * 1000 - Date.now()),
      ).unref();
    }
    if (run.spec.timeoutMin) {
      const left = Math.max(0, started + run.spec.timeoutMin * 60_000 - Date.now());
      ctl.timeout = setTimeout(() => {
        const now = this.store.getRun(run.id);
        if (now && !isTerminal(now.state)) this.requestStop(now, "timeout");
      }, left).unref();
    }
  }

  private disarmTimeout(id: string): void {
    const ctl = this.active.get(id);
    if (!ctl) return;
    clearTimeout(ctl.timeout);
    clearTimeout(ctl.setupTimeout);
    ctl.timeout = undefined;
    ctl.setupTimeout = undefined;
  }

  // ---- process backend ----

  /** The run's control entry, taking over a stop requested before it existed (e.g. at recovery). */
  private control(id: string): Control {
    const ctl = this.active.get(id) ?? {};
    ctl.cancel ??= this.stopIntent.get(id);
    this.stopIntent.delete(id);
    this.active.set(id, ctl);
    return ctl;
  }

  private requestStop(run: Run, why: "cancel" | "timeout"): void {
    run.stopRequested = why === "cancel" ? why : (run.stopRequested ?? why);
    this.save(run);
    const ctl = this.active.get(run.id);
    if (ctl) ctl.cancel = run.stopRequested;
    // Not watched yet (the daemon is still reattaching): the watcher takes it over.
    else this.stopIntent.set(run.id, why);
    this.store.addEvent(run.id, why, why === "cancel" ? "cancel requested" : "timeout reached");
    // At its timeout, a run with an after phase stops only the command; the phase still runs.
    if (run.containerId && keepsContainer(run.spec)) {
      if (run.exitCode === null) void phases.stopMain(this.context, run.containerId);
    } else if (run.containerId) void docker.stopContainer(run.containerId);
    if (run.proc) void processBackend.stopProcess(this.context, run);
  }

  async trajectory(
    id: string,
    rebuild = false,
    finalized = false,
    source?: AtifSource,
  ): Promise<AtifTrajectory | null> {
    const run = this.mustGet(id);
    if (run.remote) throw new UserError("trajectory belongs to the executing node");
    if (this.deleting.has(id)) throw new UserError("run is being deleted");
    if (rebuild && (!isTerminal(run.state) || run.cleanup !== "done"))
      throw new UserError("trajectory rebuild requires a finished run with confirmed cleanup");
    if (source && !rebuild)
      throw new UserError("an explicit ATIF import requires rebuilding a finished run");
    const pending = this.trajectoryJobs.get(id);
    if (pending) {
      await pending.catch(() => null);
      if (!rebuild && !finalized) return pending;
      return this.trajectory(id, rebuild, finalized, source);
    }
    const work = runTrajectory(this.context, id, rebuild, finalized, source)
      .then((value) =>
        value ? redactTrajectory(value, (text) => this.redactor(run).apply(text)) : null,
      )
      .catch((error) => {
        const message = this.redactor(run).apply((error as Error).message);
        const events = this.store.events(id);
        if (!events.some((event) => event.kind === "trajectory_error" && event.message === message))
          this.store.addEvent(id, "trajectory_error", message);
        throw new UserError(`trajectory unavailable: ${message}`);
      });
    this.trajectoryJobs.set(id, work);
    try {
      return await work;
    } finally {
      if (this.trajectoryJobs.get(id) === work) this.trajectoryJobs.delete(id);
    }
  }

  recordTrajectory(id: string, trajectory: AtifTrajectory | null): void {
    const run = this.mustGet(id);
    if (!isTerminal(run.state) || run.cleanup !== "done") return;
    const summary = trajectory ? trajectorySummary(trajectory) : null;
    const tokens = trajectory && !run.spec.warm ? trajectoryTokens(trajectory) : null;
    if (
      JSON.stringify(run.trajectory) === JSON.stringify(summary) &&
      JSON.stringify(run.tokens) === JSON.stringify(tokens)
    )
      return;
    run.trajectory = summary;
    run.tokens = tokens;
    this.save(run);
  }

  /** A local Run's saved trajectory with exactly this digest; null when that version is gone. */
  trajectoryVersion(id: string, digest: string): Promise<AtifTrajectory | null> {
    const run = this.mustGet(id);
    if (run.remote) throw new UserError("trajectory belongs to the executing node");
    return readTrajectoryVersion(join(this.dirs(id).orbit, "trajectory"), digest);
  }

  /** Remove credential files from the Agent home; keep a refreshed Codex login. */
  private finishAuth(run: Run): void {
    cleanup.finishAuth(this.context, run);
  }

  /**
   * Redacts every stored secret, plus the run's secret-looking `passEnv` values; rebuilt per use so
   * new or changed profiles are covered.
   */
  redactor(run?: Run): Redactor {
    const extra = run
      ? [...run.spec.passEnv, ...(run.spec.after?.passEnv ?? [])]
          .filter((k) => SECRET_NAME.test(k))
          .map((k) => process.env[k] ?? "")
          .filter((v) => v.length >= 8)
      : [];
    return new Redactor([...(this.deps.auth?.allSecrets() ?? []), ...extra]);
  }

  /** Reattach to runs that were active when the daemon last stopped. */
  private async recover(retryIds?: string[]): Promise<void> {
    if (this.stopped) return;
    const candidates = retryIds
      ? retryIds.map((id) => this.store.getRun(id))
      : this.store.listRuns({ states: ["starting", "running"], limit: 10_000 });
    const retry: string[] = [];
    for (const pending of candidates) {
      if (this.stopped) return;
      if (
        !pending ||
        this.active.has(pending.id) ||
        (pending.state !== "starting" && pending.state !== "running")
      )
        continue;
      if (pending.remote) {
        // Older daemons marked a pending dispatch complete on worker removal.
        if (pending.recordSync === "complete") {
          const sync = this.store.getSync(pending.id);
          if (sync?.done) this.store.putSync({ ...sync, done: false });
        }
        continue;
      }
      let st: docker.ContainerStatus | null = null;
      if (pending.spec.backend === "docker") {
        try {
          st = await docker.inspectContainer(pending.containerId ?? containerName(pending.id));
        } catch (e) {
          // Docker is not answering: never conclude the run is lost from that; try again later.
          console.error(`orbit: recover ${pending.id}:`, (e as Error).message);
          retry.push(pending.id);
          continue;
        }
      }
      if (this.stopped) return;
      // A retry can overlap a cancellation while Docker is answering.
      const run = this.store.getRun(pending.id);
      if (!run || (run.state !== "starting" && run.state !== "running")) continue;
      if (run.spec.backend === "process") {
        await processBackend.recoverProcess(this.context, run);
        continue;
      }
      // Gone with no recorded exit code: Orbit cannot tell how the command ended, so the run is lost
      // (bench treats that as unknown), not failed. With a recorded exit, the ending phases go on.
      const recordedExit =
        run.exitCode ?? phases.readCode(join(this.dirs(run.id).orbit, "phases", "main.exit"));
      if (!st && recordedExit === null) {
        await cleanup.finalize(
          this.context,
          run,
          "lost",
          null,
          "container not found after daemon restart",
        );
        continue;
      }
      if (st) {
        run.containerId = st.id;
        run.state = "running";
        const started = Date.parse(st.startedAt ?? "");
        run.startedAt ??=
          started > 0 && started <= Date.now() ? new Date(started).toISOString() : nowIso();
        launch.recordContainerTimes(this.context, run.id, st, true);
      }
      this.save(
        run,
        "recovered",
        st?.running ? "reattached after daemon restart" : "collected after daemon restart",
      );
      const ctl = this.control(run.id);
      ctl.cancel ??= run.stopRequested ?? undefined;
      if (st?.running && run.exitCode === null) {
        if (ctl.cancel) this.requestStop(run, ctl.cancel);
        else this.armTimeout(run);
      }
      const id = st?.id ?? run.containerId ?? containerName(run.id);
      void watch
        .watch(this.context, run.id, id, true)
        .catch((e) => {
          if (!(e instanceof phases.WatchStopped))
            console.error(`orbit: run ${run.id}:`, (e as Error).message);
        })
        .finally(() => this.active.delete(run.id));
    }
    if (retry.length && !this.stopped)
      this.recoveryTimer = setTimeout(() => void this.recover(retry), DOCKER_RETRY_MS * 6).unref();
  }

  // ---- resource use ----

  /** cgroup directories of containers by id, cached (a container keeps its cgroup). */
  private readonly cgroupDirs = new Map<string, string>();

  // ---- persistence ----

  private mustGet(id: string): Run {
    const r = this.store.getRun(id);
    if (!r) throw new NotFoundError(`run ${id} not found`);
    return r;
  }

  private save(run: Run, kind?: string, message?: string): void {
    this.store.putRun(run);
    const event = kind ? this.store.addEvent(run.id, kind, message ?? "") : undefined;
    this.changed(run, event);
  }

  private changed(run: Run, event?: RunEvent): void {
    const change = { run: structuredClone(run.remote ? (this.get(run.id) ?? run) : run), event };
    this.store.afterCommit(() => {
      if (change.run.spec.workload?.online) this.scheduler.forecasts.observe(change.run);
      const { run } = change;
      const controller = this.scheduler.adaptive;
      if (controller && !run.remote && run.lease && holdsDocker(run.spec)) {
        if (event?.kind === "started" && run.spec.backend === "docker" && run.startedAt)
          controller.observeStart(Date.parse(run.startedAt) - Date.parse(run.lease.createdAt));
        if (event?.kind === "cleanup" && run.cleanup === "done" && run.lease.state === "released")
          controller.observeCleanup(
            Boolean(run.spec.tags.bench),
            run.state === "succeeded",
            Boolean(run.usage?.oomKilled || run.usage?.oomKills),
            holdsInference(run),
          );
      }
      this.emit("change", change);
    });
  }
}
