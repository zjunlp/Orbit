import { z } from "zod";
import { type DaemonInfo, readDaemonInfo } from "../config/daemon-info.ts";
import type { DaemonPaths } from "../config/paths.ts";
import {
  type AdaptiveWindow,
  AgentCatalog,
  AgentDefinition,
  AgentDefinitionInput,
  AgentInfo,
  AgentList,
  type AgentVersionInstall,
  AgentVersions,
  API_PREFIX,
  Artifacts,
  type AtifSource,
  AtifTrajectory,
  AuthProfile,
  type AuthProfileInput,
  AuthTestResult,
  BenchCatalog,
  BenchCompare,
  BenchCompatibility,
  type BenchConsolidateInput,
  BenchConsolidateResult,
  type BenchDeleteJobInput,
  type BenchInitRequest,
  BenchInitResult,
  BenchJob,
  BenchJobCheck,
  BenchJobDetail,
  BenchJobFilter,
  BenchJobList,
  BenchJobMethodsList,
  BenchJobPoll,
  BenchJobRecord,
  type BenchJobSubmissionInput,
  BenchJobSummaryList,
  type BenchLabels,
  Benchmark,
  type BenchmarkInput,
  BenchmarkList,
  BenchRegistrationCheck,
  BenchReport,
  BenchReportVersion,
  type BenchRescoreInput,
  BenchRescoreResult,
  type BenchSplitRequest,
  BenchSplitResult,
  BenchSubmissionLookup,
  BenchTaskList,
  BenchTimeline,
  BenchUsage,
  type CalibrationRequestInput,
  CodeDiff,
  Dataset,
  DatasetCatalog,
  type DatasetInput,
  DatasetList,
  type DatasetPullInput,
  DatasetPullPreview,
  DatasetPullStatus,
  DoctorReport,
  type EnvironmentByKind,
  type EnvironmentKind,
  EnvironmentTrajectory,
  EvidencePage,
  type EvidenceQueryInput,
  ExperimentConfig,
  Folder,
  FolderExportResult,
  FolderList,
  FolderMoveResult,
  Health,
  Ledger,
  LogChunk,
  LoginCode,
  MethodList,
  Metrics,
  NodeList,
  NodeResources,
  NodeStatus,
  NotifyTarget,
  type NotifyTargetInput,
  PlacementPreview,
  PolicyDefinition,
  type PolicyDefinitionInput,
  PolicyList,
  PreparationCatalog,
  PreparationGuide,
  type PreparationInput,
  PreparationPreview,
  PreparationStatus,
  ReconcileReport,
  Run,
  RunDeletion,
  type RunEventQuery,
  RunEvents,
  type RunFilter,
  RunList,
  type RunNoteUpdate,
  type RunPlacement,
  type RunResumeInput,
  RunSessions,
  type RunSpecInput,
  RunSubmissionEnvelope,
  type RunSubmissionInput,
  RunSubmissionLookup,
  RunSubmissionRequestId,
  ScheduleTrace,
  type ScheduleTraceRequest,
  type SchedulingDecision,
  type SchedulingPolicy,
  StorageStatus,
  TaskFileInput,
  type TrajectoryExportInput,
  TrajectoryExportResult,
  WorkerSession,
} from "../contracts/index.ts";
import { contentDigest } from "../lib/content-digest.ts";
import { activeProcessLock } from "../lib/lock.ts";

const Ok = z.object({ ok: z.boolean() });
const ObservedSubmission = z.object({ id: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/) });
const SubmissionEnvelope = RunSubmissionEnvelope.extend({ spec: z.unknown() });

export class RunSubmissionProtocolError extends Error {
  readonly runId?: string;
  readonly run?: Run;
  constructor(value: unknown, requestId: string) {
    const observed = ObservedSubmission.safeParse(value);
    const parsed = Run.safeParse(value);
    super(
      observed.success
        ? `Run ${observed.data.id} was returned without a valid identity for request ${requestId}. Inspect this Run before any new submission.`
        : `The response for request ${requestId} was invalid. Its Run may have been created; look up this request before any new submission.`,
    );
    this.runId = observed.success ? observed.data.id : undefined;
    this.run = parsed.success ? parsed.data : undefined;
  }
}

