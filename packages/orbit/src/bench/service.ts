// Benchmark jobs: each Trial (task × method × seed) is a solve Run and a separate verify Run (or the
// solve Run's after phase, for verifiers that need its container) on the same lease model as every
// other run. BenchService owns job-level operations; the TrialMachine (trials.ts) advances trials
// when their runs change and recovers open trials from the store after a daemon restart.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { AuthEntry, AuthStore } from "../auth/index.ts";
import {
  checkedDataTree,
  checkedRecordDirectory,
  ensureDataTree,
  type OrbitPaths,
  recordRemoval,
} from "../config/paths.ts";
import {
  type AgentCatalog,
  type AgentDefinition,
  type BenchCatalog,
  type BenchCompare,
  type BenchCompatibility,
  type BenchConsolidateInput,
  type BenchConsolidateResult,
  type BenchDeleteJobInput,
  type BenchJob,
  BenchJobCheck,
  type BenchJobCursor,
  type BenchJobDetail,
  type BenchJobFilter,
  type BenchJobHeader,
  type BenchJobList,
  type BenchJobMethodsList,
  type BenchJobPoll,
  type BenchJobRecord,
  type BenchJobSubmissionInput,
  type BenchJobSummaryList,
  type Benchmark,
  type BenchReport,
  type BenchReportVersion,
  BenchRescore,
  type BenchRescoreInput,
  type BenchRescoreResult,
  BenchSplitRequest,
  type BenchSplitResult,
  BenchSubmissionIdentity,
  type BenchSubmissionLookup,
  BenchSubmissionRequestId,
  type BenchTaskList,
  type BenchTimeline,
  type BenchUsage,
  benchWaitIssue,
  CalibrationRequest,
  type CalibrationRequestInput,
  calibrationMethods,
  capabilityAllows,
  type ExperimentConfig,
  Folder,
  type FolderExportResult,
  type FolderMoveResult,
  isCliMethod,
  type Method,
  MethodAgent,
  type MethodList,
  type Outcome,
  type Run,
  type RunDeletion,
  ScheduleTraceRequest,
  sampleTasks,
  type TaskFileInput,
  type Trial,
  trialRunIds,
} from "../contracts/index.ts";
import { matchesJobDeletion } from "../contracts/metrics.ts";
import { type AgentRegistry, builtinRegistry } from "../harness/registry.ts";
import { createWithId } from "../lib/creation.ts";
import { NotFoundError, UserError } from "../lib/errors.ts";
import { nowIso } from "../lib/ids.ts";
import { VERSION } from "../lib/version.ts";
import { requireStateDisk } from "../resources/disk.ts";
import { AUTH_TEST_GROUP, type RunChange, type RunService } from "../runs/service.ts";
import type { AgentFailure } from "../sessions/index.ts";
import type { Store } from "../store/index.ts";
import { gitSource } from "../workspace/snapshot.ts";
import { catalogEntry, catalogHistory } from "./catalog.ts";
import { solveVerdict } from "./classify.ts";
import {
  benchGroup,
  consolidateOptions,
  planConsolidation,
  sameMethodSetup,
} from "./consolidate.ts";
import { experimentConfig } from "./experiment.ts";
import { exportFolder } from "./folder-export.ts";
import {
  agentBlocker,
  agentCatalog,
  agentCompatibility,
  authTests,
  compatibility,
  methodLines,
  taskMethodBlocker,
} from "./hub.ts";
import { contentReview } from "./library/content.ts";
import { BenchmarkLibrary } from "./library/index.ts";
import { usesHarbor } from "./library/preparation-recipes.ts";
import { benchmarkReviewDigest } from "./library/registry.ts";
import { freezePlan, methodAgent, type PlanningDeps } from "./planning.ts";
import { retainedSolveDigest } from "./portable.ts";
import { readSchedule } from "./schedule-worker.ts";
import { compareJobs, summarize } from "./summary.ts";
import { jobTimeline } from "./timeline.ts";

export { compareJobs, summarize } from "./summary.ts";

import { PolicyRegistry } from "../harness/policies.ts";
import { contentDigest } from "../lib/content-digest.ts";
import { assignSolveBatches } from "./batches.ts";
import { CalibrationLifecycle } from "./calibration.ts";
import type { BenchmarkRegistry } from "./library/registry.ts";
import { loadResources, resolveResources } from "./library/resources.ts";
import { trialSlots } from "./planning.ts";
import { ReportPublisher } from "./publication.ts";
import {
  readJobTaskFile,
  saveJobTaskFile,
  splitTasks,
  taskBenchmark,
  writeTaskSplit,
} from "./task-sets.ts";
import { TrialMachine } from "./trials.ts";
import { usageRows } from "./usage.ts";

async function removeStaging(
  dir: ReturnType<typeof recordRemoval>,
  leftovers: string[],
): Promise<void> {
  try {
    using directory = dir;
    await directory.remove();
  } catch {
    leftovers.push(dir.path);
  }
}

export interface BenchServiceDeps {
  store: Store;
  runs: RunService;
  registry: BenchmarkRegistry;
  paths: OrbitPaths;
  auth?: AuthStore;
  /** Agent definitions known on this node (they give the Agent argv for `agentTask` methods). */
  agents?: AgentRegistry;
  /** Command running this orbit binary; built-in adapters run as `<self> __adapter <name>`. */
  self?: string[];
  log?: (msg: string) => void;
}

export class BenchSubmissionConflict extends UserError {}
export class JobDeletionConflict extends UserError {}

