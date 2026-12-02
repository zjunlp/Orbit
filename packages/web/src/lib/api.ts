// Typed fetch helpers for the daemon API. Types come from the shared contracts (type-only import,
// so zod is not bundled); the daemon validates, the Web trusts its own daemon.
import type {
  AgentCatalog,
  AgentList,
  Artifacts,
  AtifSource,
  AtifTrajectory,
  AuthProfile,
  AuthTestResult,
  BenchCatalog,
  BenchCompare,
  BenchCompatibility,
  BenchConsolidateInput,
  BenchConsolidateResult,
  BenchInitRequest,
  BenchInitResult,
  BenchJob,
  BenchJobDetail,
  BenchJobFilter,
  BenchJobList,
  BenchJobSubmissionInput,
  BenchLabels,
  Benchmark,
  BenchmarkInput,
  BenchRegistrationCheck,
  BenchReport,
  BenchRescoreInput,
  BenchRescoreResult,
  BenchSplitRequest,
  BenchSplitResult,
  BenchSubmissionLookup,
  BenchTaskList,
  BenchUsage,
  CalibrationRequestInput,
  DoctorReport,
  EnvironmentByKind,
  EnvironmentKind,
  FolderMoveResult,
  FolderStat,
  GateBundleCheck,
  GateBundleInput,
  GatePlan,
  GateRecord,
  GateRecordSummary,
  GateSubmissionInput,
  Ledger,
  LogChunk,
  MethodList,
  Metrics,
  NotifyTarget,
  PolicyList,
  PreparationCatalog,
  PreparationGuide,
  PreparationInput,
  PreparationStatus,
  Run,
  RunCursor,
  RunDeletion,
  RunEvent,
  RunFilter,
  RunList,
  RunSessions,
  RunSubmissionInput,
  RunSubmissionLookup,
  TaskFileInput,
  TrajectoryExportInput,
  TrajectoryExportResult,
  TransferMatrix,
  TransferQuery,
  WarmBundleExportHistory,
  WarmBundleExportHistoryInput,
  WarmBundleExportInput,
  WarmBundleExportResult,
  WarmBundleRecoveryInput,
  WarmBundleRecoveryResult,
  WarmLog,
  WarmLogInput,
  WarmStepInput,
} from "@zjunlp/orbit/contracts";

export type {
  AgentCatalog,
  AgentCatalogEntry,
  Artifacts,
  AtifTrajectory,
  AuthProfile,
  BenchCatalog,
  BenchCompare,
  BenchCompatibility,
  BenchJob,
  BenchJobDetail,
  BenchJobFilter,
  BenchJobList,
  BenchJobSpecInput,
  Benchmark,
  BenchTask,
  BenchTaskList,
  CalibrationCheck,
  CalibrationReport,
  CapabilityState,
  CatalogEntry,
  CatalogMethod,
  CodeSnapshot,
  CompatibilityCell,
  FolderStat,
  Gpu,
  GpuProcess,
  Lease,
  Ledger,
  LogChunk,
  Method,
  MethodLine,
  MethodList,
  MethodRevisionEntry,
  MethodSummary,
  Metrics,
  NodeResources,
  NodeStatus,
  NotifyTarget,
  Outcome,
  Review,
  ReviewFile,
  ReviewItem,
  Run,
  RunEvent,
  RunSessions,
  RunState,
  Scoring,
  SessionMessage,
  SessionTranscript,
  TrajectoryExportInput,
  TrajectoryExportResult,
  Trial,
} from "@zjunlp/orbit/contracts";

export const API = "/api/v1";

export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** Set when any request returns 401; the shell then shows the login hint. */
export const authState = { unauthorized: false, listeners: new Set<() => void>() };

export async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(API + path, {
    ...init,
    headers: { "content-type": "application/json", ...init?.headers },
  });
  if (res.status === 401) {
    authState.unauthorized = true;
    for (const l of authState.listeners) l();
  }
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new HttpError(res.status, body?.error ?? res.statusText);
  }
  return (await res.json()) as T;
}

const enc = encodeURIComponent;

