import { z } from "zod";
import { type DaemonInfo, readDaemonInfo } from "../config/daemon-info.ts";
import type { OrbitPaths } from "../config/paths.ts";
import {
  AgentCatalog,
  AgentDefinition,
  type AgentDefinitionInput,
  AgentInfo,
  AgentList,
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
  type BenchInitRequest,
  BenchInitResult,
  BenchJob,
  BenchJobDetail,
  BenchJobFilter,
  BenchJobList,
  type BenchJobSubmissionInput,
  type BenchLabels,
  Benchmark,
  type BenchmarkInput,
  BenchmarkList,
  BenchRegistrationCheck,
  BenchReport,
  type BenchRescoreInput,
  BenchRescoreResult,
  type BenchSplitRequest,
  BenchSplitResult,
  BenchSubmissionLookup,
  BenchTaskList,
  BenchUsage,
  type CalibrationRequestInput,
  CodeDiff,
  Dataset,
  type DatasetInput,
  DatasetList,
  DoctorReport,
  type EnvironmentByKind,
  type EnvironmentKind,
  EnvironmentTrajectory,
  ExposeStatus,
  Folder,
  FolderExportResult,
  FolderList,
  FolderMoveResult,
  GateBundleCheck,
  type GateBundleInput,
  GateList,
  GatePlan,
  GateRecord,
  type GateSubmissionInput,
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
  PolicyDefinition,
  type PolicyDefinitionInput,
  PolicyList,
  PreparationCatalog,
  PreparationGuide,
  type PreparationInput,
  PreparationStatus,
  ReconcileReport,
  Run,
  RunDeletion,
  RunEvents,
  type RunFilter,
  RunList,
  type RunResumeInput,
  RunSessions,
  type RunSpecInput,
  RunSubmissionEnvelope,
  type RunSubmissionInput,
  RunSubmissionLookup,
  RunSubmissionRequestId,
  ScenarioCalibration,
  type ScenarioCalibrationRequest,
  ScenarioCreated,
  type ScenarioCreateRequest,
  ScenarioInspection,
  type ScenarioInspectRequest,
  ScenarioLatestCalibration,
  ScenarioPreview,
  type ScenarioPreviewRequest,
  TaskFileInput,
  type TrajectoryExportInput,
  TrajectoryExportResult,
  TransferMatrix,
  TransferQuery,
  WarmBundleExportHistory,
  type WarmBundleExportHistoryInput,
  type WarmBundleExportInput,
  WarmBundleExportResult,
  type WarmBundleRecoveryInput,
  WarmBundleRecoveryResult,
  WarmLog,
  type WarmLogInput,
  type WarmStepInput,
} from "../contracts/index.ts";
import { contentDigest } from "../lib/content-digest.ts";
import { curriculumClient } from "./curriculum.ts";

const Ok = z.object({ ok: z.boolean() });
const SubmissionEnvelope = RunSubmissionEnvelope.extend({ spec: z.unknown() });