export class BenchService {
  readonly policies: PolicyRegistry;
  /** Registered benchmarks, their adapters and listings, and dataset preparation. */
  readonly library: BenchmarkLibrary;
  private readonly deps: BenchServiceDeps;
  /** Agent definitions; built-ins when the caller (tests, embedders) did not supply a registry. */
  private readonly agents: AgentRegistry;
  private readonly planning: PlanningDeps;
  private readonly calibrations: CalibrationLifecycle;
  private readonly trials: TrialMachine;
  private readonly onChange = ({ run }: RunChange) => this.trials.onRun(run);
  private stopped = false;
  private readonly submissions = new Map<string, { digest: string; promise: Promise<BenchJob> }>();
  private readonly publisher: ReportPublisher;
  private pendingPolls?: { version: string; jobs: Set<string> };

  constructor(deps: BenchServiceDeps) {
    this.deps = deps;
    this.policies = new PolicyRegistry(join(deps.paths.home, "policies.json"));
    this.library = new BenchmarkLibrary(deps);
    this.agents = deps.agents ?? builtinRegistry();
    this.planning = {
      store: deps.store,
      library: this.library,
      agents: this.agents,
      auth: deps.auth,
      policies: this.policies,
    };
    this.calibrations = new CalibrationLifecycle({
      store: deps.store,
      runs: deps.runs,
      log: deps.log,
      stopped: () => this.stopped,
      cancel: (id) => this.cancel(id),
      rescore: (id, input) => this.rescore(id, input),
    });
    this.publisher = new ReportPublisher({
      store: deps.store,
      deferCalibration: (id) => this.calibrations.deferAfterTrials(id),
      log: deps.log,
    });
    this.trials = new TrialMachine({
      store: deps.store,
      runs: deps.runs,
      datasets: this.library.datasets,
      paths: deps.paths,
      auth: deps.auth,
      log: deps.log,
      calibrations: this.calibrations,
      stopped: () => this.stopped,
      benchmark: (name) => this.library.benchmark(name),
      adapter: (b) => this.library.adapter(b),
      agentDef: (m) => this.agentDef(m),
      report: (id, pendingTrial) => this.publisher.publish(id, pendingTrial),
    });
    deps.runs.on("change", this.onChange);
  }

  /**
   * Pick up trials left open by a previous daemon (after RunService has recovered its runs), in the
   * background: advancing them may call adapters, which must not hold up the daemon's start.
   */
  start(): void {
    if (this.stopped) this.deps.runs.on("change", this.onChange);
    this.stopped = false;
    this.library.preparation.recover();
    this.library.pulls.recover();
    for (const job of this.deps.store.recoveryJobs("calibration")) this.calibrations.arm(job);
    this.trials.recoverCleanup();
    this.trials.recover();
    this.publisher.start();
    // A calibration job that ended while the daemon was down still gets its rescore step.
    for (const j of this.deps.store.recoveryJobs("calibration"))
      if (j.state !== "running" && j.rescore?.state !== "done") this.calibrations.afterTrials(j.id);
  }

  stop(): void {
    this.stopped = true;
    this.deps.runs.off("change", this.onChange);
    this.trials.stop();
    this.publisher.stop();
    this.pendingPolls = undefined;
    this.library.preparation.stop();
    this.library.pulls.stop();
    this.calibrations.stop();
  }

  /** Restore cancellation and budget stop intent before RunService schedules recovered work. */
  async enforceCalibrationBudgets(): Promise<void> {
    this.trials.captureLiveRuns();
    for (const stored of this.deps.store.recoveryJobs("all")) {
      const adapter =
        stored.benchmarkSnapshot?.adapter ??
        this.library.registry.get(stored.spec.benchmark)?.adapter;
      if (
        stored.state === "cancelled" &&
        (this.trials.hasLiveRuns(stored.id) || this.deps.store.hasOpenTrials(stored.id))
      )
        await this.trials.stopRuns(this.trials.stopPlan(stored).targets);
      if (adapter === "scenario") {
        await this.cancel(stored.id);
        continue;
      }
      if (stored.spec.calibration?.mode === "policy")
        await this.calibrations.expireIfDue(stored.id);
    }
  }

  // ---- benchmarks ----

  /** Structural coverage only. Check a concrete submission for its selected credentials and files. */
  async taskList(name: string, method?: string): Promise<BenchTaskList> {
    if (method === undefined) return this.library.taskList(name);
    const agent = MethodAgent.parse(method);
    const cli = isCliMethod({ agent });
    const def = cli ? this.agents.get(agent) : null;
    if (cli && !def) throw new UserError(`unknown Agent ${agent}`);
    const listing = await this.library.taskList(name);
    const caps = listing.capabilities;
    const blocked = def
      ? agentBlocker(def, caps?.methods, caps?.requires ?? [], caps?.solveBackend)
      : caps && !capabilityAllows(caps.methods, agent)
        ? `${name} does not support ${agent} methods`
        : null;
    const tasks = listing.tasks.map((task) => {
      if (!task.supported) return task;
      const reason = blocked ?? taskMethodBlocker(task, agent);
      return reason ? { ...task, supported: false, reason } : task;
    });
    return { ...listing, tasks, checkedMethod: agent };
  }

  async split(name: string, input: unknown): Promise<BenchSplitResult> {
    const request = BenchSplitRequest.parse(input);
    const b = this.library.benchmark(name);
    const info = await this.library.infoOf(b, { pinInputs: false });
    const fingerprint = taskBenchmark(b, info, await gitSource(b.path));
    return writeTaskSplit(this.deps.paths, request, splitTasks(info.tasks, request, fingerprint));
  }