export const api = {
  health: () => req<{ ok: boolean }>("/health"),
  runs: (limit = 1000) => api.runsPage(limit).then((r) => r.runs),
  runsPage: (limit = 1000, before?: RunCursor, filter: Pick<RunFilter, "warm"> = {}) =>
    req<RunList>(
      `/runs?limit=${limit}${before ? `&before=${enc(JSON.stringify(before))}` : ""}${filter.warm === undefined ? "" : `&warm=${filter.warm}`}`,
    ),
  warmRuns: (limit = 100, before?: RunCursor): Promise<RunList> =>
    api.runsPage(limit, before, { warm: true }),
  allRuns: async (): Promise<Run[]> => {
    const runs: Run[] = [];
    let before: RunCursor | undefined;
    do {
      const page = await api.runsPage(1000, before);
      runs.push(...page.runs);
      before = page.next ?? undefined;
    } while (before);
    return runs;
  },
  run: (id: string, signal?: AbortSignal) => req<Run>(`/runs/${enc(id)}`, { signal }),
  submit: (input: RunSubmissionInput, folder = "") =>
    req<Run>(`/runs${folder ? `?folder=${enc(folder)}` : ""}`, {
      method: "POST",
      body: JSON.stringify(input),
    }),
  runSubmission: (requestId: string, signal?: AbortSignal) =>
    req<RunSubmissionLookup>(`/runs/submissions/${enc(requestId)}`, { signal, cache: "no-store" }),
  warm: (id: string, signal?: AbortSignal) => req<Run>(`/runs/${enc(id)}/warm`, { signal }),
  warmLog: (id: string, requestId: string, query: WarmLogInput = {}, signal?: AbortSignal) => {
    const search = new URLSearchParams();
    if (query.offset !== undefined) search.set("offset", String(query.offset));
    if (query.limit !== undefined) search.set("limit", String(query.limit));
    return req<WarmLog>(`/runs/${enc(id)}/warm/steps/${enc(requestId)}/log?${search}`, {
      signal,
      cache: "no-store",
    });
  },
  warmStep: (id: string, input: WarmStepInput) =>
    req<Run>(`/runs/${enc(id)}/warm/steps`, { method: "POST", body: JSON.stringify(input) }),
  exportWarmBundle: (id: string, requestId: string, input: WarmBundleExportInput) =>
    req<WarmBundleExportResult>(`/runs/${enc(id)}/warm/steps/${enc(requestId)}/export-bundle`, {
      method: "POST",
      body: JSON.stringify(input),
    }),
  warmBundleExports: (
    id: string,
    query: WarmBundleExportHistoryInput = {},
    signal?: AbortSignal,
  ) => {
    const params = new URLSearchParams();
    if (query.limit !== undefined) params.set("limit", String(query.limit));
    if (query.before !== undefined) params.set("before", String(query.before));
    return req<WarmBundleExportHistory>(`/runs/${enc(id)}/warm/exports?${params}`, { signal });
  },
  recoverWarmBundle: (id: string, requestId: string, input: WarmBundleRecoveryInput) =>
    req<WarmBundleRecoveryResult>(`/runs/${enc(id)}/warm/steps/${enc(requestId)}/recover-bundle`, {
      method: "POST",
      body: JSON.stringify(input),
    }),
  closeWarm: (id: string) => req<Run>(`/runs/${enc(id)}/warm/close`, { method: "POST" }),
  cancelWarmStep: (id: string, requestId: string) =>
    req<Run>(`/runs/${enc(id)}/warm/steps/${enc(requestId)}/cancel`, { method: "POST" }),
  resume: (id: string) =>
    req<Run>(`/runs/${enc(id)}/resume`, { method: "POST", body: JSON.stringify({}) }),
  cancel: (id: string) => req<Run>(`/runs/${enc(id)}/cancel`, { method: "POST" }),
  deleteRuns: (ids: string[]) =>
    req<RunDeletion>("/runs/delete", { method: "POST", body: JSON.stringify({ ids }) }),
  note: (id: string, note: string) =>
    req<Run>(`/runs/${enc(id)}/note`, { method: "PUT", body: JSON.stringify({ note }) }),
  events: (id: string) =>
    req<{ events: RunEvent[] }>(`/runs/${enc(id)}/events`).then((r) => r.events),
  logs: (id: string, offset: number, limit = 1024 * 1024, revision?: string) =>
    req<LogChunk>(
      `/runs/${enc(id)}/logs?offset=${offset}&limit=${limit}${revision ? `&revision=${enc(revision)}` : ""}`,
    ),
  metrics: (id: string, signal?: AbortSignal) =>
    req<Metrics>(`/runs/${enc(id)}/metrics`, { signal }),
  artifacts: (id: string, signal?: AbortSignal, path?: string) =>
    req<Artifacts>(`/runs/${enc(id)}/artifacts${path ? `?path=${enc(path)}` : ""}`, { signal }),
  diff: (id: string) => req<{ patch: string; truncated: boolean }>(`/runs/${enc(id)}/diff`),
  environment: <K extends EnvironmentKind>(
    id: string,
    path: string,
    kind: K,
    session = id,
    signal?: AbortSignal,
  ) =>
    req<EnvironmentByKind[K]>(
      `/runs/${enc(id)}/environment?${new URLSearchParams({ path, kind, session })}`,
      { signal },
    ),
  exportTrajectories: (input: TrajectoryExportInput) =>
    req<TrajectoryExportResult>("/trajectory/export", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  trajectory: (id: string, signal?: AbortSignal) =>
    req<AtifTrajectory | null>(`/runs/${enc(id)}/trajectory`, { signal }),
  rebuildTrajectory: (id: string, source?: AtifSource) =>
    req<AtifTrajectory | null>(`/runs/${enc(id)}/trajectory/rebuild`, {
      method: "POST",
      body: JSON.stringify({ source }),
    }),
  session: (id: string, signal?: AbortSignal) =>
    req<RunSessions>(`/runs/${enc(id)}/session`, { signal }),
  ledger: (signal?: AbortSignal) => req<Ledger>("/ledger", { signal }),
  doctor: (signal?: AbortSignal) => req<DoctorReport>("/doctor", { signal }),
  authProfiles: (signal?: AbortSignal) =>
    req<{ profiles: AuthProfile[] }>("/auth", { signal }).then((r) => r.profiles),
  agents: () => req<AgentList>("/agents").then((r) => r.agents),
  authRemove: (name: string) => req<{ ok: boolean }>(`/auth/${enc(name)}`, { method: "DELETE" }),
  authTest: (name: string) =>
    req<AuthTestResult>(`/auth/${enc(name)}/test`, { method: "POST", body: "{}" }),
  notifyTargets: (signal?: AbortSignal) =>
    req<{ targets: NotifyTarget[] }>("/notify", { signal }).then((r) => r.targets),
  notifyRemove: (name: string) =>
    req<{ ok: boolean }>(`/notify/${enc(name)}`, { method: "DELETE" }),
  notifyTest: (name: string) =>
    req<{ ok: boolean }>(`/notify/${enc(name)}/test`, { method: "POST" }),
  benchInit: (body: BenchInitRequest) =>
    req<BenchInitResult>("/bench/init", { method: "POST", body: JSON.stringify(body) }),
  benchRegistrationCheck: (body: BenchmarkInput) =>
    req<BenchRegistrationCheck>("/benchmarks/check", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  benchRegister: (body: BenchmarkInput) =>
    req<Benchmark>("/benchmarks?createOnly=true", { method: "POST", body: JSON.stringify(body) }),
  benchmarks: (signal?: AbortSignal) =>
    req<{ benchmarks: Benchmark[] }>("/benchmarks", { signal, cache: "no-store" }).then(
      (r) => r.benchmarks,
    ),
  policies: (signal?: AbortSignal) => req<PolicyList>("/policies", { signal, cache: "no-store" }),
  benchInfo: (name: string) => req<BenchTaskList>(`/benchmarks/${enc(name)}/tasks`),
  benchTasks: (name: string) => api.benchInfo(name).then((r) => r.tasks),
  benchSplit: (name: string, body: BenchSplitRequest) =>
    req<BenchSplitResult>(`/benchmarks/${enc(name)}/split`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  benchTaskFile: (id: string, signal?: AbortSignal) =>
    req<TaskFileInput>(`/bench/jobs/${enc(id)}/tasks-file`, { signal, cache: "no-store" }),
  benchSubmit: (spec: BenchJobSubmissionInput, folder = "") =>
    req<BenchJob>(`/bench/jobs${folder ? `?folder=${enc(folder)}` : ""}`, {
      method: "POST",
      body: JSON.stringify(spec),
    }),
  benchSubmission: (requestId: string, signal?: AbortSignal) =>
    req<BenchSubmissionLookup>(`/bench/submissions/${enc(requestId)}`, { signal }),
  benchJobsPage: (filter: BenchJobFilter = {}, signal?: AbortSignal) => {
    const query = new URLSearchParams();
    if (filter.limit !== undefined) query.set("limit", String(filter.limit));
    if (filter.search) query.set("search", filter.search);
    if (filter.state) query.set("state", filter.state);
    if (filter.before !== undefined) query.set("before", JSON.stringify(filter.before));
    return req<BenchJobList>(`/bench/jobs${query.size ? `?${query}` : ""}`, {
      signal,
      cache: "no-store",
    });
  },
  benchJobs: (signal?: AbortSignal) =>
    req<BenchJobList>("/bench/jobs", { signal, cache: "no-store" }).then((r) => r.jobs),
  agentCatalog: (signal?: AbortSignal) => req<AgentCatalog>("/agents/catalog", { signal }),
  benchCompatibility: (benchmark?: string, signal?: AbortSignal) =>
    req<BenchCompatibility>(
      `/bench/compatibility${benchmark === undefined ? "" : `?benchmark=${enc(benchmark)}`}`,
      { signal },
    ),
  methods: (metric?: string, signal?: AbortSignal) =>
    req<MethodList>(`/methods${metric ? `?metric=${encodeURIComponent(metric)}` : ""}`, {
      signal,
      cache: "no-store",
    }).then((r) => r.methods),
  benchLabel: (name: string, labels: BenchLabels) =>
    req<Benchmark>(`/benchmarks/${enc(name)}/labels`, {
      method: "PATCH",
      body: JSON.stringify(labels),
    }),
  benchCatalog: (refresh: string[] = [], signal?: AbortSignal) =>
    req<BenchCatalog>(
      `/bench/catalog${refresh.length ? `?refresh=${refresh.map(enc).join(",")}` : ""}`,
      { signal },
    ),
  benchResources: (signal?: AbortSignal) => req<PreparationCatalog>("/bench/resources", { signal }),
  benchGuide: (family: string, signal?: AbortSignal) =>
    req<PreparationGuide>(`/bench/resources/${enc(family)}/guide`, { signal }),
  benchPrepare: (family: string, body: PreparationInput) =>
    req<Run>(`/bench/resources/${enc(family)}/prepare`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  benchPreparation: (id: string, signal?: AbortSignal) =>
    req<PreparationStatus>(`/bench/preparations/${enc(id)}`, { signal }),
  benchCalibrate: (body: CalibrationRequestInput) =>
    req<BenchJob>("/bench/calibrations", { method: "POST", body: JSON.stringify(body) }),
  benchJob: (id: string, signal?: AbortSignal) =>
    req<BenchJobDetail>(`/bench/jobs/${enc(id)}`, { signal }),
  benchUsage: (ids: string[], signal?: AbortSignal) =>
    req<BenchUsage>(`/bench/usage?jobs=${ids.map(enc).join(",")}`, { signal }),
  benchReports: (id: string) =>
    req<{ reports: BenchReport[] }>(`/bench/jobs/${enc(id)}/reports`).then((r) => r.reports),
  benchTransfer: (query: TransferQuery = {}, signal?: AbortSignal) => {
    const search = new URLSearchParams();
    if (query.parentBundle) search.set("parentBundle", query.parentBundle);
    if (query.childBundle) search.set("childBundle", query.childBundle);
    return req<TransferMatrix>(`/bench/transfer${search.size ? `?${search}` : ""}`, { signal });
  },
  benchGatePlan: (body: GateSubmissionInput) =>
    req<GatePlan>("/bench/gates/plan", { method: "POST", body: JSON.stringify(body) }),
  benchGateBundleCheck: (body: GateBundleInput) =>
    req<GateBundleCheck>("/bench/gates/check-bundle", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  benchGate: (body: GateSubmissionInput) =>
    req<GateRecord>("/bench/gates", { method: "POST", body: JSON.stringify(body) }),
  benchGates: (child?: string) =>
    req<{ records: GateRecordSummary[] }>(
      `/bench/gates${child ? `?child=${enc(child)}` : ""}`,
    ).then((r) => r.records),
  benchGateRecord: (id: string) => req<GateRecord>(`/bench/gates/${enc(id)}`),
  benchCancel: (id: string) => req<BenchJob>(`/bench/jobs/${enc(id)}/cancel`, { method: "POST" }),
  /** Pass the preview digest as `expect` when applying. */
  benchConsolidate: (id: string, body: BenchConsolidateInput) =>
    req<BenchConsolidateResult>(`/bench/jobs/${enc(id)}/consolidate`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  benchRescore: (id: string, body: BenchRescoreInput = {}) =>
    req<BenchRescoreResult>(`/bench/jobs/${enc(id)}/rescore`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  benchDeleteJob: (id: string) => req<RunDeletion>(`/bench/jobs/${enc(id)}`, { method: "DELETE" }),
  benchCompare: (ids: string[], signal?: AbortSignal) =>
    req<BenchCompare>(`/bench/compare?jobs=${ids.map(enc).join(",")}`, {
      signal,
      cache: "no-store",
    }),
  folders: () => req<{ folders: FolderStat[] }>("/folders").then((r) => r.folders),
  move: (ids: string[], folder: string) =>
    req<FolderMoveResult>("/folders/move", {
      method: "POST",
      body: JSON.stringify({ ids, folder }),
    }),
};

export const fileUrl = (id: string, path: string, download = false) =>
  `${API}/runs/${enc(id)}/files/${path.split("/").map(enc).join("/")}${download ? "?download=1" : ""}`;
export const logUrl = (id: string, download = false) =>
  `${API}/runs/${enc(id)}/log.txt${download ? "?download=1" : ""}`;