export class RunSubmissionProtocolError extends Error {
  readonly runId?: string;
  readonly run?: Run;
  constructor(value: unknown, requestId: string) {
    const observed = z
      .object({
        id: z
          .string()
          .min(1)
          .max(128)
          .regex(/^[a-zA-Z0-9_-]+$/),
      })
      .safeParse(value);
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

export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export class OrbitClient {
  readonly info: DaemonInfo;

  constructor(info: DaemonInfo) {
    this.info = info;
  }

  private async call<T extends z.ZodType>(
    schema: T,
    path: string,
    init: { method?: string; body?: unknown; timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<z.infer<T>> {
    const res = await fetch(`${this.info.url}${API_PREFIX}${path}`, {
      method: init.method ?? "GET",
      headers: {
        authorization: `Bearer ${this.info.token}`,
        ...(init.body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: init.signal
        ? AbortSignal.any([init.signal, AbortSignal.timeout(init.timeoutMs ?? 60_000)])
        : AbortSignal.timeout(init.timeoutMs ?? 60_000),
    });
    const body: unknown = await res.json().catch(() => ({}));
    if (!res.ok)
      throw new ApiError(res.status, (body as { error?: string }).error ?? res.statusText);
    return schema.parse(body);
  }

  scenarioDraft = (name: string) =>
    this.call(ScenarioPreview, `/bench/scenarios/${enc(name)}/draft`);
  scenarioPreview = (body: ScenarioPreviewRequest) =>
    this.call(ScenarioPreview, "/bench/scenarios/preview", { method: "POST", body });
  scenarioCreate = (body: ScenarioCreateRequest) =>
    this.call(ScenarioCreated, "/bench/scenarios", { method: "POST", body });
  scenarioInspect = (body: ScenarioInspectRequest) =>
    this.call(ScenarioInspection, "/bench/scenarios/inspect", { method: "POST", body });
  scenarioCalibrate = (name: string, body: ScenarioCalibrationRequest = {}) =>
    this.call(BenchJob, `/bench/scenarios/${enc(name)}/calibrate`, { method: "POST", body });
  scenarioCalibration = (job: string) =>
    this.call(ScenarioCalibration, `/bench/scenarios/calibrations/${enc(job)}`);
  scenarioLatestCalibration = (name: string) =>
    this.call(ScenarioLatestCalibration, `/bench/scenarios/${enc(name)}/calibration`);

  curriculum = curriculumClient(this.call.bind(this));

  health = () => this.call(Health, "/health");
  loginCode = () => this.call(LoginCode, "/login-code", { method: "POST" });
  resources = () => this.call(NodeResources, "/resources");
  doctor = () => this.call(DoctorReport, "/doctor");
  reconcile = () => this.call(ReconcileReport, "/reconcile", { method: "POST" });
  ledger = () => this.call(Ledger, "/ledger");

  submit = async (input: RunSubmissionInput, folder?: string) => {
    const envelope =
      input?.requestId === undefined ? null : SubmissionEnvelope.parse(structuredClone(input));
    if (!envelope)
      return this.call(Run, `/runs${folderQuery(folder)}`, {
        method: "POST",
        body: input,
        timeoutMs: 600_000,
      });
    await this.runSubmission(envelope.requestId);
    const body = await this.call(z.unknown(), `/runs${folderQuery(folder)}`, {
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
    if (q.warm !== undefined) p.set("warm", String(q.warm));
    return this.call(RunList, `/runs?${p}`);
  };
  get = (id: string) => this.call(Run, `/runs/${enc(id)}`);
  warm = (id: string) => this.call(Run, `/runs/${enc(id)}/warm`);
  warmLog = (id: string, requestId: string, query: WarmLogInput = {}) => {
    const params = new URLSearchParams();
    if (query.offset !== undefined) params.set("offset", String(query.offset));
    if (query.limit !== undefined) params.set("limit", String(query.limit));
    return this.call(WarmLog, `/runs/${enc(id)}/warm/steps/${enc(requestId)}/log?${params}`);
  };
  warmStep = (id: string, body: WarmStepInput) =>
    this.call(Run, `/runs/${enc(id)}/warm/steps`, { method: "POST", body });
  exportWarmBundle = (id: string, requestId: string, body: WarmBundleExportInput) =>
    this.call(
      WarmBundleExportResult,
      `/runs/${enc(id)}/warm/steps/${enc(requestId)}/export-bundle`,
      { method: "POST", body },
    );
  warmBundleExports = (id: string, query: WarmBundleExportHistoryInput = {}) => {
    const params = new URLSearchParams();
    if (query.limit !== undefined) params.set("limit", String(query.limit));
    if (query.before !== undefined) params.set("before", String(query.before));
    return this.call(WarmBundleExportHistory, `/runs/${enc(id)}/warm/exports?${params}`);
  };
  recoverWarmBundle = (id: string, requestId: string, body: WarmBundleRecoveryInput) =>
    this.call(
      WarmBundleRecoveryResult,
      `/runs/${enc(id)}/warm/steps/${enc(requestId)}/recover-bundle`,
      { method: "POST", body },
    );
  closeWarm = (id: string) => this.call(Run, `/runs/${enc(id)}/warm/close`, { method: "POST" });
  cancelWarmStep = (id: string, requestId: string) =>
    this.call(Run, `/runs/${enc(id)}/warm/steps/${enc(requestId)}/cancel`, { method: "POST" });
  cancel = (id: string) => this.call(Run, `/runs/${enc(id)}/cancel`, { method: "POST" });
  resume = (id: string, body: RunResumeInput = {}) =>
    this.call(Run, `/runs/${enc(id)}/resume`, { method: "POST", body, timeoutMs: 600_000 });
  note = (id: string, note: string) =>
    this.call(Run, `/runs/${enc(id)}/note`, { method: "PUT", body: { note } });
  wait = (id: string, timeoutSec = 60) =>
    this.call(Run, `/runs/${enc(id)}/wait?timeout=${timeoutSec}`, {
      timeoutMs: (timeoutSec + 30) * 1000,
    });
  events = (id: string, after = 0) =>
    this.call(RunEvents, `/runs/${enc(id)}/events?after=${after}`).then((r) => r.events);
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
    const parts = path.split("/");
    if (path.includes("\\") || parts.some((part) => !part || part === "." || part === ".."))
      throw new Error("artifact path must be relative without empty, '.' or '..' components");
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
    this.call(AgentDefinition, "/agents", { method: "POST", body: d });
  agentRemove = (name: string) => this.call(Ok, `/agents/${enc(name)}`, { method: "DELETE" });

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
  nodeAdd = (url: string, token: string) =>
    this.call(NodeStatus, "/cluster/nodes", { method: "POST", body: { url, token } });
  nodeRemove = (name: string) => this.call(Ok, `/cluster/nodes/${enc(name)}`, { method: "DELETE" });
  exposeStatus = () => this.call(ExposeStatus, "/cluster/expose");
  expose = (listen: string | null) =>
    this.call(ExposeStatus, "/cluster/expose", { method: "POST", body: { listen } });
  clusterToken = (rotate = false) =>
    this.call(
      z.object({ token: z.string() }),
      rotate ? "/cluster/token/rotate" : "/cluster/token",
      rotate ? { method: "POST" } : {},
    ).then((r) => r.token);

  datasets = () => this.call(DatasetList, "/datasets").then((r) => r.datasets);
  datasetPut = (d: DatasetInput) => this.call(Dataset, "/datasets", { method: "POST", body: d });
  datasetRemove = (name: string) => this.call(Ok, `/datasets/${enc(name)}`, { method: "DELETE" });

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
  benchInfo = (name: string) =>
    this.call(BenchTaskList, `/benchmarks/${enc(name)}/tasks`, { timeoutMs: 180_000 });
  benchTasks = (name: string) => this.benchInfo(name).then((r) => r.tasks);
  benchSplit = (name: string, body: BenchSplitRequest) =>
    this.call(BenchSplitResult, `/benchmarks/${enc(name)}/split`, {
      method: "POST",
      body,
      timeoutMs: 180_000,
    });
  benchTaskFile = (id: string) => this.call(TaskFileInput, `/bench/jobs/${enc(id)}/tasks-file`);
  benchSubmission = (requestId: string) =>
    this.call(BenchSubmissionLookup, `/bench/submissions/${enc(requestId)}`);
  benchSubmit = (spec: BenchJobSubmissionInput, folder?: string) =>
    this.call(BenchJob, `/bench/jobs${folderQuery(folder)}`, {
      method: "POST",
      body: spec,
      timeoutMs: 600_000,
    });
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
  benchDeleteJob = (id: string) =>
    this.call(RunDeletion, `/bench/jobs/${enc(id)}`, { method: "DELETE", timeoutMs: 600_000 });
  benchCatalog = (refresh: string[] = []) =>
    this.call(
      BenchCatalog,
      `/bench/catalog${refresh.length ? `?refresh=${refresh.map(enc).join(",")}` : ""}`,
    );
  benchResources = () => this.call(PreparationCatalog, "/bench/resources");
  benchGuide = (family: string) =>
    this.call(PreparationGuide, `/bench/resources/${enc(family)}/guide`);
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
  benchJobsPage = (filter: BenchJobFilter = {}) => {
    const value = BenchJobFilter.parse(filter);
    const query = new URLSearchParams();
    if (value.limit !== undefined) query.set("limit", String(value.limit));
    if (value.search) query.set("search", value.search);
    if (value.state) query.set("state", value.state);
    if (value.before) query.set("before", JSON.stringify(value.before));
    return this.call(BenchJobList, `/bench/jobs${query.size ? `?${query}` : ""}`).then((page) => {
      if ((value.search || value.state || value.before) && page.next === undefined)
        throw new Error("This daemon cannot query evaluation history; update or restart Orbit.");
      return page;
    });
  };
  benchJobs = (limit = 200) => this.benchJobsPage({ limit }).then((r) => r.jobs);
  benchJob = (id: string) => this.call(BenchJobDetail, `/bench/jobs/${enc(id)}`);
  benchReports = (id: string) =>
    this.call(z.object({ reports: z.array(BenchReport) }), `/bench/jobs/${enc(id)}/reports`).then(
      (r) => r.reports,
    );
  benchTransfer = (query: TransferQuery = {}) => {
    const q = TransferQuery.parse(query);
    const search = q.parentBundle
      ? `?parentBundle=${enc(q.parentBundle)}&childBundle=${enc(q.childBundle as string)}`
      : "";
    return this.call(TransferMatrix, `/bench/transfer${search}`);
  };
  benchGatePlan = (body: GateSubmissionInput) =>
    this.call(GatePlan, "/bench/gates/plan", { method: "POST", body });
  benchGateBundleCheck = (body: GateBundleInput) =>
    this.call(GateBundleCheck, "/bench/gates/check-bundle", { method: "POST", body });
  benchGate = (body: GateSubmissionInput) =>
    this.call(GateRecord, "/bench/gates", { method: "POST", body });
  benchGates = (child?: string) =>
    this.call(GateList, `/bench/gates${child ? `?child=${enc(child)}` : ""}`).then(
      (r) => r.records,
    );
  benchGateRecord = (id: string) => this.call(GateRecord, `/bench/gates/${enc(id)}`);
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

/** Return a client for a live daemon, or null when none is reachable. */
export async function tryConnect(paths: OrbitPaths): Promise<OrbitClient | null> {
  const info = readDaemonInfo(paths);
  if (!info) return null;
  const client = new OrbitClient(info);
  try {
    await client.health();
    return client;
  } catch {
    return null;
  }
}