  // ---- jobs ----

  jobRecord(id: string): BenchJobRecord {
    const job = this.deps.store.getJob(id);
    if (!job) throw new NotFoundError(`bench job not found: ${id}`);
    return { job };
  }

  taskFile(id: string): TaskFileInput {
    return readJobTaskFile(this.deps.paths, this.jobRecord(id).job);
  }

  async check(
    input: BenchJobSubmissionInput,
    opts: { folder?: string } = {},
  ): Promise<BenchJobCheck> {
    await requireStateDisk(this.deps.paths, true);
    const { job } = await freezePlan(this.planning, input, opts);
    return BenchJobCheck.parse({
      ...contentReview(job),
      workload: job.spec.workload,
      benchmark: job.spec.benchmark,
      tasks: job.spec.tasks,
      taskSet: job.taskSet,
      revisions: job.revisions,
    });
  }

  async submit(input: BenchJobSubmissionInput, opts: { folder?: string } = {}): Promise<BenchJob> {
    if (input?.requestId === undefined) return this.createSubmission(input, opts);
    const requestId = BenchSubmissionRequestId.parse(input.requestId);
    const folder = Folder.parse(opts.folder ?? "");
    const snapshot = structuredClone(input);
    const body = { ...snapshot };
    delete body.requestId;
    const submission = { requestId, payloadDigest: contentDigest({ body, folder }) };
    return this.submitPrepared(submission, () => snapshot, { folder });
  }

  /** Domain requests bind their identity before resolving mutable registration or source inputs. */
  async submitPrepared(
    identity: BenchSubmissionIdentity,
    prepare: () => BenchJobSubmissionInput | Promise<BenchJobSubmissionInput>,
    opts: { folder?: string } = {},
  ): Promise<BenchJob> {
    const submission = BenchSubmissionIdentity.parse(identity);
    const { requestId } = submission;
    const accepted = this.acceptedSubmission(submission);
    if (accepted) return accepted;
    const pending = this.submissions.get(requestId);
    if (pending) {
      if (pending.digest !== submission.payloadDigest)
        throw new BenchSubmissionConflict(
          "requestId already belongs to a different evaluation request",
        );
      return pending.promise;
    }
    const promise = Promise.resolve().then(async () =>
      this.createSubmission(await prepare(), opts, submission),
    );
    this.submissions.set(requestId, { digest: submission.payloadDigest, promise });
    try {
      return await promise;
    } finally {
      this.submissions.delete(requestId);
    }
  }

  submission(requestId: string): BenchSubmissionLookup {
    return { job: this.deps.store.jobBySubmission(BenchSubmissionRequestId.parse(requestId)) };
  }

  private acceptedSubmission(identity: BenchSubmissionIdentity): BenchJob | null {
    const accepted = this.deps.store.jobBySubmission(identity.requestId);
    if (accepted && accepted.submission?.payloadDigest !== identity.payloadDigest)
      throw new BenchSubmissionConflict(
        "requestId already belongs to a different evaluation request",
      );
    return accepted;
  }

  private async createSubmission(
    input: BenchJobSubmissionInput,
    opts: { folder?: string },
    submission?: BenchSubmissionIdentity,
  ): Promise<BenchJob> {
    await requireStateDisk(this.deps.paths);
    const plan = await freezePlan(this.planning, input, opts, submission);
    // An adapter may take longer than the cached disk reading to prepare a plan.
    await requireStateDisk(this.deps.paths);
    return createWithId(ensureDataTree(this.deps.paths, "bench"), (id, keep, reservation) => {
      const job = { ...plan.job, id };
      const { spec } = job;
      const created: Trial[] = [];
      if (plan.tasksFile) saveJobTaskFile(this.deps.paths, job, plan.tasksFile);
      const accepted = this.deps.store.tx(() => {
        const existing = submission && this.acceptedSubmission(submission);
        if (existing) return existing;
        this.deps.store.putJob(job, "create");
        this.deps.store.afterCommit(keep);
        if (!plan.tasksFile) this.trials.reserveStaging(id, reservation);
        let n = 0;
        const slots = trialSlots(spec);
        for (const { sample, method } of slots) {
          const t: Trial = {
            ...sample,
            id: `${job.id}.${String(++n).padStart(5, "0")}`,
            jobId: job.id,
            method: method.name,
            state: "pending",
            solveRunId: null,
            verifyRunId: null,
            issues: [],
            outcome: null,
            history: [],
            createdAt: job.createdAt,
            endedAt: null,
          };
          created.push(t);
        }
        assignSolveBatches(job, created);
        this.deps.store.createTrials(created);
        return null;
      });
      if (accepted) return accepted;
      this.calibrations.arm(job);
      this.trials.advanceAll(created.map((trial) => trial.id));
      return job;
    });
  }

  /** The Agent definition a method names; `external`/`oracle`/`empty` never reach a definition. */
  private agentDef(m: Method): AgentDefinition {
    const def = methodAgent({ agents: this.agents }, m);
    if (!def) throw new UserError(`${m.name}: unknown Agent ${m.agent}`);
    return def;
  }

  /** Per-Run requests, usage and timestamps of a job, for scheduling analysis and replay. */
  timeline(id: string): BenchTimeline {
    const { job } = this.jobRecord(id);
    return jobTimeline(
      job,
      this.deps.runs.groupRuns(benchGroup(job.id)),
      (runId) => this.deps.store.timingEvents(runId),
      this.deps.store.trialRecords(id, "links"),
      () => this.deps.store.reportVersions(id, "latest")[0],
    );
  }