export class BenchSubmissionProtocolError extends Error {
  readonly jobId?: string;
  constructor(value: unknown) {
    const observed = ObservedSubmission.safeParse(value);
    const jobId = observed.success ? observed.data.id : undefined;
    super(
      `Cannot verify the submission identity${jobId ? ` for Job ${jobId}` : ""}. Inspect the daemon's jobs before retrying.`,
    );
    this.jobId = jobId;
  }
}

export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function submissionRejected(status: number | undefined): boolean {
  return status !== undefined && status >= 400 && status < 500 && status !== 408;
}

export function artifactPathParts(path: string) {
  const parts = path.split("/");
  if (path.includes("\\") || parts.some((part) => !part || part === "." || part === ".."))
    throw new Error("artifact path must be relative without empty, '.' or '..' components");
  return parts;
}

export class OrbitClient {
  readonly info: DaemonInfo;

  constructor(info: DaemonInfo) {
    this.info = info;
    this.benchJobsPage = this.benchJobsPage.bind(this);
  }

  private async call<T extends z.ZodType>(
    schema: T,
    path: string,
    init: { method?: string; body?: unknown; timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<z.infer<T>> {
    const res = await fetch(`${this.info.url}${API_PREFIX}${path}`, {
      method: init.method ?? "GET",
      redirect: "error",
      headers: {
        authorization: `Bearer ${this.info.token}`,
        ...(init.body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: init.signal
        ? AbortSignal.any([init.signal, AbortSignal.timeout(init.timeoutMs ?? 60_000)])
        : AbortSignal.timeout(init.timeoutMs ?? 60_000),
    });
    // Older daemons serve the SPA with status 200 for unknown GET endpoints.
    if (res.ok && !init.method && /^text\/html\b/i.test(res.headers.get("content-type") ?? "")) {
      const html = await res.text();
      if (!/<title>\s*Orbit\s*<\/title>/i.test(html) || !/<div\s+id=["']root["']/i.test(html))
        throw new ApiError(502, "The daemon returned an unexpected HTML page.");
      throw new ApiError(
        404,
        "This daemon does not support the requested API. Update or restart Orbit.",
      );
    }
    const body: unknown = await res.json().catch(() => ({}));
    if (!res.ok)
      throw new ApiError(res.status, (body as { error?: string }).error ?? res.statusText);
    return schema.parse(body);
  }

  health = (timeoutMs?: number) => this.call(Health, "/health", { timeoutMs });
  loginCode = () => this.call(LoginCode, "/login-code", { method: "POST" });
  resources = () => this.call(NodeResources, "/resources");
  storage = (timeoutMs?: number) => this.call(StorageStatus, "/storage", { timeoutMs });
  doctor = () => this.call(DoctorReport, "/doctor");
  reconcile = () => this.call(ReconcileReport, "/reconcile", { method: "POST" });
  ledger = () => this.call(Ledger, "/ledger");

  submit = async (input: RunSubmissionInput, folder?: string) => {
    const envelope =
      input?.requestId === undefined ? null : SubmissionEnvelope.parse(structuredClone(input));
    // An old daemon would silently strip an unknown manual flag and launch the run.
    const manual = input.requestId === undefined ? input.manual : input.spec.manual;
    const path = `${manual ? "/runs/manual" : "/runs"}${folderQuery(folder)}`;
    if (!envelope)
      return this.call(Run, path, {
        method: "POST",
        body: input,
        timeoutMs: 600_000,
      });
    await this.runSubmission(envelope.requestId);
    const body = await this.call(z.unknown(), path, {
      method: "POST",
      body: envelope,
      timeoutMs: 600_000,
    });
    const parsed = Run.safeParse(body);
    if (
      !parsed.success ||
      parsed.data.submission?.requestId !== envelope.requestId ||
      parsed.data.submission.payloadDigest !==
        contentDigest({ spec: envelope.spec, folder: Folder.parse(folder ?? "") })
    )
      throw new RunSubmissionProtocolError(body, envelope.requestId);
    return parsed.data;
  };
  runSubmission = async (requestId: string): Promise<RunSubmissionLookup> => {
    const id = RunSubmissionRequestId.parse(requestId);
    const body = await this.call(z.unknown(), `/runs/submissions/${enc(id)}`);
    const parsed = RunSubmissionLookup.safeParse(body);
    if (!parsed.success)
      throw new RunSubmissionProtocolError(
        body && typeof body === "object" && "run" in body ? body.run : undefined,
        id,
      );
    if (parsed.data.run && parsed.data.run.submission?.requestId !== id)
      throw new RunSubmissionProtocolError(parsed.data.run, id);
    return parsed.data;
  };
  /** Pre-flight checks of a run without submitting it. */
  check = (spec: RunSpecInput) =>
    this.call(DoctorReport, "/runs/check", { method: "POST", body: spec, timeoutMs: 120_000 });
  list = (q: RunFilter = {}) => this.listPage(q).then((r) => r.runs);
  listPage = (q: RunFilter = {}) => {
    const p = new URLSearchParams();
    if (q.states?.length) p.set("state", q.states.join(","));
    if (q.group) p.set("group", q.group);
    if (q.folder) p.set("folder", q.folder);
    if (q.limit) p.set("limit", String(q.limit));
    if (q.before) p.set("before", JSON.stringify(q.before));
    return this.call(RunList, `/runs?${p}`);
  };
  get = (id: string) => this.call(Run, `/runs/${enc(id)}`);
  previewPlacement = (id: string, target: RunPlacement) =>
    this.call(PlacementPreview, `/runs/${enc(id)}/placement/check`, {
      method: "POST",
      body: target,
    });
  place = (id: string, target: RunPlacement) =>
    this.call(Run, `/runs/${enc(id)}/placement`, { method: "PUT", body: target });
  cancel = (id: string) => this.call(Run, `/runs/${enc(id)}/cancel`, { method: "POST" });
  resume = (id: string, body: RunResumeInput = {}) =>
    this.call(Run, `/runs/${enc(id)}/resume`, { method: "POST", body, timeoutMs: 600_000 });
  note = (id: string, note: string, expected?: string) => {
    const body: RunNoteUpdate = expected === undefined ? { note } : { expected, replacement: note };
    return this.call(Run, `/runs/${enc(id)}/note`, { method: "PUT", body });
  };
  wait = (id: string, timeoutSec = 60) =>
    this.call(Run, `/runs/${enc(id)}/wait?timeout=${timeoutSec}`, {
      timeoutMs: (timeoutSec + 30) * 1000,
    });
  events = (id: string, after = 0) =>
    this.call(RunEvents, `/runs/${enc(id)}/events?after=${after}`).then((r) => r.events);
  eventPage = (id: string, query: RunEventQuery) => {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query))
      if (value !== undefined) params.set(key, String(value));
    return this.call(RunEvents, `/runs/${enc(id)}/events?${params}`);
  };
  logs = (id: string, offset: number, limit = 256 * 1024, revision?: string) =>
    this.call(
      LogChunk,
      `/runs/${enc(id)}/logs?offset=${offset}&limit=${limit}${revision ? `&revision=${enc(revision)}` : ""}`,
    );
  metrics = (id: string, signal?: AbortSignal) =>
    this.call(Metrics, `/runs/${enc(id)}/metrics`, { signal });
  artifacts = (id: string, path?: string) =>
    this.call(Artifacts, `/runs/${enc(id)}/artifacts${path ? `?path=${enc(path)}` : ""}`);
  async file(id: string, path: string): Promise<Response> {
    const parts = artifactPathParts(path);
    const response = await fetch(
      `${this.info.url}${API_PREFIX}/runs/${enc(id)}/files/${parts.map(enc).join("/")}`,
      {
        headers: { authorization: `Bearer ${this.info.token}` },
        signal: AbortSignal.timeout(600_000),
        redirect: "error",
      },
    );
    if (!response.ok) {
      const body = (await response.json().catch(() => ({}))) as { error?: string };
      throw new ApiError(response.status, body.error ?? response.statusText);
    }
    return response;
  }
  diff = (id: string) => this.call(CodeDiff, `/runs/${enc(id)}/diff`);
  deleteRuns = (ids: string[]) =>
    this.call(RunDeletion, "/runs/delete", { method: "POST", body: { ids }, timeoutMs: 600_000 });
  queryEvidence = (input: EvidenceQueryInput) =>
    this.call(EvidencePage, "/evidence/query", { method: "POST", body: input, timeoutMs: 600_000 });
  exportTrajectories = (input: TrajectoryExportInput) =>
    this.call(TrajectoryExportResult, "/trajectory/export", {
      method: "POST",
      body: input,
      timeoutMs: 600_000,
    });
  trajectory = (id: string) => this.call(AtifTrajectory.nullable(), `/runs/${enc(id)}/trajectory`);
  rebuildTrajectory = (id: string, source?: AtifSource) =>
    this.call(AtifTrajectory.nullable(), `/runs/${enc(id)}/trajectory/rebuild`, {
      method: "POST",
      body: { source },
    });
  environment = <K extends EnvironmentKind>(
    id: string,
    path: string,
    kind: K,
    session = id,
  ): Promise<EnvironmentByKind[K]> =>
    this.call(
      EnvironmentTrajectory,
      `/runs/${enc(id)}/environment?${new URLSearchParams({ path, kind, session })}`,
    ).then((value) => value as EnvironmentByKind[K]);
  session = (id: string) => this.call(RunSessions, `/runs/${enc(id)}/session`);

  authList = () =>
    this.call(z.object({ profiles: z.array(AuthProfile) }), "/auth").then((r) => r.profiles);
  authPut = (p: AuthProfileInput) => this.call(AuthProfile, "/auth", { method: "POST", body: p });
  authRemove = (name: string) => this.call(Ok, `/auth/${enc(name)}`, { method: "DELETE" });
  agentList = () => this.call(AgentList, "/agents").then((r) => r.agents);
  agentGet = (name: string) => this.call(AgentInfo, `/agents/${enc(name)}`);
  agentPut = (d: AgentDefinitionInput) =>
    this.call(AgentDefinition, "/agents", { method: "POST", body: AgentDefinitionInput.parse(d) });
  agentRemove = (name: string) => this.call(Ok, `/agents/${enc(name)}`, { method: "DELETE" });
  agentVersions = (name: string, upstream = false) =>
    this.call(AgentVersions, `/agents/${enc(name)}/versions${upstream ? "?upstream=1" : ""}`, {
      timeoutMs: 60_000,
    });
  agentInstall = (name: string, body: AgentVersionInstall) =>
    this.call(Run, `/agents/${enc(name)}/versions`, { method: "POST", body });
  agentUninstall = (name: string, version: string) =>
    this.call(Ok, `/agents/${enc(name)}/versions/${enc(version)}`, { method: "DELETE" });

  authTest = (name: string, image?: string) =>
    this.call(AuthTestResult, `/auth/${enc(name)}/test`, {
      method: "POST",
      body: { image },
      timeoutMs: 15 * 60_000,
    });

  notifyList = () =>
    this.call(z.object({ targets: z.array(NotifyTarget) }), "/notify").then((r) => r.targets);
  notifyPut = (t: NotifyTargetInput) =>
    this.call(NotifyTarget, "/notify", { method: "POST", body: t });
  notifyRemove = (name: string) => this.call(Ok, `/notify/${enc(name)}`, { method: "DELETE" });
  notifyTest = (name: string) => this.call(Ok, `/notify/${enc(name)}/test`, { method: "POST" });
  notifyReconnect = (name: string) =>
    this.call(Ok, `/notify/${enc(name)}/reconnect`, { method: "POST" });
  notifyPair = (name: string, code: string) =>
    this.call(Ok, `/notify/${enc(name)}/pair`, { method: "POST", body: { code } });

  nodes = () => this.call(NodeList, "/cluster/nodes").then((r) => r.nodes);
  nodeAdd = (host: string, observeOnly?: boolean) =>
    this.call(NodeStatus, "/cluster/nodes", {
      method: "POST",
      body: { host, observeOnly },
      timeoutMs: 420_000,
    });
  nodeRemove = (name: string) => this.call(Ok, `/cluster/nodes/${enc(name)}`, { method: "DELETE" });
  workerSession = () => this.call(WorkerSession, "/cluster/session", { method: "POST" });

  datasets = () => this.call(DatasetList, "/datasets").then((r) => r.datasets);
  datasetPut = (d: DatasetInput) => this.call(Dataset, "/datasets", { method: "POST", body: d });
  datasetRemove = (name: string) => this.call(Ok, `/datasets/${enc(name)}`, { method: "DELETE" });
  datasetCatalog = () => this.call(DatasetCatalog, "/datasets/catalog");
  datasetPullPlan = (ref: string, input: DatasetPullInput = {}) =>
    this.call(DatasetPullPreview, "/datasets/pull/plan", {
      method: "POST",
      body: { ref, ...input },
    });
  datasetPull = (ref: string, input: DatasetPullInput = {}) =>
    this.call(Run, "/datasets/pull", { method: "POST", body: { ref, ...input } });
  datasetPullStatus = (id: string) => this.call(DatasetPullStatus, `/datasets/pulls/${enc(id)}`);

  policies = () => this.call(PolicyList, "/policies").then((r) => r.policies);
  policyPut = (policy: PolicyDefinitionInput) =>
    this.call(PolicyDefinition, "/policies", { method: "POST", body: policy });
  policyRemove = (name: string) => this.call(Ok, `/policies/${enc(name)}`, { method: "DELETE" });
  benchInit = (body: BenchInitRequest) =>
    this.call(BenchInitResult, "/bench/init", { method: "POST", body });
  benchmarks = () => this.call(BenchmarkList, "/benchmarks").then((r) => r.benchmarks);
  benchmarkCheck = (b: BenchmarkInput) =>
    this.call(BenchRegistrationCheck, "/benchmarks/check", {
      method: "POST",
      body: b,
      timeoutMs: 180_000,
    });
  benchmarkPut = (b: BenchmarkInput, options: { createOnly?: boolean } = {}) =>
    // Registration lists the tasks through the adapter (up to its 120 s limit).
    this.call(Benchmark, `/benchmarks${options.createOnly ? "?createOnly=true" : ""}`, {
      method: "POST",
      body: b,
      timeoutMs: 180_000,
    });
  benchmarkRemove = (name: string) =>
    this.call(Ok, `/benchmarks/${enc(name)}`, { method: "DELETE" });
  benchInfo = (name: string, method?: string) =>
    this.call(
      BenchTaskList,
      `/benchmarks/${enc(name)}/tasks${method === undefined ? "" : `?method=${enc(method)}`}`,
      { timeoutMs: 180_000 },
    ).then((listing) => {
      if (method !== undefined && listing.checkedMethod !== method)
        throw new Error("This daemon does not support per-method task checks. Update the daemon.");
      return listing;
    });
  benchTasks = (name: string) => this.benchInfo(name).then((r) => r.tasks);
  benchSplit = (name: string, body: BenchSplitRequest) =>
    this.call(BenchSplitResult, `/benchmarks/${enc(name)}/split`, {
      method: "POST",
      body,
      timeoutMs: 180_000,
    });
  benchTaskFile = (id: string) => this.call(TaskFileInput, `/bench/jobs/${enc(id)}/tasks-file`);
  benchSubmission = async (requestId: string) => {
    const value = await this.call(z.unknown(), `/bench/submissions/${enc(requestId)}`);
    const parsed = BenchSubmissionLookup.safeParse(value);
    if (!parsed.success)
      throw new BenchSubmissionProtocolError(
        value && typeof value === "object" && "job" in value ? value.job : undefined,
      );
    return parsed.data;
  };
  benchCheck = (spec: BenchJobSubmissionInput, folder?: string) =>
    this.call(BenchJobCheck, `/bench/jobs/check${folderQuery(folder)}`, {
      method: "POST",
      body: spec,
      timeoutMs: 600_000,
    });
  benchSubmit = async (spec: BenchJobSubmissionInput, folder?: string) => {
    const value = await this.call(z.unknown(), `/bench/jobs${folderQuery(folder)}`, {
      method: "POST",
      body: spec,
      timeoutMs: 600_000,
    });
    const parsed = BenchJob.safeParse(value);
    if (!parsed.success) throw new BenchSubmissionProtocolError(value);
    return parsed.data;
  };
  /**
   * Retain completed invalid retries only over non-valid slots.
   * Apply with the preview digest in `expect` to reject a changed consolidation plan.
   */
  benchConsolidate = (id: string, body: BenchConsolidateInput) =>
    this.call(BenchConsolidateResult, `/bench/jobs/${enc(id)}/consolidate`, {
      method: "POST",
      body,
      timeoutMs: 600_000,
    });
  benchRescore = (id: string, body: BenchRescoreInput) =>
    this.call(BenchRescoreResult, `/bench/jobs/${enc(id)}/rescore`, { method: "POST", body });
  benchUsage = (ids: string[]) =>
    this.call(BenchUsage, `/bench/usage?jobs=${ids.map(enc).join(",")}`);
  benchDeleteJob = (id: string, expected?: BenchDeleteJobInput) =>
    this.call(RunDeletion, `/bench/jobs/${enc(id)}${expected ? "/delete" : ""}`, {
      method: expected ? "POST" : "DELETE",
      body: expected,
      timeoutMs: 600_000,
    });
  benchCatalogStatic = () => this.call(BenchCatalog, "/bench/catalog?static=1");
  benchCatalog = (refresh: string[] = []) =>
    this.call(
      BenchCatalog,
      `/bench/catalog${refresh.length ? `?refresh=${refresh.map(enc).join(",")}` : ""}`,
    );
  benchResources = () => this.call(PreparationCatalog, "/bench/resources");
  benchGuide = (family: string) =>
    this.call(PreparationGuide, `/bench/resources/${enc(family)}/guide`);
  benchPreparePlan = (family: string, body: PreparationInput = {}) =>
    this.call(PreparationPreview, `/bench/resources/${enc(family)}/plan`, { method: "POST", body });
  benchPrepare = (family: string, body: PreparationInput) =>
    this.call(Run, `/bench/resources/${enc(family)}/prepare`, { method: "POST", body });
  benchPreparation = (id: string) =>
    this.call(PreparationStatus, `/bench/preparations/${enc(id)}`, { timeoutMs: 180_000 });
  benchCalibrate = (body: CalibrationRequestInput) =>
    this.call(BenchJob, "/bench/calibrations", { method: "POST", body, timeoutMs: 180_000 });
  agentCatalog = () => this.call(AgentCatalog, "/agents/catalog");
  benchCompatibility = (benchmark?: string) =>
    this.call(
      BenchCompatibility,
      `/bench/compatibility${benchmark === undefined ? "" : `?benchmark=${enc(benchmark)}`}`,
      benchmark === undefined ? {} : { timeoutMs: 180_000 },
    );
  methods = (metric?: string) =>
    this.call(MethodList, `/methods${metric ? `?metric=${enc(metric)}` : ""}`);
  benchLabel = (name: string, labels: BenchLabels) =>
    this.call(Benchmark, `/benchmarks/${enc(name)}/labels`, { method: "PATCH", body: labels });
  benchJobsPage(filter?: BenchJobFilter, view?: "full"): Promise<BenchJobList>;
  benchJobsPage(filter: BenchJobFilter, view: "methods"): Promise<BenchJobMethodsList>;
  benchJobsPage(filter: BenchJobFilter, view: "summary" | "full"): Promise<BenchJobSummaryList>;
  benchJobsPage(filter: BenchJobFilter = {}, view: "summary" | "methods" | "full" = "full") {
    const value = BenchJobFilter.parse(filter);
    const query = new URLSearchParams();
    if (value.limit !== undefined) query.set("limit", String(value.limit));
    if (value.search) query.set("search", value.search);
    if (value.state) query.set("state", value.state);
    if (value.before) query.set("before", JSON.stringify(value.before));
    if (view !== "full") query.set("view", view);
    const schema = {
      summary: BenchJobSummaryList,
      methods: BenchJobMethodsList,
      full: BenchJobList,
    }[view];
    return this.call(schema, `/bench/jobs${query.size ? `?${query}` : ""}`).then((page) => {
      if ((value.search || value.state || value.before) && page.next === undefined)
        throw new Error("This daemon cannot query evaluation history; update or restart Orbit.");
      return page;
    });
  }
  benchExperimentConfig = (jobs: string[]) =>
    this.call(
      ExperimentConfig,
      `/bench/experiment-config?${jobs.map((j) => `job=${enc(j)}`).join("&")}`,
    );
  benchJobs = (limit = 200) => this.benchJobsPage({ limit }).then((r) => r.jobs);
  /** Includes automatic verifier retries in history and earlier runner solves in priorAttempts. */
  benchJob = (id: string, display?: "table") =>
    this.call(
      BenchJobDetail,
      `/bench/jobs/${enc(id)}${display === "table" ? "?display=table" : ""}`,
    );
  /** Older daemons ignore the view and return full details without checking cleanup. */
  benchJobPoll = (id: string, display?: "table") =>
    this.call(
      z.union([BenchJobPoll, BenchJobDetail]),
      `/bench/jobs/${enc(id)}?view=wait${display === "table" ? "&display=table" : ""}`,
    );
  benchJobOnly = async (id: string) => {
    const { job } = await this.call(BenchJobRecord, `/bench/jobs/${enc(id)}?view=job`);
    if (job.id !== id) throw new Error("The daemon returned a different evaluation.");
    return job;
  };
  benchScheduleTrace = (input: ScheduleTraceRequest) =>
    this.call(ScheduleTrace, "/bench/schedule-trace", {
      method: "POST",
      body: input,
      timeoutMs: 180_000,
    });
  benchTimeline = (id: string) => this.call(BenchTimeline, `/bench/jobs/${enc(id)}/timeline`);
  benchReportVersions = (id: string) =>
    this.call(
      z.object({ reports: z.array(BenchReportVersion) }),
      `/bench/jobs/${enc(id)}/reports?view=versions`,
    ).then((r) => r.reports);
  benchReports = (id: string, revision?: number | "latest") =>
    this.call(
      z.object({ reports: z.array(BenchReport) }),
      `/bench/jobs/${enc(id)}/reports${revision === undefined ? "" : `?revision=${revision}`}`,
    ).then((r) => r.reports);
  benchReport = async (id: string, revision?: number): Promise<BenchReport | null> => {
    // Older daemons ignore the selector and return all revisions, oldest first.
    const reports = await this.benchReports(id, revision ?? "latest");
    return (
      (revision === undefined ? reports.at(-1) : reports.find((r) => r.revision === revision)) ??
      null
    );
  };
  benchCancel = (id: string) =>
    this.call(BenchJob, `/bench/jobs/${enc(id)}/cancel`, { method: "POST" });
  benchCompare = (ids: string[]) =>
    this.call(BenchCompare, `/bench/compare?jobs=${ids.map(enc).join(",")}`);

  folders = () => this.call(FolderList, "/folders").then((r) => r.folders);
  move = (ids: string[], folder: string) =>
    this.call(FolderMoveResult, "/folders/move", { method: "POST", body: { ids, folder } });
  exportFolder = (folder: string, dest: string) =>
    this.call(FolderExportResult, "/folders/export", {
      method: "POST",
      body: { folder, dest },
      timeoutMs: 3_600_000,
    });
}

const enc = encodeURIComponent;
const folderQuery = (f?: string) => (f ? `?folder=${enc(f)}` : "");

/** Each dispatched Run contributes once, including cold starts and fallbacks. */
export function schedulingForecastCoverage({ runs }: BenchTimeline) {
  const coverage = {
    structuralWork: { estimated: 0, total: 0 },
    deliveryWork: { estimated: 0, total: 0 },
    solve: { estimated: 0, total: 0 },
    verify: { estimated: 0, total: 0 },
    next: { estimated: 0, total: 0 },
  };
  for (const { scheduling, phase } of runs) {
    const detail = scheduling?.structure;
    if (detail?.mode === "delivery-work" || detail?.mode === "delivery-fraction") {
      coverage.deliveryWork.total++;
      if (detail.delivery?.remainingMs !== undefined) coverage.deliveryWork.estimated++;
    }
    const forecast = scheduling?.forecast;
    if (!forecast) continue;
    if (phase === "solve" || phase === "verify") {
      coverage[phase].total++;
      const ms = phase === "solve" ? forecast.solveMs : forecast.verifyMs;
      if (ms !== undefined) coverage[phase].estimated++;
    }
    if (forecast.structure?.next) {
      coverage.structuralWork.total++;
      if (forecast.structure.workMs !== undefined) coverage.structuralWork.estimated++;
    }
    coverage.next.total++;
    if (forecast.next) coverage.next.estimated++;
  }
  return coverage;
}

/** Only consider diagnostic windows actually seen at dispatch. Runs may be out of order. */
export function latestSchedulingWindow(decisions: readonly SchedulingDecision[]) {
  let latest: AdaptiveWindow | undefined;
  let timestamp = -Infinity;
  for (const { adaptive } of decisions) {
    const last = adaptive?.last;
    if (
      !last ||
      (!last.inference && !last.ioState && last.floorWindows === undefined && !last.floorProbe)
    )
      continue;
    const at = Date.parse(last.at);
    if (at > timestamp) {
      latest = last;
      timestamp = at;
    }
  }
  return latest;
}

/** Dispatch snapshots can omit windows in which no Run was admitted. */
export function schedulingAdaptiveLimits(
  decisions: readonly SchedulingDecision[],
  scope: "host" | "inference" = "host",
) {
  let min = Infinity;
  let max = 0;
  let count = 0;
  for (const { adaptive } of decisions) {
    const state = scope === "inference" ? adaptive?.inference : adaptive;
    if (!state) continue;
    min = Math.min(min, state.limit);
    max = Math.max(max, state.limit);
    count++;
  }
  return count ? { min, max, count } : undefined;
}

/** Older timelines recorded a single fallback for the whole decision. */
export function canCompareSchedulingChoices(
  { choices, fallback, fallbacks }: SchedulingDecision,
  left: SchedulingPolicy,
  right: SchedulingPolicy,
) {
  if (!choices[left] || !choices[right]) return false;
  return fallbacks ? !fallbacks[left] && !fallbacks[right] : !fallback;
}

/** Return a client for a live daemon, or null when none is reachable. */
export async function tryConnect(paths: DaemonPaths): Promise<OrbitClient | null> {
  const info = readDaemonInfo(paths);
  if (!info) return null;
  const owner = activeProcessLock(paths.daemonLock);
  if (!owner || owner.pid !== info.pid || (info.start && info.start !== owner.start)) return null;
  const client = new OrbitClient(info);
  try {
    return (await client.health(2000)).pid === info.pid ? client : null;
  } catch {
    return null;
  }
}
