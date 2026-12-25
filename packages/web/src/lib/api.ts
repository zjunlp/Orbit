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
  BenchJobCheck,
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
  BenchTimeline,
  BenchUsage,
  CalibrationRequestInput,
  DoctorReport,
  EnvironmentByKind,
  EnvironmentKind,
  EvidencePage,
  EvidenceQueryInput,
  ExperimentConfig,
  FolderMoveResult,
  FolderStat,
  Health,
  Ledger,
  LogChunk,
  MethodList,
  Metrics,
  NodeResources,
  NodeStatus,
  NotifyTarget,
  PlacementPreview,
  PolicyList,
  PreparationCatalog,
  PreparationGuide,
  PreparationInput,
  PreparationPreview,
  PreparationStatus,
  Run,
  RunCursor,
  RunDeletion,
  RunEvent,
  RunList,
  RunPlacement,
  RunSessions,
  RunSubmissionInput,
  RunSubmissionLookup,
  ScheduleTrace,
  ScheduleTraceRequest,
  TaskFileInput,
  TrajectoryExportInput,
  TrajectoryExportResult,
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

export interface TrialRef {
  job: string;
  trial: string;
  report?: number;
}

async function reportEvidence(
  ref: TrialRef,
  kind: "agent_trajectory" | "environment_trajectory",
  signal?: AbortSignal,
) {
  const page = await req<EvidencePage>("/evidence/query", {
    method: "POST",
    body: JSON.stringify({
      job: ref.job,
      reportRevision: ref.report,
      trials: [ref.trial],
      include: [kind],
      content: true,
      sensitiveText: "redact",
    } satisfies EvidenceQueryInput),
    signal,
  });
  const sample = page.samples[0];
  if (page.job !== ref.job || page.reportRevision !== ref.report || sample?.trial !== ref.trial)
    throw new Error("The requested report sample is unavailable.");
  return sample.evidence;
}

const enc = encodeURIComponent;

async function postEvaluation<T>(path: string, spec: BenchJobSubmissionInput, folder: string) {
  if (spec.methods.some((method) => method.agentVersion)) {
    const health = await req<Health>("/health", { cache: "no-store" });
    if (!health.checks?.includes("bench.agentVersion"))
      throw new Error("Update the daemon before using a pinned Agent CLI version.");
  }
  return req<T>(`${path}${folder ? `?folder=${enc(folder)}` : ""}`, {
    method: "POST",
    body: JSON.stringify(spec),
  });
}