  private scheduleReaders = 0;
  async scheduleTrace(input: unknown, signal?: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
    const request = ScheduleTraceRequest.parse(input);
    if (this.scheduleReaders >= 2)
      throw new UserError(
        "Two schedule exports are already in progress. Retry after one finishes.",
      );
    this.scheduleReaders++;
    try {
      return await readSchedule(this.deps.paths, request, signal);
    } finally {
      this.scheduleReaders--;
    }
  }

  private jobTrials(id: string, table = false) {
    const { job } = this.jobRecord(id);
    const { store } = this.deps;
    const trials =
      table && !job.spec.calibration
        ? Array.from(store.trialRecords(id, "links"))
        : store.trials(id);
    return { job, trials };
  }

  job(id: string, table = false): BenchJobDetail {
    const { job, trials } = this.jobTrials(id, table);
    return this.detail(job, trials);
  }

  pollJob(id: string, table = false): BenchJobPoll {
    const { store } = this.deps;
    const state = store.jobState(id);
    if (!state) throw new NotFoundError(`bench job not found: ${id}`);
    const pending = { status: "pending" as const, jobId: id };
    if (state === "running") return pending;
    // A rollback can leave total_changes unchanged from an uncommitted read.
    const version = store.db.isTransaction ? null : store.readVersion();
    if (version && this.pendingPolls?.version === version && this.pendingPolls.jobs.has(id))
      return pending;
    const open = store.hasOpenTrials(id);
    const result = table && !open ? this.jobTrials(id, true) : undefined;
    const trials = open
      ? Array.from(store.trialRecords(id, "links"))
      : (result?.trials ?? store.trials(id));
    const ids = new Set(trials.flatMap(trialRunIds));
    const issue = benchWaitIssue(id, trials, store.runCompletions(ids));
    if (issue?.status === "cleanup_failed") return issue;
    if (issue || store.hasActiveLeaseFor(ids)) {
      if (version) {
        if (this.pendingPolls?.version !== version)
          this.pendingPolls = { version, jobs: new Set() };
        if (this.pendingPolls.jobs.size < 256) this.pendingPolls.jobs.add(id);
      }
      return pending;
    }
    const { job } = result ?? this.jobRecord(id);
    return { status: "ready", detail: this.detail(job, trials) };
  }

  private detail(job: BenchJob, trials: Trial[]): BenchJobDetail {
    const calibration = this.calibrations.report(job, trials);
    return { ...this.summarized(job, trials), ...(calibration ? { calibration } : {}) };
  }

  private summarized(job: BenchJob, trials: Trial[]) {
    return {
      job,
      trials,
      summary: summarize(
        job.spec.methods.map((m) => m.name),
        trials,
        job.metrics,
        job.official,
      ),
    };
  }

  /** Export one job at a time so the whole folder's trials never accumulate in memory. */
  private *experimentDetails(ids: string[]) {
    const { store } = this.deps;
    for (const id of new Set(ids)) {
      const { job } = this.jobRecord(id);
      // History omits official scores. Legacy jobs also need trials to recover the task order.
      if (job.official || !job.spec.tasks.length)
        yield this.summarized(job, store.comparisonTrials(id));
      else yield { job, summary: store.historySummaries([job]).get(id) ?? [] };
    }
  }

  /** What the jobs ran with (benchmark, dataset versions, Agent releases) and how to rerun them. */
  experimentConfig(ids: string[]): ExperimentConfig {
    if (!ids.length) throw new UserError("name at least one job");
    return experimentConfig(this.experimentDetails(ids), {
      version: VERSION,
      node: this.deps.runs.nodeName,
      exportedAt: nowIso(),
    });
  }

  // ---- calibration and catalog (design §7.7, §7.8) ----

  /**
   * Start a calibration job: sampled (or given) tasks × the calibration methods the benchmark
   * admits × seeds. Its report is part of the job detail; the daemon rescores it once it ends.
   */
  async calibrate(input: CalibrationRequestInput): Promise<BenchJob> {
    const parsed = CalibrationRequest.safeParse(input);
    if (!parsed.success) {
      const policy = input && typeof input === "object" && "policyRef" in input;
      const issues = parsed.error.issues.flatMap((issue) =>
        issue.code === "invalid_union" ? (issue.errors.at(policy ? -1 : 0) ?? [issue]) : [issue],
      );
      throw new UserError(issues.map((issue) => issue.message).join("; "));
    }
    const { requestId, ...request } = parsed.data;
    if (requestId)
      return this.submitPrepared(
        {
          requestId,
          payloadDigest: contentDigest({ operation: "benchmark-calibration", request }),
        },
        () => this.prepareCalibration(request),
      );
    return this.submit(await this.prepareCalibration(request));
  }

