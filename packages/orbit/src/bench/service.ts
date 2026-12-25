// Benchmark jobs: each Trial (task × method × seed) is a solve Run and a separate verify Run (or the
// solve Run's after phase, for verifiers that need its container) on the same lease model as every
// other run. BenchService owns job-level operations; the TrialMachine (trials.ts) advances trials
// when their runs change and recovers open trials from the store after a daemon restart.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { cp, mkdtemp, realpath, rename, rm } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { AuthEntry, AuthStore } from "../auth/index.ts";
import type { OrbitPaths } from "../config/paths.ts";
import {
  type AgentCatalog,
  type AgentDefinition,
  type BenchCatalog,
  type BenchCompare,
  type BenchCompatibility,
  type BenchConsolidateInput,
  type BenchConsolidateResult,
  type BenchJob,
  BenchJobCheck,
  type BenchJobDetail,
  type BenchJobFilter,
  type BenchJobList,
  type BenchJobSubmissionInput,
  type Benchmark,
  type BenchReport,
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
import { type AgentRegistry, builtinRegistry } from "../harness/registry.ts";
import { NotFoundError, UserError } from "../lib/errors.ts";
import { nowIso } from "../lib/ids.ts";
import { pinInput } from "../lib/input-pins.ts";
import { VERSION } from "../lib/version.ts";
import { dirBytes } from "../records/index.ts";
import { AUTH_TEST_GROUP, type RunService } from "../runs/service.ts";
import type { AgentFailure } from "../sessions/index.ts";
import type { Store } from "../store/index.ts";
import { gitSource } from "../workspace/snapshot.ts";
import { catalogEntry } from "./catalog.ts";
import { solveVerdict } from "./classify.ts";
import {
  benchGroup,
  consolidateOptions,
  planConsolidation,
  sameMethodSetup,
} from "./consolidate.ts";
import { experimentConfig } from "./experiment.ts";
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
import { benchmarkReviewDigest, jobMatchesRegistration } from "./library/registry.ts";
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
  private stopped = false;
  private readonly submissions = new Map<string, { digest: string; promise: Promise<BenchJob> }>();
  private readonly publisher: ReportPublisher;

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
      getRun: (id) => deps.runs.get(id),
      calibration: (id) => this.calibrations.afterTrials(id),
      log: deps.log,
    });
    this.trials = new TrialMachine({
      store: deps.store,
      runs: deps.runs,
      paths: deps.paths,
      auth: deps.auth,
      log: deps.log,
      calibrations: this.calibrations,
      stopped: () => this.stopped,
      benchmark: (name) => this.library.benchmark(name),
      adapter: (b) => this.library.adapter(b),
      agentDef: (m) => this.agentDef(m),
      report: (id) => this.publisher.publish(id),
    });
    deps.runs.on("change", ({ run }) => this.trials.onRun(run));
  }

  /**
   * Pick up trials left open by a previous daemon (after RunService has recovered its runs), in the
   * background: advancing them may call adapters, which must not hold up the daemon's start.
   */
  start(): void {
    this.stopped = false;
    this.library.preparation.recover();
    this.library.pulls.recover();
    for (const job of this.deps.store.recoveryJobs()) this.calibrations.arm(job);
    for (const t of this.deps.store.pendingTrialCleanup()) {
      if (this.trials.reconcileCleanup(t))
        this.deps.log?.(`bench trial ${t.id}: repaired outcome cleanup`);
    }
    this.trials.advanceAll(this.deps.store.openTrials().map((t) => t.id));
    this.publisher.start();
    // A calibration job that ended while the daemon was down still gets its rescore step.
    for (const j of this.deps.store.recoveryJobs())
      if (j.spec.calibration && j.state !== "running" && j.rescore?.state !== "done")
        if (!this.deps.store.hasOpenTrials(j.id)) this.calibrations.afterTrials(j.id);
  }

  stop(): void {
    this.stopped = true;
    this.publisher.stop();
    this.library.preparation.stop();
    this.library.pulls.stop();
    this.calibrations.stop();
  }

  /** Restore cancellation and budget stop intent before RunService schedules recovered work. */
  async enforceCalibrationBudgets(): Promise<void> {
    this.trials.captureLiveRuns();
    for (const stored of this.deps.store.recoveryJobs()) {
      const adapter =
        stored.benchmarkSnapshot?.adapter ??
        this.library.registry.get(stored.spec.benchmark)?.adapter;
      if (
        stored.state === "cancelled" &&
        (this.trials.hasLiveRuns(stored.id) || this.deps.store.hasOpenTrials(stored.id))
      )
        await this.trials.stopRuns(stored, this.deps.store.trials(stored.id));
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
    const info = await this.library.infoOf(b);
    const fingerprint = taskBenchmark(b, info, await gitSource(b.path));
    return writeTaskSplit(this.deps.paths, request, splitTasks(info.tasks, request, fingerprint));
  }

  // ---- jobs ----

  taskFile(id: string): TaskFileInput {
    const job = this.deps.store.getJob(id);
    if (!job) throw new NotFoundError(`bench job not found: ${id}`);
    return readJobTaskFile(this.deps.paths, job);
  }

  async check(
    input: BenchJobSubmissionInput,
    opts: { folder?: string } = {},
  ): Promise<BenchJobCheck> {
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
    const { job, tasksFile } = await freezePlan(this.planning, input, opts, submission);
    const spec = job.spec;
    let n = 0;
    const ids: string[] = [];
    const created: Trial[] = [];
    if (tasksFile) saveJobTaskFile(this.deps.paths, job, tasksFile);
    let accepted: BenchJob | null = null;
    try {
      accepted = this.deps.store.tx(() => {
        const existing = submission && this.acceptedSubmission(submission);
        if (existing) return existing;
        this.deps.store.putJob(job);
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
          this.deps.store.putTrial(t);
          ids.push(t.id);
          created.push(t);
        }
        if (spec.batchSize) {
          // Plan order, not ID order: zero-padded IDs stop sorting numerically past 99,999 trials.
          assignSolveBatches(job, created);
          for (const trial of created) this.deps.store.putTrial(trial);
        }
        return null;
      });
    } catch (error) {
      if (tasksFile && !this.deps.store.getJob(job.id))
        rmSync(join(this.deps.paths.bench, job.id), { recursive: true, force: true });
      throw error;
    }
    if (accepted) {
      if (tasksFile) rmSync(join(this.deps.paths.bench, job.id), { recursive: true, force: true });
      return accepted;
    }
    this.calibrations.arm(job);
    this.trials.advanceAll(ids);
    return job;
  }

  /** The Agent definition a method names; `external`/`oracle`/`empty` never reach a definition. */
  private agentDef(m: Method): AgentDefinition {
    const def = methodAgent({ agents: this.agents }, m);
    if (!def) throw new UserError(`${m.name}: unknown Agent ${m.agent}`);
    return def;
  }

  /** Per-Run requests, usage and timestamps of a job, for scheduling analysis and replay. */
  timeline(id: string): BenchTimeline {
    const job = this.deps.store.getJob(id);
    if (!job) throw new NotFoundError(`bench job not found: ${id}`);
    return jobTimeline(
      job,
      this.deps.runs.storeList({ group: benchGroup(job.id), limit: 100_000 }),
      (runId) => this.deps.runs.events(runId),
      this.deps.store.trials(id),
      this.deps.store.latestReport(id),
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

  job(id: string): BenchJobDetail {
    const job = this.deps.store.getJob(id);
    if (!job) throw new NotFoundError(`bench job not found: ${id}`);
    const trials = this.deps.store.trials(id);
    const calibration = this.calibrations.report(job, trials);
    return {
      job,
      trials,
      summary: summarize(
        job.spec.methods.map((m) => m.name),
        trials,
        job.metrics,
        job.official,
      ),
      ...(calibration ? { calibration } : {}),
    };
  }

  /** What the jobs ran with (benchmark, dataset versions, Agent releases) and how to rerun them. */
  experimentConfig(ids: string[]): ExperimentConfig {
    if (!ids.length) throw new UserError("name at least one job");
    return experimentConfig(
      [...new Set(ids)].map((id) => this.job(id)),
      { version: VERSION, node: this.deps.runs.nodeName, exportedAt: nowIso() },
    );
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
    const noOracle = info.tasks
      .filter((t) => tasks.includes(t.id) && t.tags.oracle && t.tags.oracle !== "full")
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

  /** Product support plus local registrations and their separate execution evidence. */
  catalog(refresh: string[] = []): BenchCatalog {
    return this.catalogEvidence(refresh).catalog;
  }

  private catalogEvidence(refresh: string[] = []) {
    const benchmarks = this.library.registry.list();
    const jobs = this.withSummaries(this.deps.store.benchmarkJobs(benchmarks.map((b) => b.name)));
    const entries = benchmarks.map((b) => {
      this.library.refreshListing(b, refresh.includes(b.name));
      const own = jobs.filter((j) => j.spec.benchmark === b.name);
      const listed = this.library.listing(b).data;
      const matching = own.filter((job) =>
        jobMatchesRegistration(job, b, listed ? contentReview(listed) : undefined),
      );
      const selected = [
        ...matching
          .filter((j) => j.spec.calibration && j.spec.calibration.mode !== "policy")
          .slice(0, 5),
        ...matching.filter((j) => j.spec.calibration?.mode === "policy").slice(0, 5),
      ];
      const calibrations = selected
        .map((j) => this.calibrations.report(j, this.deps.store.trials(j.id)))
        .filter((r) => r !== null);
      return catalogEntry(b, this.library.listing(b), own, calibrations);
    });
    return { catalog: { entries, supported: this.library.supported(benchmarks) }, jobs };
  }

  /** Every Agent with its wiring, profiles, evidence and use (design §5). */
  async agentCatalog(): Promise<AgentCatalog> {
    const infos = await Promise.all(this.agents.list().map((d) => this.agents.info(d)));
    const runs = this.deps.store.listRuns({ group: AUTH_TEST_GROUP, limit: 500 });
    const passed = (r: Run) => {
      if (r.state !== "succeeded") return false;
      try {
        return readFileSync(this.deps.runs.dirs(r.id).log, "utf8").includes("ORBIT_AUTH_OK");
      } catch {
        return false;
      }
    };
    return agentCatalog(
      infos,
      this.withSummaries(this.deps.store.methodJobs()),
      this.deps.auth?.list() ?? [],
      authTests(runs, passed),
      (job, agent) => {
        const j = this.deps.store.getJob(job);
        const names = new Set(j?.spec.methods.filter((m) => m.agent === agent).map((m) => m.name));
        return (
          this.deps.store
            .trials(job)
            .filter((t) => names.has(t.method) && t.outcome?.evaluation === "valid")
            .sort((a, b) => ((a.endedAt ?? "") < (b.endedAt ?? "") ? 1 : -1))[0] ?? null
        );
      },
    );
  }

  async benchmarkCompatibility(name: string): Promise<BenchCompatibility> {
    const info = await this.library.infoOf(this.library.benchmark(name));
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
    const { catalog, jobs } = this.catalogEvidence();
    return compatibility(
      this.agents.list(),
      catalog.entries,
      jobs,
      this.deps.auth?.list() ?? [],
      (b) => this.library.listing(b).data?.tasks,
    );
  }

  /** Method lines with revisions and results compared with the previous revision. */
  methods(metric?: string): MethodList {
    return {
      methods: methodLines(
        this.withSummaries(this.deps.store.methodJobs()),
        (id) => this.deps.store.trials(id),
        (id) => {
          const latest = this.report(id);
          return latest ? [latest] : [];
        },
        metric,
      ),
    };
  }

  private withSummaries(jobs: BenchJob[]) {
    const summaries = this.deps.store.jobSummaries(jobs);
    return jobs.map((job) => ({ ...job, summary: summaries.get(job.id) ?? [] }));
  }

  jobs(limit = 200, filter: Omit<BenchJobFilter, "limit"> = {}): BenchJobList {
    const page = this.deps.store.listJobs(limit > 0 ? limit + 1 : limit, filter);
    const more = limit > 0 && page.length > limit;
    const jobs = more ? page.slice(0, limit) : page;
    const last = jobs.at(-1);
    return {
      jobs: this.withSummaries(jobs),
      next: more && last ? { createdAt: last.createdAt, id: last.id } : null,
    };
  }

  compare(ids: string[]): BenchCompare {
    if (ids.length === 0) throw new UserError("no jobs to compare");
    if (new Set(ids).size !== ids.length) throw new UserError("a job is listed more than once");
    return compareJobs(
      ids.map((id) => this.job(id)),
      (id) => this.deps.runs.get(id),
    );
  }

  /**
   * File runs and bench jobs in a folder. A job takes its runs along, and a run of a bench trial
   * moves with its whole job, so a job and its runs are always in one folder.
   */
  move(ids: string[], folder: string): FolderMoveResult {
    const jobs = new Map<string, BenchJob>();
    const runs: string[] = [];
    for (const id of new Set(ids)) {
      const job = this.deps.store.getJob(id);
      const owner = job ?? this.ownerJob(id);
      if (owner) jobs.set(owner.id, owner);
      else if (this.deps.runs.get(id)) runs.push(id);
      else throw new NotFoundError(`no run or bench job ${id}`);
    }
    for (const job of jobs.values()) {
      job.folder = folder;
      this.deps.store.putJob(job);
      runs.push(...this.deps.store.trials(job.id).flatMap(trialRunIds));
    }
    this.deps.runs.setFolder(runs, folder);
    return { runs, jobs: [...jobs.keys()] };
  }

  private ownerJob(runId: string): BenchJob | null {
    const t = this.deps.store.trialsByRun(runId)[0];
    return t ? this.deps.store.getJob(t.jobId) : null;
  }

  /**
   * Copy a folder (with subfolders) into `dest`: `runs/<id>/` with each run's files and record,
   * `jobs/<id>.json` with each job and its trials, and `index.json`. Runs whose outputs stay on
   * another node are listed in `skipped`. `dest` must not exist yet or be empty.
   */
  async exportFolder(folder: string, dest: string): Promise<FolderExportResult> {
    if (existsSync(dest) && readdirSync(dest).length > 0)
      throw new UserError(`${dest} is not empty`);
    // Resolve existing ancestors even when exporting to a new, nested directory.
    const requested = resolve(dest);
    let parent = requested;
    while (!existsSync(parent) && parent !== dirname(parent)) parent = dirname(parent);
    const target = join(await realpath(parent), relative(parent, requested));
    for (const root of [this.deps.paths.home, this.deps.paths.data]) {
      const actual = await realpath(root);
      if (target === actual || target.startsWith(actual + sep))
        throw new UserError("export outside Orbit's home and data directories");
    }
    const runs = this.deps.runs.storeList({ folder, limit: 1_000_000 });
    const jobs = this.deps.store.jobsIn(folder);
    if (folder && runs.length === 0 && jobs.length === 0)
      throw new UserError(`folder ${folder} is empty or does not exist`);
    mkdirSync(join(dest, "runs"), { recursive: true, mode: 0o700 });
    mkdirSync(join(dest, "jobs"), { recursive: true, mode: 0o700 });
    const skipped: string[] = [];
    let bytes = 0;
    let copied = 0;
    for (const r of runs) {
      const digest = retainedSolveDigest(r);
      if (r.remote && !digest) {
        skipped.push(`${r.id}: outputs stay on ${r.node}`);
        continue;
      }
      const to = join(dest, "runs", r.id);
      let staging: string | undefined;
      try {
        const dirs = this.deps.runs.dirs(r.id);
        if (digest) {
          const current = await pinInput(dirs.output, undefined, { rejectHardLinks: true });
          if (current.digest !== digest) throw new Error("retained solve output changed");
          staging = await mkdtemp(join(dest, "runs", ".copy-"));
        }
        await cp(dirs.root, staging ?? to, {
          recursive: true,
          verbatimSymlinks: true,
          errorOnExist: true,
        });
        if (staging) {
          const output = join(staging, relative(dirs.root, dirs.output));
          const copied = await pinInput(output, undefined, { rejectHardLinks: true });
          if (copied.digest !== digest)
            throw new Error("retained solve output changed during export");
          await rename(staging, to);
          staging = undefined;
        }
      } catch (e) {
        skipped.push(`${r.id}: ${(e as Error).message}`);
        continue;
      } finally {
        if (staging) await rm(staging, { recursive: true, force: true });
      }
      writeFileSync(join(to, "run.json"), `${JSON.stringify(r, null, 2)}\n`);
      bytes += (await dirBytes(to)) ?? 0;
      copied++;
    }
    for (const j of jobs)
      writeFileSync(
        join(dest, "jobs", `${j.id}.json`),
        `${JSON.stringify({ job: j, trials: this.deps.store.trials(j.id) }, null, 2)}\n`,
      );
    writeFileSync(
      join(dest, "index.json"),
      `${JSON.stringify(
        {
          folder,
          exportedAt: nowIso(),
          runs: runs.map((r) => ({
            id: r.id,
            name: r.spec.name ?? null,
            folder: r.folder,
            state: r.state,
          })),
          jobs: jobs.map((j) => ({ id: j.id, name: j.spec.name ?? null, folder: j.folder })),
          skipped,
        },
        null,
        2,
      )}\n`,
    );
    return { dest, runs: copied, jobs: jobs.length, bytes, skipped };
  }

  /** Measured solve use per task over the given jobs, with suggested resources (never applied). */
  usage(ids: string[]): BenchUsage {
    if (ids.length === 0) throw new UserError("no jobs given");
    return {
      jobs: ids,
      rows: usageRows(
        ids.map((id) => this.job(id)),
        (id) => this.deps.runs.get(id),
      ),
    };
  }

  /** Merge retries without selecting by score; failed solve replacement requires explicit opt-in. */
  async consolidate(id: string, input: BenchConsolidateInput): Promise<BenchConsolidateResult> {
    const f = consolidateOptions(id, input);
    const sources = f.sources;
    const failures = new Map<string, AgentFailure>();
    for (const jobId of [id, ...sources]) {
      const snapshot = this.job(jobId);
      if (snapshot.trials.some((t) => t.state !== "done" || this.trials.isBusy(t.id)))
        throw new UserError(`job ${jobId} has active trials`);
      for (const t of snapshot.trials) {
        const run = t.solveRunId ? this.deps.runs.get(t.solveRunId) : null;
        if (!run) continue;
        const failure = await this.trials.agentFailure(run);
        if (failure) failures.set(run.id, failure);
      }
    }
    // Reload after reading session files; validate ownership and terminal state before any mutation.
    const target = this.job(id);
    const donors = sources.map((source) => this.job(source));
    const all = [target, ...donors];
    const oldRuns = new Map<string, Run>();
    for (const d of all) {
      if (d.trials.some((t) => t.state !== "done" || this.trials.isBusy(t.id)))
        throw new UserError(`job ${d.job.id} has active trials`);
      for (const t of d.trials)
        for (const rid of trialRunIds(t)) {
          const run = this.deps.runs.get(rid);
          if (!run) throw new UserError(`missing run ${rid}`);
          const blocker = this.deps.runs.deleteBlocker(run, true);
          if (blocker) throw new UserError(blocker);
          if (!this.deps.store.trialsByRun(rid).some((owner) => owner.id === t.id))
            throw new UserError(`inconsistent run ownership: ${rid}`);
          oldRuns.set(rid, run);
        }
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
        all.map(({ job }) => [job.id, this.deps.store.latestReport(job.id)?.revision ?? null]),
      ),
      oldRuns,
      failures,
      flags: f,
      transport: { benchmarks, profiles },
    });
    if (f.dryRun) return out;
    // No await between validation and this transaction: concurrent HTTP mutations cannot interleave.
    for (const { job: original } of all) this.publisher.beforeChange(original);
    job.reportDue = { reason: "consolidate" };
    this.deps.store.consolidateJob(job, trials, sources, moved);
    this.publisher.publish(id);
    const deleted = await this.deps.runs.delete(out.removedRuns);
    out.leftovers = deleted.leftovers;
    for (const source of sources) {
      const path = join(this.deps.paths.bench, source);
      try {
        rmSync(path, { recursive: true, force: true });
      } catch {
        out.leftovers.push(path);
      }
    }
    return out;
  }

  /**
   * Delete a finished or cancelled job: its trials, all their solve and verify runs (with their
   * directories) and its staging files. Irreversible; refused while any of its runs is not done.
   */
  async deleteJob(id: string): Promise<RunDeletion> {
    const job = this.deps.store.getJob(id);
    if (!job) throw new NotFoundError(`bench job not found: ${id}`);
    if (job.state === "running") throw new UserError(`bench job ${id} is running; cancel it first`);
    const trials = this.deps.store.trials(id);
    if (trials.some((t) => this.trials.isBusy(t.id)))
      throw new UserError(`bench job ${id} is still being updated; try again shortly`);
    const ids = trials.flatMap(trialRunIds).filter((r) => this.deps.runs.get(r));
    for (const runId of new Set(ids))
      if (this.deps.store.trialsByRun(runId).some((owner) => owner.jobId !== id))
        throw new UserError(`shared run ${runId} is still referenced by another job`);
    const out = await this.deps.runs.delete(ids, { forJob: true });
    this.deps.store.deleteJob(id);
    rmSync(join(this.deps.paths.bench, id), { recursive: true, force: true });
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
    const all = this.deps.store.trials(id);
    const unknown = [
      ...f.tasks.filter((x) => !all.some((t) => t.task === x)).map((x) => `task ${x}`),
      ...f.methods.filter((x) => !all.some((t) => t.method === x)).map((x) => `method ${x}`),
      ...f.trials.filter((x) => !all.some((t) => t.id === x)).map((x) => `trial ${x}`),
    ];
    if (unknown.length) throw new UserError(`not in job ${id}: ${unknown.join(", ")}`);
    this.calibrations.settle(job);
    const picked = all.filter(
      (t) =>
        (!f.tasks.length || f.tasks.includes(t.task)) &&
        (!f.methods.length || f.methods.includes(t.method)) &&
        (!f.trials.length || f.trials.includes(t.id)),
    );
    const out: BenchRescoreResult = { trials: [], skipped: [] };
    const ready: Trial[] = [];
    for (const t of picked) {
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
    this.deps.store.putJob(job);
    if (policyCheck) this.calibrations.disarm(id);
    const all = this.deps.store.trials(id);
    const trials = all.filter((t) => t.state !== "done");
    await this.trials.stopRuns(job, all);
    this.trials.advanceAll(trials.map((t) => t.id));
    if (policyCheck && !trials.length) this.calibrations.afterTrials(id);
    return job;
  }

  /** Historical revisions remain readable while a newer result is pending. */
  reports(id: string): BenchReport[] {
    if (!this.deps.store.getJob(id)) throw new NotFoundError(`bench job not found: ${id}`);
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
    const job = store.getJob(id);
    if (!job) throw new NotFoundError(`bench job not found: ${id}`);
    if (revision !== undefined) return store.report(id, revision);
    if (job.state === "running" || job.reportDue || store.hasOpenTrials(id)) return null;
    if (cached?.jobId === id && store.hasReport(id, cached.revision, true)) return cached;
    return store.latestReport(id);
  }
}