export const api = {
  health: () => req<{ ok: boolean }>("/health"),
  runs: (limit = 1000) => api.runsPage(limit).then((r) => r.runs),
  runsPage: (limit = 1000, before?: RunCursor) =>
    req<RunList>(`/runs?limit=${limit}${before ? `&before=${enc(JSON.stringify(before))}` : ""}`),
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
  checkRun: (spec: Run["spec"], signal?: AbortSignal) =>
    req<DoctorReport>("/runs/check", { method: "POST", body: JSON.stringify(spec), signal }),
  submit: (input: RunSubmissionInput, folder = "") =>
    req<Run>(`/runs${folder ? `?folder=${enc(folder)}` : ""}`, {
      method: "POST",
      body: JSON.stringify(input),
    }),
  runSubmission: (requestId: string, signal?: AbortSignal) =>
    req<RunSubmissionLookup>(`/runs/submissions/${enc(requestId)}`, { signal, cache: "no-store" }),
  previewPlacement: (id: string, target: RunPlacement, signal?: AbortSignal) =>
    req<PlacementPreview>(`/runs/${enc(id)}/placement/check`, {
      method: "POST",
      body: JSON.stringify(target),
      signal,
    }),
  place: (id: string, target: RunPlacement) =>
    req<Run>(`/runs/${enc(id)}/placement`, { method: "PUT", body: JSON.stringify(target) }),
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
  environment: async <K extends EnvironmentKind>(
    id: string,
    path: string,
    kind: K,
    session = id,
    signal?: AbortSignal,
    ref?: TrialRef,
  ): Promise<EnvironmentByKind[K]> => {
    if (ref?.report !== undefined) {
      const { environment_trajectory: trace } = await reportEvidence(
        ref,
        "environment_trajectory",
        signal,
      );
      const file = trace?.files.find((f) => f.run === id && f.path === path && f.kind === kind);
      if (!file?.content)
        throw new Error(
          file?.reason ?? trace?.reason ?? "This report has no matching environment recording.",
        );
      return file.content as EnvironmentByKind[K];
    }
    return req<EnvironmentByKind[K]>(
      `/runs/${enc(id)}/environment?${new URLSearchParams({ path, kind, session })}`,
      { signal },
    );
  },
  exportTrajectories: (input: TrajectoryExportInput) =>
    req<TrajectoryExportResult>("/trajectory/export", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  trajectory: async (id: string, signal?: AbortSignal, ref?: TrialRef) => {
    if (ref?.report !== undefined) {
      const { agent_trajectory: trace } = await reportEvidence(ref, "agent_trajectory", signal);
      if (!trace?.pinned || trace.run !== id)
        throw new Error("This report did not pin an Agent trajectory for this Run.");
      if (!trace.content || Array.isArray(trace.content))
        throw new Error(trace.reason ?? "The saved Agent trajectory is unavailable.");
      return trace.content;
    }
    return req<AtifTrajectory | null>(`/runs/${enc(id)}/trajectory`, { signal });
  },
  rebuildTrajectory: (id: string, source?: AtifSource) =>
    req<AtifTrajectory | null>(`/runs/${enc(id)}/trajectory/rebuild`, {
      method: "POST",
      body: JSON.stringify({ source }),
    }),
  session: (id: string, signal?: AbortSignal) =>
    req<RunSessions>(`/runs/${enc(id)}/session`, { signal }),
  resources: (signal?: AbortSignal) => req<NodeResources>("/resources", { signal }),
  ledger: (signal?: AbortSignal) => req<Ledger>("/ledger", { signal }),
  nodeAdd: (host: string, observeOnly?: boolean) =>
    req<NodeStatus>("/cluster/nodes", {
      method: "POST",
      body: JSON.stringify({ host, observeOnly }),
    }),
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
  benchExperimentConfig: (jobs: string[]) =>
    req<ExperimentConfig>(
      `/bench/experiment-config?${jobs.map((j) => `job=${enc(j)}`).join("&")}`,
      { cache: "no-store" },
    ),
  benchTaskFile: (id: string, signal?: AbortSignal) =>
    req<TaskFileInput>(`/bench/jobs/${enc(id)}/tasks-file`, { signal, cache: "no-store" }),
  benchCheck: (spec: BenchJobSubmissionInput, folder = "") =>
    postEvaluation<BenchJobCheck>("/bench/jobs/check", spec, folder),
  benchSubmit: (spec: BenchJobSubmissionInput, folder = "") =>
    postEvaluation<BenchJob>("/bench/jobs", spec, folder),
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
  benchCatalogStatic: (signal?: AbortSignal) =>
    req<BenchCatalog>("/bench/catalog?static=1", { signal }),
  benchCatalog: (refresh: string[] = [], signal?: AbortSignal) =>
    req<BenchCatalog>(
      `/bench/catalog${refresh.length ? `?refresh=${refresh.map(enc).join(",")}` : ""}`,
      { signal },
    ),
  benchResources: (signal?: AbortSignal) => req<PreparationCatalog>("/bench/resources", { signal }),
  benchGuide: (family: string, signal?: AbortSignal) =>
    req<PreparationGuide>(`/bench/resources/${enc(family)}/guide`, { signal }),
  benchPreparePlan: (family: string, body: PreparationInput) =>
    req<PreparationPreview>(`/bench/resources/${enc(family)}/plan`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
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
  benchScheduleTrace: (input: ScheduleTraceRequest, signal?: AbortSignal) =>
    req<ScheduleTrace>("/bench/schedule-trace", {
      method: "POST",
      body: JSON.stringify(input),
      signal,
    }),
  benchTimeline: (id: string, signal?: AbortSignal) =>
    req<BenchTimeline>(`/bench/jobs/${enc(id)}/timeline`, { signal }),
  benchReports: (id: string, signal?: AbortSignal, revision?: string) =>
    req<{ reports: BenchReport[] }>(
      `/bench/jobs/${enc(id)}/reports${revision === undefined ? "" : `?revision=${enc(revision)}`}`,
      { signal },
    ).then((r) => r.reports),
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