  private async prepareCalibration(r: CalibrationRequest): Promise<BenchJobSubmissionInput> {
    if ("policyRef" in r)
      return {
        name: `policy check ${r.benchmark} / ${r.policyRef}`,
        benchmark: r.benchmark,
        methods: [{ name: "policy", agent: "policy", policyRef: r.policyRef }],
        samplePlan: r.samplePlan,
        batchSize: r.samplePlan.items.length,
        calibration: { mode: "policy", budgetMin: r.budgetMin, rescore: r.rescore },
        timeoutMin: Math.min(r.timeoutMin ?? r.budgetMin, r.budgetMin),
      };
    const b = this.library.benchmark(r.benchmark);
    const info = await this.library.currentInfo(b);
    if (!info)
      throw new UserError(
        `${b.name}: registration changed while listing tasks. Retry calibration.`,
      );
    const oracle = r.oracle && info.capabilities?.calibration?.oracle !== "none";
    const tasks = r.tasks.length ? r.tasks : sampleTasks(info.tasks, r.sample, r.suite, oracle);
    if (!tasks.length) throw new UserError(`${r.benchmark} has no supported tasks to calibrate`);
    const methods = calibrationMethods(info.capabilities, r.oracle);
    if (!methods.length) throw new UserError(`${r.benchmark} admits neither empty nor oracle`);
    const selected = new Set(tasks);
    const noOracle = info.tasks
      .filter((t) => t.tags.oracle && t.tags.oracle !== "full" && selected.has(t.id))
      .map((t) => t.id);
    const taskIds = info.tasks.map((task) => task.id);
    const overrides = b.resources
      ? resolveResources(loadResources(b.resources), taskIds, taskIds)
      : null;
    return {
      expectedBenchmarkDigest: benchmarkReviewDigest(b, overrides),
      ...(info.benchmarkContent && {
        expectedBenchmarkContentDigest: info.benchmarkContent.digest,
      }),
      name: `calibrate ${r.benchmark}`,
      benchmark: r.benchmark,
      tasks,
      methods: methods.map((m) => ({ name: m, agent: m as "empty" | "oracle" })),
      seeds: r.seeds,
      calibration: { noOracle, rescore: r.rescore },
      ...(r.timeoutMin ? { timeoutMin: r.timeoutMin } : {}),
    };
  }

  private catalogEvidence(refresh: string[] = []) {
    const benchmarks = this.library.registry.list();
    const jobs = this.deps.store.benchmarkJobs(benchmarks.map((b) => b.name));
    const setups = benchmarks.map((benchmark) => {
      this.library.refreshListing(benchmark, refresh.includes(benchmark.name));
      return { benchmark, listing: this.library.listing(benchmark) };
    });
    return { benchmarks, setups, jobs };
  }

  /** Product support plus local registrations and their separate execution evidence. */
  catalog(refresh: string[] = []): BenchCatalog {
    const { benchmarks, setups, jobs } = this.catalogEvidence(refresh);
    const byBenchmark = Map.groupBy(jobs, (j) => j.spec.benchmark);
    const histories = setups.map(({ benchmark, listing }) =>
      catalogHistory(benchmark, listing, byBenchmark.get(benchmark.name) ?? []),
    );
    const latest = new Set<string>();
    for (const { groups } of histories)
      for (const group of groups.values()) latest.add(group.latest.id);
    const summaries = this.deps.store.historySummaries(jobs.filter((job) => latest.has(job.id)));
    const entries = histories.map((history) => {
      const matching = history.matching.filter((job) => job.spec.calibration);
      const selected = [
        ...matching.filter((j) => j.spec.calibration?.mode !== "policy").slice(0, 5),
        ...matching.filter((j) => j.spec.calibration?.mode === "policy").slice(0, 5),
      ];
      const calibrations = selected
        .map(({ id }) =>
          this.calibrations.report(this.jobRecord(id).job, this.deps.store.trials(id)),
        )
        .filter((r) => r !== null);
      return catalogEntry(history, summaries, calibrations);
    });
    return { entries, supported: this.library.supported(benchmarks) };
  }

  /** Every Agent with its wiring, profiles, evidence and use (design §5). */
  async agentCatalog(): Promise<AgentCatalog> {
    const infos = await Promise.all(this.agents.list().map((d) => this.agents.info(d)));
    const profiles = this.deps.auth?.list() ?? [];
    const runs = profiles.length
      ? this.deps.store.listRuns({ group: AUTH_TEST_GROUP, limit: 500 })
      : [];
    const passed = (r: Run) => {
      if (r.state !== "succeeded") return false;
      try {
        return readFileSync(this.deps.runs.dirs(r.id).log, "utf8").includes("ORBIT_AUTH_OK");
      } catch {
        return false;
      }
    };
    const jobs = this.deps.store.agentJobs();
    return agentCatalog(
      infos,
      this.withSummaries(
        jobs,
        jobs.filter((j) => j.spec.methods.some(isCliMethod)),
      ),
      profiles,
      authTests(runs, profiles, passed),
      (job, methods) => this.deps.store.latestValidTrial(job, methods),
    );
  }

  async benchmarkCompatibility(name: string): Promise<BenchCompatibility> {
    const info = await this.library.previewInfo(this.library.benchmark(name));
    const defs = this.agents.list();
    const profiles = this.deps.auth?.list() ?? [];
    return {
      checked: { benchmark: name, at: nowIso() },
      agents: defs.map((d) => d.name),
      rows: [
        {
          benchmark: name,
          cells: Object.fromEntries(
            defs.map((def) => [
              def.name,
              agentCompatibility(def, info.capabilities, profiles, info.tasks),
            ]),
          ),
        },
      ],
    };
  }

  /** Which CLI Agent can take which registered benchmark, by the submission checks. */
  compatibility(): BenchCompatibility {
    const { setups, jobs } = this.catalogEvidence();
    const cli = jobs.filter((j) => !j.spec.calibration && j.spec.methods.some(isCliMethod));
    return compatibility(
      this.agents.list(),
      setups,
      this.withSummaries(jobs, cli),
      this.deps.auth?.list() ?? [],
    );
  }

  /** Method lines with revisions and results compared with the previous revision. */
  methods(metric?: string): MethodList {
    return {
      methods: methodLines(
        this.withSummaries(this.deps.store.methodJobs()),
        (id) => this.deps.store.comparisonTrials(id),
        (job) => {
          const latest = this.currentReport(job.id, job.state, !!job.reportDue);
          return latest ? [latest] : [];
        },
        metric,
      ),
    };
  }

  private withSummaries<T extends BenchJobHeader>(jobs: T[], selected = jobs) {
    const summaries = this.deps.store.historySummaries(selected);
    return jobs.map((job) => ({ ...job, summary: summaries.get(job.id) ?? [] }));
  }

  jobs(limit = 200, filter: Omit<BenchJobFilter, "limit"> = {}): BenchJobList {
    const { jobs, next } = this.jobPage(limit, (count) => this.deps.store.listJobs(count, filter));
    return { jobs: this.withSummaries(jobs), next };
  }

  jobSummaries(limit = 200, filter: Omit<BenchJobFilter, "limit"> = {}): BenchJobSummaryList {
    const { jobs, next } = this.jobKeys(limit, filter);
    return { jobs: this.deps.store.summarizedJobs(jobs), next };
  }

  jobMethods(limit = 200, filter: Omit<BenchJobFilter, "limit"> = {}): BenchJobMethodsList {
    const { jobs, next } = this.jobKeys(limit, filter);
    return { jobs: this.deps.store.jobMethods(jobs), next };
  }

  private jobKeys(limit: number, filter: Omit<BenchJobFilter, "limit">) {
    return this.jobPage(limit, (count) => this.deps.store.listJobKeys(count, filter));
  }

  private jobPage<T extends BenchJobCursor>(limit: number, read: (count: number) => T[]) {
    const page = read(limit > 0 ? limit + 1 : limit);
    const more = limit > 0 && page.length > limit;
    const jobs = more ? page.slice(0, limit) : page;
    const last = jobs.at(-1);
    return {
      jobs,
      next: more && last ? { createdAt: last.createdAt, id: last.id } : null,
    };
  }

  compare(ids: string[]): BenchCompare {
    if (ids.length === 0) throw new UserError("no jobs to compare");
    if (new Set(ids).size !== ids.length) throw new UserError("a job is listed more than once");
    return compareJobs(
      ids.map((id) => ({ ...this.jobRecord(id), trials: this.deps.store.comparisonTrials(id) })),
      (id) => this.deps.store.reportRun(id),
    );
  }

  /**
   * File runs and bench jobs in a folder. A job takes its runs along, and a run of a bench trial
   * moves with its whole job, so a job and its runs are always in one folder.
   */
  move(ids: string[], folder: string): FolderMoveResult {
    const { store } = this.deps;
    const jobs = new Map<string, BenchJob>();
    const runIds = new Set<string>();
    for (const id of new Set(ids)) {
      const jobId = store.hasJob(id) ? id : store.jobIdByRun(id);
      const owner = jobId && (jobs.get(jobId) ?? store.getJob(jobId));
      if (owner) jobs.set(owner.id, owner);
      else if (this.deps.runs.get(id)) runIds.add(id);
      else throw new NotFoundError(`no run or bench job ${id}`);
    }
    for (const job of jobs.values()) {
      for (const trial of store.trialRecords(job.id, "links")) {
        for (const id of trialRunIds(trial)) runIds.add(id);
      }
    }
    const runs = [...runIds];
    store.tx(() => {
      for (const job of jobs.values()) store.putJob({ ...job, folder });
      this.deps.runs.setFolder(runs, folder);
    });
    return { runs, jobs: [...jobs.keys()] };
  }

  exportFolder(folder: string, dest: string): Promise<FolderExportResult> {
    return exportFolder(this.deps, folder, dest);
  }

  /** Measured solve use per task over the given jobs, with suggested resources (never applied). */
  usage(ids: string[]): BenchUsage {
    if (ids.length === 0) throw new UserError("no jobs given");
    return {
      jobs: ids,
      rows: usageRows(
        ids.map((id) => ({ ...this.jobRecord(id), trials: this.deps.store.trialRecords(id) })),
        (id) => this.deps.runs.get(id),
      ),
    };
  }

  /** Merge retries without selecting by score; failed solve replacement requires explicit opt-in. */
  async consolidate(id: string, input: BenchConsolidateInput): Promise<BenchConsolidateResult> {
    const f = consolidateOptions(id, input);
    const sources = f.sources;
    const failures = new Map<string, AgentFailure>();
    const checked = new Set<string>();
    for (const jobId of [id, ...sources]) {
      const snapshot = this.jobTrials(jobId);
      if (snapshot.trials.some((t) => t.state !== "done" || this.trials.isBusy(t.id)))
        throw new UserError(`job ${jobId} has active trials`);
      for (const t of snapshot.trials) {
        if (!t.solveRunId || checked.has(t.solveRunId)) continue;
        checked.add(t.solveRunId);
        const run = this.deps.runs.get(t.solveRunId);
        if (!run) continue;
        const failure = await this.trials.agentFailure(run);
        if (failure) failures.set(run.id, failure);
      }
    }
    // Reload after reading session files; validate ownership and terminal state before any mutation.
    const target = this.jobTrials(id);
    const donors = sources.map((source) => this.jobTrials(source));
    const all = [target, ...donors];
    const references = new Map<string, Set<string>>();
    for (const d of all) {
      if (d.trials.some((t) => t.state !== "done" || this.trials.isBusy(t.id)))
        throw new UserError(`job ${d.job.id} has active trials`);
      for (const t of d.trials)
        for (const rid of trialRunIds(t)) {
          const trials = references.get(rid) ?? new Set<string>();
          trials.add(t.id);
          references.set(rid, trials);
        }
    }
    const oldRuns = new Map<string, Run>();
    for (const [rid, trials] of references) {
      const run = this.deps.runs.get(rid);
      if (!run) throw new UserError(`missing run ${rid}`);
      const blocker = this.deps.runs.deleteBlocker(run, true);
      if (blocker) throw new UserError(blocker);
      const owners = this.deps.store.trialIdsByRun(rid);
      if (owners.length !== trials.size || owners.some((owner) => !trials.has(owner)))
        throw new UserError(`inconsistent run ownership: ${rid}`);
      oldRuns.set(rid, run);
    }
    const benchmarks = new Map<string, Benchmark>();
    const profiles = new Map<string, AuthEntry>();
    if (f.allowTransportDifferences) {
      for (const { job } of donors) {
        if (sameMethodSetup(target.job, job)) continue;
        for (const name of [target.job.spec.benchmark, job.spec.benchmark]) {
          const b = this.library.registry.get(name);
          if (b) benchmarks.set(name, b);
        }
        for (const [i, method] of target.job.spec.methods.entries()) {
          const other = job.spec.methods[i];
          if (method.auth === other?.auth) continue;
          for (const name of [method.auth, other?.auth]) {
            const entry = name ? this.deps.auth?.get(name) : null;
            if (entry && name) profiles.set(name, entry);
          }
        }
      }
    }
    const { job, trials, moved, ...out } = planConsolidation({
      target,
      donors,
      reportRevisions: new Map(
        all.map(({ job }) => [job.id, this.deps.store.latestReportRevision(job.id)]),
      ),
      oldRuns,
      failures,
      flags: f,
      transport: { benchmarks, profiles },
    });
    if (f.dryRun) return out;
    checkedDataTree(this.deps.paths, "bench");
    checkedDataTree(this.deps.paths, "runs");
    using scope = new DisposableStack();
    const staging = sources.map((source) => recordRemoval(scope, this.deps.paths, "bench", source));
    for (const runId of out.removedRuns) checkedRecordDirectory(this.deps.paths, "runs", runId);
    // No await between validation and this transaction: concurrent HTTP mutations cannot interleave.
    for (const { job: original } of all) this.publisher.beforeChange(original);
    job.reportDue = { reason: "consolidate" };
    const deleted = await this.deps.runs.delete(out.removedRuns, {
      replaceTrials: () => {
        this.deps.store.consolidateJob(job, trials, sources, moved);
        this.deps.store.afterCommit(() => this.publisher.publish(id));
      },
    });
    out.leftovers = deleted.leftovers;
    for (const dir of staging) await removeStaging(dir, out.leftovers);
    return out;
  }

  /**
   * Delete a finished or cancelled job: its trials, all their solve and verify runs (with their
   * directories) and its staging files. Irreversible; refused while any of its runs is not done.
   */
  async deleteJob(id: string, expected?: BenchDeleteJobInput): Promise<RunDeletion> {
    const job = this.deps.store.getJob(id);
    if (!job) throw new NotFoundError(`bench job not found: ${id}`);
    if (job.state === "running") throw new UserError(`bench job ${id} is running; cancel it first`);
    const ids = new Set<string>();
    let trialCount = 0;
    for (const trial of this.deps.store.trialRecords(id)) {
      trialCount++;
      if (this.trials.isBusy(trial.id))
        throw new UserError(`bench job ${id} is still being updated; try again shortly`);
      for (const runId of trialRunIds(trial)) ids.add(runId);
    }
    // Keep this check and the deletion transaction in a single synchronous turn.
    if (expected && !matchesJobDeletion(expected, ids, trialCount))
      throw new JobDeletionConflict(
        `Job ${id} changed since confirmation. Refresh and review it before deleting.`,
      );
    using scope = new DisposableStack();
    const staging = recordRemoval(scope, this.deps.paths, "bench", id);
    const out = await this.deps.runs.delete(ids, { jobId: id });
    await removeStaging(staging, out.leftovers);
    return out;
  }

  /**
   * Score finished trials again without rerunning the Agent: each keeps its solve run, gets a new
   * verify run (the adapter builds it from the saved solve output) and a new outcome; the previous
   * verify run and outcome move to `history`. Only for jobs that are no longer running.
   */
  rescore(id: string, input: BenchRescoreInput = {}): BenchRescoreResult {
    const job = this.deps.store.getJob(id);
    if (!job) throw new NotFoundError(`bench job not found: ${id}`);
    if (job.benchmarkSnapshot?.adapter === "scenario")
      throw new UserError("Scenario workflow has been retired; historical results remain readable");
    if (job.state === "running")
      throw new UserError(`bench job ${id} is running; rescore it once it has ended`);
    // Old Harbor snapshots advertised evidence rescore. Reject before archiving the outcome.
    if (
      job.capabilities?.rescore === "none" ||
      (job.benchmarkSnapshot && usesHarbor(job.benchmarkSnapshot.adapter))
    )
      throw new UserError(`bench job ${id} does not support rescoring`);
    const f = BenchRescore.parse(input);
    if (this.deps.store.hasOpenTrials(id))
      throw new UserError(`bench job ${id} has active trials; wait for them to finish`);
    this.publisher.beforeChange(job);
    // Task and method filters must still be checked against the whole job.
    const all = this.deps.store.trials(
      id,
      f.tasks.length || f.methods.length ? undefined : f.trials,
    );
    const unknown: string[] = [];
    const selection = (field: "task" | "method" | "id", values: string[]) => {
      if (!values.length) return null;
      const missing = new Set(values);
      for (const t of all) missing.delete(t[field]);
      for (const value of values)
        if (missing.has(value)) unknown.push(`${field === "id" ? "trial" : field} ${value}`);
      return new Set(values);
    };
    const tasks = selection("task", f.tasks);
    const methods = selection("method", f.methods);
    const trials = selection("id", f.trials);
    if (unknown.length) throw new UserError(`not in job ${id}: ${unknown.join(", ")}`);
    this.calibrations.settle(job);
    const out: BenchRescoreResult = { trials: [], skipped: [] };
    const ready: Trial[] = [];
    for (const t of all) {
      if (tasks && !tasks.has(t.task)) continue;
      if (methods && !methods.has(t.method)) continue;
      if (trials && !trials.has(t.id)) continue;
      const why = this.rescoreBlocker(t);
      if (why) {
        out.skipped.push({ trial: t.id, reason: why });
        continue;
      }
      ready.push(t);
    }
    this.deps.store.tx(() => {
      for (const t of ready) {
        t.history = [
          ...t.history,
          { verifyRunId: t.verifyRunId, outcome: t.outcome as Outcome, endedAt: t.endedAt },
        ];
        t.verifyRunId = null;
        t.outcome = null;
        t.endedAt = null;
        t.state = "solving";
        this.deps.store.putTrial(t);
        out.trials.push(t.id);
      }
      if (out.trials.length === 0)
        throw new UserError(
          `nothing to rescore${out.skipped.length ? `: ${out.skipped.map((x) => `${x.trial} ${x.reason}`).join("; ")}` : ""}`,
        );
      this.trials.reserveStaging(id);
      this.deps.store.afterCommit(() => this.trials.advanceAll(out.trials));
    });
    return out;
  }

  /** Why a trial cannot be scored again, or null. */
  private rescoreBlocker(t: Trial): string | null {
    if (t.state !== "done" || !t.outcome || this.trials.isBusy(t.id)) return "is not finished";
    const solve = t.solveRunId ? this.deps.runs.get(t.solveRunId) : null;
    if (!solve) return "has no solve run";
    if (solve.remote && !retainedSolveDigest(solve))
      return `solve output not retained from ${solve.node}`;
    if (!solveVerdict(solve).verify && !this.trials.hasEpisodeEvidence(t, solve))
      return `solve run ${solve.state}; nothing to verify`;
    if (solve.spec.after) return "verified in the solve environment, which is gone";
    if (t.verification?.by === "runner")
      return "verified by its upstream runner, which Orbit cannot rerun";
    if (!existsSync(this.deps.runs.dirs(solve.id).output)) return "solve output is gone";
    return null;
  }

  async cancel(id: string): Promise<BenchJob> {
    const job = this.deps.store.getJob(id);
    if (!job) throw new NotFoundError(`bench job not found: ${id}`);
    const policyCheck = job.spec.calibration?.mode === "policy";
    if (job.state !== "running" && !(policyCheck && !job.calibrationExecutionEndedAt)) return job;
    job.state = "cancelled";
    // A policy check ends only once its Runs are cleaned up (CalibrationLifecycle.settle).
    if (!policyCheck) job.endedAt = nowIso();
    const { targets, pending } = this.trials.stopPlan(job);
    let stopping: Promise<void> | undefined;
    this.deps.store.tx(() => {
      this.deps.store.putJob(job);
      this.deps.runs.markQueuedStops(targets);
      this.deps.store.afterCommit(() => {
        if (policyCheck) this.calibrations.disarm(id);
        stopping = this.trials.stopRuns(targets).then(() => {
          if (this.stopped) return;
          this.trials.advanceAll(pending);
          if (policyCheck && !pending.length) this.calibrations.afterTrials(id);
        });
      });
    });
    await stopping;
    return job;
  }

  /** Historical revisions remain readable while a newer result is pending. */
  reportVersions(id: string): BenchReportVersion[] {
    if (!this.deps.store.hasJob(id)) throw new NotFoundError(`bench job not found: ${id}`);
    return this.deps.store.reportVersions(id);
  }

  reports(id: string): BenchReport[] {
    if (!this.deps.store.hasJob(id)) throw new NotFoundError(`bench job not found: ${id}`);
    return this.deps.store.reports(id);
  }

  report(id: string, revision?: number, cached?: BenchReport): BenchReport | null {
    const { store } = this.deps;
    if (
      cached?.jobId === id &&
      revision === cached.revision &&
      store.hasReport(id, revision, false)
    )
      return cached;
    const state = store.jobState(id);
    if (!state) throw new NotFoundError(`bench job not found: ${id}`);
    if (revision !== undefined) return store.report(id, revision, "view");
    return this.currentReport(id, state, store.hasDueReport(id), cached);
  }

  private currentReport(
    id: string,
    state: BenchJob["state"],
    due: boolean,
    cached?: BenchReport,
  ): BenchReport | null {
    const { store } = this.deps;
    if (state === "running" || due || store.hasOpenTrials(id)) return null;
    if (cached?.jobId === id && store.hasReport(id, cached.revision, true)) return cached;
    return store.latestReport(id);
  }
}
