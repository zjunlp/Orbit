import type {
  AgentDefinition,
  AgentInfo,
  AuthProfile,
  BenchCapabilities,
  BenchJob,
  BenchJobMethodsList,
  BenchJobSubmissionInput,
  Benchmark,
  BenchTaskList,
  Method,
  PolicyDefinition,
  SamplePlan,
} from "@zjunlp/orbit/contracts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { IconCheck } from "../../components/icons.tsx";
import { PageHeader } from "../../components/PageHeader.tsx";
import { TopBar } from "../../components/TopBar.tsx";
import { Empty, Link, Loading } from "../../components/ui.tsx";
import { api } from "../../lib/api.ts";
import { amount, jobPath } from "../../lib/format.ts";
import { useLocation, useUnsavedChanges } from "../../lib/router.ts";
import { type Async, useAsync } from "../../lib/use.ts";
import { CompatibilityRefresh, CompatibilityStatus } from "./CompatibilityStatus.tsx";
import { jobLabel, useRegistrationRefreshOnFocus } from "./common.tsx";
import {
  BatchSizeError,
  buildMethods,
  capabilityAllows,
  compatibilityCells,
  configurationBlocker,
  copiedMethods,
  draftModel,
  evaluationSpec,
  evaluationTasks,
  evaluationTimeoutMin,
  importMethods,
  isCliAgent,
  METHOD_TYPES,
  type MethodDraft,
  methodDraft,
  methodHistory,
  methodTypes,
  parseSamplePlan,
  policyRegistrationChanged,
  policyResourceValues,
  profileAllowed,
  type ReviewValue,
  registrationChanged,
  reviewValues,
  runParameters,
  samplePlanTasks,
  taskMethodBlocker,
  taskResourceReview,
  taskSubset,
  withLineage,
} from "./new-job.ts";
import { SubmissionRecovery, useSubmissionFlow } from "./SubmissionRecovery.tsx";
import { submissionQuery } from "./submission-draft.ts";
import { TaskFilePicker, TaskFileSummary } from "./TaskFilePicker.tsx";
import {
  persistTaskFileDraft,
  restoreTaskFileDraft,
  type TaskFileSelection,
  taskSelectionError,
} from "./task-file.ts";
import "./launch.css";

const TYPE_LABEL: Record<string, string> = {
  empty: "Empty baseline",
  external: "External policy",
  codex: "Codex",
  "claude-code": "Claude Code",
  oracle: "Oracle baseline",
  policy: "Registered policy",
};
const typeLabel = (agent: string) => TYPE_LABEL[agent] ?? agent;
const TASK_PAGE = 100;
type ReviewedPolicy = { definition: PolicyDefinition; digest: string };

// The guard and React must agree about which links replace the form.
function formRoute(query: URLSearchParams, hash: string) {
  return {
    from: query.get("from") ?? "",
    preset: query.get("benchmark") ?? "",
    preferredAgent: query.get("agent") ?? "",
    subset: taskSubset(query, hash),
    derive: {
      parent: query.get("parent") ?? "",
      method: query.get("method") ?? "",
      informedBy: (query.get("informedBy") ?? "").split(",").filter(Boolean),
    },
    retiredDraft: [
      "candidateBundle",
      "candidateDigest",
      "candidateRun",
      "candidateStep",
      "candidateCapturedAt",
      "scenarioDigest",
    ].some((key) => query.has(key)),
  };
}

function sameSetups(current: MethodDraft[], initial: MethodDraft[]) {
  return (
    current === initial ||
    (current.length === initial.length &&
      current.every((draft, index) => {
        const previous = initial[index];
        // Importing an identical configuration gives it a new UI key.
        return (
          draft === previous ||
          JSON.stringify({ ...draft, id: undefined }) ===
            JSON.stringify({ ...previous, id: undefined })
        );
      }))
  );
}

export function NewBenchJob() {
  const loc = useLocation();
  const request = submissionQuery(loc.query);
  const recovering = Boolean(request.error || request.requestId);
  const submission = useSubmissionFlow();
  const route = formRoute(loc.query, loc.hash);
  const { from, preset, preferredAgent, subset, derive, retiredDraft } = route;
  const sourceId = recovering ? "" : from;
  const source = useAsync(
    (signal) => (sourceId ? api.benchJobOnly(sourceId, signal) : Promise.resolve(null)),
    [],
    { resetKey: sourceId },
  );
  const benchmarks = useAsync(
    (signal) => (recovering ? Promise.resolve([]) : api.benchmarks(signal)),
    [recovering],
  );
  const waitingForFirst =
    !recovering && !benchmarks.loading && !benchmarks.error && benchmarks.data?.length === 0;
  useRegistrationRefreshOnFocus(waitingForFirst, benchmarks.reload);
  const profiles = useAsync(
    (signal) => (recovering ? Promise.resolve([]) : api.authProfiles(signal)),
    [recovering],
  );
  const agents = useAsync(
    (signal) => (recovering ? Promise.resolve([]) : api.agents(signal)),
    [recovering],
  );
  const loadedSource = source.data ?? undefined;
  let sourceMethods: Method[] = [];
  let copyError = source.error;
  if (loadedSource && !recovering) {
    try {
      sourceMethods = copiedMethods(loadedSource, derive.method, derive.parent);
    } catch (error) {
      copyError = (error as Error).message;
    }
  }

  return (
    <>
      <TopBar crumbs={[{ label: "Evaluations", href: "/bench" }, { label: "New evaluation" }]} />
      <div className="page">
        <div className="page-pad bench-launch">
          {request.error ? (
            <Empty title="Evaluation request cannot be recovered">
              <p role="alert">{request.error}</p>
              <Link className="btn" href="/bench">
                Back to evaluations
              </Link>
            </Empty>
          ) : request.requestId ? (
            <SubmissionRecovery
              key={request.requestId}
              requestId={request.requestId}
              knownJobId={request.jobId}
              knownConflict={request.conflict}
              onRetry={submission.retry}
            />
          ) : loc.query.has("taskSubset") && !subset?.length ? (
            <Empty title="Task selection is incomplete">
              <p role="alert">
                Reopen the full link or select tasks again in the source evaluation.
              </p>
              {from && <Link href={jobPath(from)}>Back to evaluation</Link>}
            </Empty>
          ) : retiredDraft ? (
            <Empty title="This evaluation draft uses a retired workflow">
              <p role="alert">
                Warm candidate drafts and Scenario workflows are no longer supported.
              </p>
              <Link className="btn" href="/bench/new">
                Start a new evaluation
              </Link>
            </Empty>
          ) : benchmarks.error ? (
            <div className="callout" role="alert">
              {benchmarks.error}
              <button
                type="button"
                className="btn sm"
                disabled={benchmarks.loading}
                aria-busy={benchmarks.loading}
                onClick={benchmarks.reload}
              >
                {benchmarks.loading ? "Retrying…" : "Retry"}
              </button>
            </div>
          ) : !benchmarks.data ? (
            <Loading what="Loading registered environments" />
          ) : from && copyError ? (
            <Empty title="Could not copy this evaluation">
              <p role="alert">{copyError}</p>
              {source.error && (
                <button
                  type="button"
                  className="btn"
                  disabled={source.loading}
                  onClick={source.reload}
                >
                  {source.loading ? "Retrying…" : "Retry"}
                </button>
              )}
              <p>
                <Link href="/bench/new">Create a new evaluation</Link>
              </p>
            </Empty>
          ) : from && !loadedSource ? (
            <Loading what="Loading evaluation configuration" />
          ) : !benchmarks.data.length ? (
            <Empty title="No registered environments">
              <p>Choose a benchmark to prepare locally or register an existing adapter.</p>
              <div className="row bench-wrap">
                <Link className="btn primary" href="/benchmarks">
                  Browse benchmarks
                </Link>
                <Link className="btn" href="/benchmarks?mode=add">
                  Add a benchmark
                </Link>
                <button
                  type="button"
                  className="btn"
                  disabled={benchmarks.loading}
                  onClick={benchmarks.reload}
                >
                  {benchmarks.loading ? "Checking registrations…" : "Refresh registrations"}
                </button>
              </div>
            </Empty>
          ) : (
            <NewJobForm
              key={JSON.stringify(route)}
              onSubmit={submission.begin}
              derive={derive}
              benchmarks={benchmarks.data}
              source={loadedSource}
              sourceMethods={sourceMethods}
              preset={preset}
              subset={subset}
              preferredAgent={isCliAgent(preferredAgent) ? preferredAgent : ""}
              profiles={profiles.loading || profiles.error ? undefined : profiles.data}
              definitions={
                agents.loading || agents.error ? undefined : agents.data?.map((a) => a.definition)
              }
              registryNotice={
                agents.error
                  ? `Agent registry unavailable: ${agents.error}`
                  : agents.loading
                    ? "Agent definitions are loading."
                    : profiles.error
                      ? `Credential profiles unavailable: ${profiles.error}`
                      : profiles.loading
                        ? "Credential profiles are loading."
                        : undefined
              }
              checksLoading={agents.loading || profiles.loading}
              onRefresh={() => {
                agents.reload();
                profiles.reload();
              }}
              agents={agents}
              profilesError={profiles.error}
            />
          )}
        </div>
      </div>
    </>
  );
}

function NewJobForm({
  onSubmit,
  benchmarks,
  source,
  sourceMethods,
  preset,
  subset,
  preferredAgent,
  profiles,
  profilesError,
  definitions,
  registryNotice,
  checksLoading,
  onRefresh,
  agents,
  derive,
}: {
  onSubmit: (spec: BenchJobSubmissionInput, folder: string) => void;
  derive: { parent: string; method: string; informedBy: string[] };
  benchmarks: Benchmark[];
  source?: BenchJob;
  sourceMethods: Method[];
  preset: string;
  subset?: string[];
  preferredAgent: string;
  profiles?: AuthProfile[];
  profilesError: string | null;
  definitions?: AgentDefinition[];
  registryNotice?: string;
  checksLoading: boolean;
  onRefresh: () => void;
  agents: Async<AgentInfo[]>;
}) {
  const calibration =
    !derive.method &&
    !derive.parent &&
    !derive.informedBy.length &&
    source?.spec.calibration?.mode === "policy"
      ? source.spec.calibration
      : undefined;
  const [stage, setStage] = useState(0);
  const steps = useRef<HTMLElement>(null);
  const previousStage = useRef(stage);
  useEffect(() => {
    if (previousStage.current === stage) return;
    previousStage.current = stage;
    steps.current?.scrollIntoView({ block: "start" });
    steps.current
      ?.querySelector<HTMLButtonElement>("[aria-current]")
      ?.focus({ preventScroll: true });
  }, [stage]);
  const changeStage = (nextStage: number) => {
    invalidateCheck();
    setStage(nextStage);
  };
  const [taskDraftKey] = useState(
    () => `orbit.evaluation-task-file.v1:${JSON.stringify([source?.id ?? "new", preset, subset])}`,
  );
  const linkedBenchmark = source?.spec.benchmark ?? (subset ? preset : "");
  const changeablePreset = Boolean(preset && !linkedBenchmark);
  const copyFile = Boolean(source?.taskFile && !subset);
  const [taskDraft] = useState(() => {
    const query =
      typeof window === "undefined"
        ? new URLSearchParams()
        : new URLSearchParams(window.location.search);
    const marker = query.get("tasksFile") === "required";
    const selected = marker || changeablePreset ? query.get("tasksBenchmark") : null;
    const benchmark = selected ?? source?.spec.benchmark ?? preset;
    const originalFile = copyFile && benchmark === linkedBenchmark;
    const fallback = {
      benchmark,
      selection: {
        required: originalFile || marker,
        ...(marker && !originalFile
          ? {
              error:
                "Restore the selected task file by importing it again, or explicitly switch to manual task selection.",
            }
          : {}),
      },
    };
    // Reuse links specify the tasks. A link without an environment may remember the last one.
    if (linkedBenchmark && !marker) return fallback;
    const saved = restoreTaskFileDraft(taskDraftKey, fallback);
    if (benchmark && saved.benchmark !== benchmark) return fallback;
    return (marker || subset) && saved.selection.required !== marker
      ? { benchmark: benchmark || saved.benchmark, selection: fallback.selection }
      : saved;
  });
  function taskDefaults(name: string) {
    const spec = source?.spec.benchmark === name ? source.spec : undefined;
    return {
      chosen: !linkedBenchmark || name === linkedBenchmark ? (subset ?? spec?.tasks ?? null) : null,
      samplePlan: spec?.samplePlan,
      batchSize: String(spec?.batchSize ?? ""),
    };
  }
  const defaults = taskDefaults(taskDraft.benchmark);
  const [benchmark, setBenchmark] = useState(taskDraft.benchmark);
  const [chosen, setChosen] = useState(defaults.chosen);
  const [taskSelection, setTaskSelection] = useState<TaskFileSelection>(taskDraft.selection);
  const [taskDraftSaved, setTaskDraftSaved] = useState(true);
  useEffect(() => {
    if (benchmark !== taskDraft.benchmark || taskSelection !== taskDraft.selection)
      setTaskDraftSaved(
        persistTaskFileDraft(taskDraftKey, { benchmark, selection: taskSelection }),
      );
    const url = new URL(window.location.href);
    if (taskSelection.required) url.searchParams.set("tasksFile", "required");
    else url.searchParams.delete("tasksFile");
    if (taskSelection.required || (changeablePreset && benchmark !== preset))
      url.searchParams.set("tasksBenchmark", benchmark);
    else url.searchParams.delete("tasksBenchmark");
    window.history.replaceState(window.history.state, "", url);
  }, [taskDraftKey, taskDraft, benchmark, taskSelection, changeablePreset, preset]);
  const [search, setSearch] = useState("");
  const [taskPage, setTaskPage] = useState(0);
  const [legacyDrafts, setLegacyDrafts] = useState(() =>
    source && !source.spec.samplePlan
      ? sourceMethods.map(methodDraft)
      : [methodDraft({ name: preferredAgent || "default", agent: preferredAgent })],
  );
  const [policyDrafts, setPolicyDrafts] = useState(() =>
    source?.spec.samplePlan
      ? sourceMethods.map(methodDraft)
      : [methodDraft({ name: "model", agent: "policy" })],
  );
  const [lineageTarget, setLineageTarget] = useState("");
  const [parent, setParent] = useState(derive.parent);
  const [note, setNote] = useState("");
  const [informedBy, setInformedBy] = useState(derive.informedBy.join(", "));
  const [name, setName] = useState(source ? `${jobLabel(source)} copy`.slice(0, 200) : "");
  const [seeds, setSeeds] = useState(String(source?.spec.seeds ?? 1));
  const [samplePlan, setSamplePlan] = useState<SamplePlan | undefined>(defaults.samplePlan);
  const [planFile, setPlanFile] = useState("");
  const [planError, setPlanError] = useState<string | null>(null);
  const planInput = useRef<HTMLInputElement>(null);
  const planChooser = useRef<HTMLButtonElement>(null);
  const [batchSize, setBatchSize] = useState(defaults.batchSize);
  const [batchSizeError, setBatchSizeError] = useState<string | null>(null);
  const [readingPlan, setReadingPlan] = useState(false);
  const planRead = useRef(0);
  useEffect(
    () => () => {
      planRead.current++;
    },
    [],
  );
  const [timeout, setTimeout] = useState(
    source?.spec.timeoutMin === undefined ? "" : String(source.spec.timeoutMin),
  );
  const [folder, setFolder] = useState(source?.folder ?? "");
  const [options, setOptions] = useState(() => JSON.stringify(source?.spec.options ?? {}, null, 2));
  const [importText, setImportText] = useState("");
  const [copyNotice, setCopyNotice] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [checking, setChecking] = useState(false);
  const [checked, setChecked] = useState<number | null>(null);
  const submissionPending = useRef(false);
  const checkRequest = useRef<AbortController | null>(null);
  useEffect(() => () => checkRequest.current?.abort(), []);
  const invalidateCheck = () => {
    setChecked(null);
    setError(null);
    if (!checkRequest.current) return;
    checkRequest.current.abort();
    checkRequest.current = null;
    setChecking(false);
    setSubmitting(false);
    submissionPending.current = false;
  };
  const [reviewedPolicies, setReviewedPolicies] = useState<Map<string, ReviewedPolicy> | null>(
    null,
  );
  const [policyBaselines, setPolicyBaselines] = useState(() => new Map<string, ReviewedPolicy>());
  const [environmentBaseline, setEnvironmentBaseline] = useState<BenchTaskList | null>(null);
  const info = useAsync(
    async (signal) => {
      if (!benchmark) return null;
      const value = await api.benchInfo(benchmark, signal);
      if (value.resourceError) throw new Error(value.resourceError);
      return { benchmark, value };
    },
    [],
    { resetKey: benchmark },
  );
  const compatibility = useAsync(
    async (signal) =>
      benchmark ? { benchmark, value: await api.benchCompatibility(benchmark, signal) } : null,
    [benchmark],
    { resetKey: benchmark },
  );
  const cells = compatibilityCells(
    benchmark,
    !compatibility.loading && !compatibility.error && compatibility.data?.benchmark === benchmark
      ? compatibility.data.value
      : undefined,
  );
  const current = info.data?.benchmark === benchmark ? info.data.value : undefined;
  // The linked environment may have been registered after the form opened.
  const environments = useMemo(() => {
    const registration = current?.registration;
    if (!registration || benchmarks.some((candidate) => candidate.name === registration.name))
      return benchmarks;
    return [...benchmarks, registration];
  }, [benchmarks, current?.registration]);
  const registered = environments.find((b) => b.name === benchmark);
  const reviewedRegistration = current?.registration ?? registered;
  const tasks = current?.tasks ?? [];
  const capabilities = current?.capabilities;
  const planned = Boolean(capabilities?.embodied);
  const batch = capabilities?.embodied?.batch;
  const calibrationBudget = calibration?.budgetMin;
  const timeoutMin = evaluationTimeoutMin(timeout, calibrationBudget);
  const timeoutHelp =
    calibrationBudget !== undefined
      ? "Leave blank to use the total calibration budget as the sample timeout. Higher values are capped at that budget."
      : batch && Number(batchSize) >= 2
        ? "A shared Solve Run’s timeout is the sum of its sample timeouts."
        : null;
  const configuringPolicies = planned && stage === 1;
  const stepsList = [
    "Environment & tasks",
    planned ? "Policies & models" : "Agents & models",
    "Options & review",
  ];
  const copying = !planned && stage === 1;
  const [historyRequested, setHistoryRequested] = useState(false);
  useEffect(() => {
    if (copying) setHistoryRequested(true);
  }, [copying]);
  const jobs = useAsync<BenchJobMethodsList>(
    async (signal, previous) => {
      const page = await api.benchJobMethods({ before: previous?.next ?? undefined }, signal);
      return methodHistory(previous, page);
    },
    [],
    { enabled: historyRequested, resetKey: historyRequested },
  );
  const policies = useAsync(
    (signal) => (configuringPolicies ? api.policies(signal) : Promise.resolve(null)),
    [],
    { resetKey: configuringPolicies },
  );
  const availablePolicies = calibration
    ? policies.data?.policies.filter((policy) => policy.kind === "model")
    : policies.data?.policies;
  const drafts = planned ? policyDrafts : legacyDrafts;
  const lineageMethods = drafts.filter((m) => m.agent !== "oracle" && m.agent !== "empty");
  const lineageMethod = lineageMethods.find((m) => m.id === lineageTarget) ?? lineageMethods[0];
  const setDrafts = planned ? setPolicyDrafts : setLegacyDrafts;
  const planTasks = useMemo(() => (samplePlan ? samplePlanTasks(samplePlan) : []), [samplePlan]);
  const supported = useMemo(
    () => new Set(current?.tasks.filter((task) => task.supported).map((task) => task.id)),
    [current],
  );
  const [initial, setInitial] = useState(() => ({
    chosen,
    legacyDrafts,
    policyDrafts,
    samplePlan,
    batchSize,
    name,
    seeds,
    timeout,
    folder,
    options,
    parent,
    informedBy,
  }));
  const tasksEdited = useMemo(() => {
    if (planned || taskSelection.required || chosen === initial.chosen) return false;
    const original = initial.chosen ? new Set(initial.chosen) : supported;
    const selected = chosen ?? [...supported];
    return original.size !== selected.length || selected.some((id) => !original.has(id));
  }, [chosen, initial.chosen, planned, supported, taskSelection.required]);
  const setupsEdited = useMemo(
    () =>
      !sameSetups(legacyDrafts, initial.legacyDrafts) ||
      !sameSetups(policyDrafts, initial.policyDrafts),
    [legacyDrafts, policyDrafts, initial],
  );
  const planEdited = useMemo(
    () =>
      samplePlan !== initial.samplePlan &&
      (samplePlan?.digest !== initial.samplePlan?.digest ||
        JSON.stringify(samplePlan) !== JSON.stringify(initial.samplePlan)),
    [samplePlan, initial.samplePlan],
  );
  const unsaved =
    tasksEdited ||
    (!taskSelection.required && linkedBenchmark && benchmark !== linkedBenchmark) ||
    (!taskDraftSaved &&
      (benchmark !== taskDraft.benchmark ||
        (taskSelection.input && taskSelection.input.sha256 !== source?.taskFile?.sha256))) ||
    planEdited ||
    batchSize !== initial.batchSize ||
    setupsEdited ||
    Boolean(importText || note) ||
    lineageMethod !== lineageMethods[0] ||
    parent !== initial.parent ||
    informedBy !== initial.informedBy ||
    name !== initial.name ||
    seeds !== initial.seeds ||
    timeout !== initial.timeout ||
    folder !== initial.folder ||
    options !== initial.options;
  const keepsForm = useCallback((current: URL, next: URL) => {
    if (current.pathname !== next.pathname) return false;
    // Starting a submission synchronously hands the draft to request recovery.
    if (next.searchParams.has("requestId"))
      return submissionPending.current && !checkRequest.current;
    if (next.searchParams.has("requestJob")) return false;
    return (
      JSON.stringify(formRoute(current.searchParams, current.hash.slice(1))) ===
      JSON.stringify(formRoute(next.searchParams, next.hash.slice(1)))
    );
  }, []);
  useUnsavedChanges(
    unsaved ? "Leave this page and discard unsaved evaluation changes?" : null,
    keepsForm,
  );
  const { selected, selectedTaskIds, unavailable, limitedTasks } = useMemo(() => {
    const ids = planned ? planTasks : taskSelection.required ? (taskSelection.tasks ?? []) : chosen;
    const selectedTaskIds = ids ? new Set(ids) : supported;
    return {
      selected: ids ?? [...supported],
      selectedTaskIds,
      unavailable:
        chosen && !planned && !samplePlan && !taskSelection.required
          ? chosen.filter((id) => !supported.has(id))
          : [],
      limitedTasks: tasks.filter((task) => task.methodLimit && selectedTaskIds.has(task.id)),
    };
  }, [planned, planTasks, taskSelection, chosen, supported, samplePlan, tasks]);
  const tasksBlocked = unavailable.length > 0 || Boolean(taskSelectionError(taskSelection));
  const taskQuery = stage === 0 ? search.trim() : "";
  const exactTask = !taskSelection.required && supported.has(taskQuery);
  const needle = taskQuery.toLowerCase();
  const visibleTasks = needle
    ? tasks.filter((t) => `${t.id} ${t.title ?? ""}`.toLowerCase().includes(needle))
    : tasks;
  const matchesToAdd = needle
    ? visibleTasks.filter((t) => t.supported && !selectedTaskIds.has(t.id))
    : [];
  const setupTypes = [
    ...new Set(
      drafts.map((draft) => (planned ? draft.policyRef : typeLabel(draft.agent)) || "Not selected"),
    ),
  ];
  const page = Math.min(taskPage, Math.max(0, Math.ceil(visibleTasks.length / TASK_PAGE) - 1));
  const changed =
    source && reviewedRegistration ? registrationChanged(source, reviewedRegistration) : false;
  const original = source?.spec.benchmark === benchmark ? source : undefined;
  const taskResources =
    planned && current
      ? taskResourceReview(current, selected, [
          ...(original?.benchmarkSnapshot
            ? [{ tasks: original.spec.tasks, resources: original.resources }]
            : []),
          ...(environmentBaseline
            ? [
                {
                  tasks: environmentBaseline.tasks.map(({ id }) => id),
                  resources: environmentBaseline.resourceOverrides,
                },
              ]
            : []),
        ])
      : [];
  const resourcesChanged = taskResources.some(({ values }) =>
    values.some(({ previous }) => previous !== undefined),
  );
  const conditions = capabilities?.conditions ?? {};
  const originalConditions = planned ? original?.capabilities?.conditions : undefined;
  const draftConditions = environmentBaseline?.capabilities?.conditions;
  const environmentRows = reviewValues(
    conditions,
    originalConditions ? { ...draftConditions, ...originalConditions } : draftConditions,
    "not recorded",
  );
  const sampleCount = samplePlan?.items.length ?? 0;
  const repetitions = Number.isInteger(Number(seeds)) && Number(seeds) > 0 ? Number(seeds) : 0;
  const count = (planned ? sampleCount : selected.length * repetitions) * drafts.length;
  const fields = {
    benchmark,
    tasks: selected,
    name,
    seeds,
    timeout,
    options,
    calibration,
    ...(taskSelection.input ? { tasksFile: taskSelection.input } : {}),
    ...(planned ? { samplePlan, batchSize, maxBatchSize: batch?.maxEpisodes } : {}),
  };
  const types: Method["agent"][] = planned
    ? ["policy"]
    : definitions
      ? methodTypes(definitions.map((definition) => definition.name))
      : METHOD_TYPES;
  const methodAllowed = capabilities
    ? types.filter((a) => capabilityAllows(capabilities.methods, a))
    : types;
  const copyReady = definitions !== undefined && !!jobs.data;
  const copySources =
    copying && copyReady
      ? (jobs.data?.jobs ?? []).flatMap((job) => {
          const methods: Method[] = [];
          const skipped: Method[] = [];
          for (const method of job.spec.methods) {
            (methodAllowed.includes(method.agent) ? methods : skipped).push(method);
          }
          return methods.length ? [{ job, methods, skipped }] : [];
        })
      : [];
  const updateMethod = (index: number, patch: Partial<MethodDraft>) =>
    setDrafts((all) => all.map((m, i) => (i === index ? { ...m, ...patch } : m)));

  const blocker = (draft: MethodDraft) => {
    if (draft.agent && capabilities && !capabilityAllows(capabilities.methods, draft.agent))
      return `${typeLabel(draft.agent)} is unavailable in this environment. Choose another type.`;
    return (
      (draft.agent && taskMethodBlocker(limitedTasks, [draft])) ||
      configurationBlocker(draft, profiles, definitions, cells?.[draft.agent])
    );
  };
  const blocked =
    drafts.some(blocker) ||
    (configuringPolicies &&
      drafts.some((d) => !availablePolicies?.some((policy) => policy.name === d.policyRef)));
  const refreshChecks = () => {
    invalidateCheck();
    if (current && !chosen && !taskSelection.required) setChosen(selected);
    info.reload();
    compatibility.reload();
    onRefresh();
  };
  const refreshing = compatibility.loading || info.loading || checksLoading;
  const retryingTasks = registered ? info.loading : refreshing;
  const status = (draft: MethodDraft) =>
    !draft.agent || (planned && !blocker(draft)) ? null : (
      <CompatibilityStatus
        draft={draft}
        cell={cells?.[draft.agent]}
        loading={compatibility.loading}
        error={compatibility.error}
        blocker={blocker(draft)}
        registryNotice={registryNotice}
      />
    );
  const selectBenchmark = (name: string) => {
    const next = taskDefaults(name);
    planRead.current++;
    setReadingPlan(false);
    setBenchmark(name);
    setTaskSelection({ required: copyFile && name === linkedBenchmark });
    setEnvironmentBaseline(null);
    setReviewedPolicies(null);
    setPolicyBaselines(new Map());
    setSearch("");
    setTaskPage(0);
    setError(null);
    setCopyNotice(
      taskSelection.required && !next.chosen && !next.samplePlan
        ? "The task file from the previous environment was not carried over."
        : "",
    );
    setPlanFile("");
    setPlanError(null);
    setChosen(next.chosen);
    setSamplePlan(next.samplePlan);
    setBatchSize(next.batchSize);
    setInitial((value) => ({ ...value, ...next }));
    setBatchSizeError(null);
  };

  const importPlan = async (file: File | undefined) => {
    const request = ++planRead.current;
    setReadingPlan(Boolean(file));
    setSamplePlan(undefined);
    setPlanFile(file?.name ?? "");
    setPlanError(null);
    setError(null);
    if (!file) return;
    try {
      const plan = parseSamplePlan(await file.text());
      if (request !== planRead.current) return;
      setSamplePlan(plan);
    } catch (cause) {
      if (request === planRead.current)
        setPlanError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (request === planRead.current) setReadingPlan(false);
    }
  };

  const reviewPolicies = (methods: Method[]) => {
    if (!availablePolicies || policies.loading || policies.error)
      throw new Error("Load the registered policies before continuing.");
    const digests = policies.data?.policyDigests;
    return new Map(
      methods.map((method) => {
        const policy = availablePolicies.find((policy) => policy.name === method.policyRef);
        if (!policy) throw new Error(`${method.name}: select an available policy.`);
        const digest = digests && Object.hasOwn(digests, policy.name) ? digests[policy.name] : null;
        if (!digest)
          throw new Error(`${method.name}: policy digest is unavailable. Refresh policies.`);
        return [method.name, { definition: policy, digest }];
      }),
    );
  };

  const refreshPolicies = () => {
    setError(null);
    if (configuringPolicies) policies.reload();
    else changeStage(1);
  };

  const next = () => {
    try {
      const taskError = taskSelectionError(taskSelection);
      if (taskError) throw new Error(taskError);
      if (!registered || !current || info.loading || info.error)
        throw new Error("Load a registered environment before continuing.");
      if (samplePlan && !planned)
        throw new Error("The selected environment does not support frozen sample plans.");
      if (stage === 0) {
        if (planned && !samplePlan) throw new Error("Choose a frozen sample plan.");
        evaluationTasks(fields, tasks);
        if (
          !planned &&
          drafts.length === 1 &&
          !drafts[0]?.agent &&
          methodAllowed.length &&
          methodAllowed.every((a) => a === "empty" || a === "oracle")
        ) {
          const agent = methodAllowed[0] ?? "empty";
          const automatic = [methodDraft({ agent, name: agent })];
          setInitial((value) => ({ ...value, legacyDrafts: automatic }));
          setDrafts(automatic);
        }
      } else {
        const methods = buildMethods(drafts, capabilities, profiles, definitions, cells);
        const updated = planned ? reviewPolicies(methods) : null;
        if (updated) {
          setEnvironmentBaseline((baseline) => baseline ?? current);
          setPolicyBaselines((baselines) => {
            const firstReviews = new Map(baselines);
            for (const policy of updated.values()) {
              const name = policy.definition.name;
              if (!firstReviews.has(name)) firstReviews.set(name, policy);
            }
            return firstReviews;
          });
        }
        setReviewedPolicies(updated);
      }
      changeStage(stage + 1);
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const cannotSubmit =
    submitting ||
    tasksBlocked ||
    blocked ||
    info.loading ||
    Boolean(info.error) ||
    !current ||
    !registered;
  const submit = async (checkOnly = false) => {
    if (submitting || submissionPending.current) return;
    try {
      const taskError = taskSelectionError(taskSelection);
      if (taskError) throw new Error(taskError);
      if (!registered || !current || info.loading || info.error)
        throw new Error("Reload the environment before starting.");
      if (samplePlan && !planned)
        throw new Error("The selected environment does not support frozen sample plans.");
      if (planned && !samplePlan) throw new Error("Choose a frozen sample plan.");
      if (planned && !reviewedPolicies)
        throw new Error("Review the selected policies before starting.");
      const expectedBenchmarkDigest =
        planned || current.benchmarkContentDigest ? current.benchmarkDigest : undefined;
      if (planned && !expectedBenchmarkDigest)
        throw new Error(
          "Environment digest is unavailable. Refresh the environment before starting.",
        );
      const methods = buildMethods(drafts, capabilities, profiles, definitions, cells);
      const spec = withLineage(
        evaluationSpec(fields, methods, tasks, source),
        {
          parent,
          note,
          informedBy,
          method: lineageMethod?.name.trim(),
        },
        source,
        sourceMethods.length === 1 ? sourceMethods[0]?.name : undefined,
      );
      setError(null);
      setChecked(null);
      setSubmitting(true);
      submissionPending.current = true;
      const expectedPolicyDigests = reviewedPolicies
        ? Object.fromEntries(
            Array.from(reviewedPolicies, ([name, policy]) => [name, policy.digest]),
          )
        : undefined;
      const input = {
        ...spec,
        expectedPolicyDigests,
        expectedBenchmarkDigest,
        ...(current.benchmarkContentDigest && {
          expectedBenchmarkContentDigest: current.benchmarkContentDigest,
        }),
      };
      if (checkOnly) {
        const controller = new AbortController();
        checkRequest.current = controller;
        setChecking(true);
        try {
          const result = await api.benchCheck(input, folder.trim(), controller.signal);
          if (!controller.signal.aborted) setChecked(result.tasks.length);
        } catch (error) {
          if (!controller.signal.aborted) setError((error as Error).message);
        } finally {
          if (!controller.signal.aborted) {
            checkRequest.current = null;
            setChecking(false);
            setSubmitting(false);
            submissionPending.current = false;
          }
        }
        return;
      }
      onSubmit(input, folder.trim());
    } catch (e) {
      if (e instanceof BatchSizeError) {
        setError(null);
        setBatchSizeError(e.message);
      } else {
        setError((e as Error).message);
      }
      setSubmitting(false);
      submissionPending.current = false;
    }
  };
  const importFromText = () => {
    try {
      setDrafts(importMethods(importText));
      setError(null);
      setImportText("");
      setCopyNotice("");
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const taskWarning = unavailable.length > 0 && (
    <div className="callout" role="alert">
      <span className="scroll" style={{ maxHeight: "6em", overflowWrap: "anywhere" }}>
        {amount(unavailable.length, "missing or unsupported task")} · {unavailable.join(", ")}
      </span>
      <button
        className="btn sm"
        type="button"
        onClick={() =>
          stage === 0 ? setChosen(selected.filter((id) => supported.has(id))) : changeStage(0)
        }
      >
        {stage === 0 ? "Remove unavailable tasks" : "Review task selection"}
      </button>
    </div>
  );
  const refresh = (
    <>
      <CompatibilityRefresh loading={refreshing} onRefresh={refreshChecks} />
      {taskWarning}
    </>
  );

  return (
    <>
      <PageHeader title={calibration ? "New policy calibration" : "New evaluation"} />
      <nav ref={steps} className="bench-launch-steps" aria-label="Evaluation setup steps">
        {stepsList.map((label, i) => (
          <button
            key={label}
            type="button"
            className={stage > i ? "complete" : undefined}
            aria-current={stage === i ? "step" : undefined}
            disabled={i > stage || (submitting && (!checking || i === stage))}
            onClick={() => changeStage(i)}
          >
            <span>{stage > i ? <IconCheck size={14} /> : i + 1}</span>
            {label}
          </button>
        ))}
      </nav>
      {source && (
        <div className="muted">
          Copying <Link href={jobPath(source.id)}>{jobLabel(source)}</Link>. This starts a new{" "}
          {calibration ? "policy calibration" : "evaluation"} using the selected registration.
        </div>
      )}
      {stage === 0 && preferredAgent && !source && legacyDrafts[0]?.agent === preferredAgent && (
        <p className="muted">
          {planned
            ? `This environment requires a policy. ${preferredAgent} will not be used.`
            : `Selected Agent · ${preferredAgent}`}
        </p>
      )}
      {source && changed !== false && (
        <div className="callout warn">
          {changed === null
            ? "The original environment configuration was not recorded. Review the current preset before starting."
            : "The registered environment differs from the saved configuration. This evaluation will use the current preset shown below."}
        </div>
      )}
      {resourcesChanged && (
        <div className="callout warn">
          Registered resource overrides changed for selected tasks. Review the differences before
          starting.
        </div>
      )}
      {stage > 0 && info.error && (
        <div className="callout" role="alert">
          Could not reload environment tasks: {info.error}. Use{" "}
          {planned ? "Refresh environment" : "Refresh configuration checks"} to reload tasks before
          continuing or starting. Your draft configurations are kept.
        </div>
      )}
      <div className="bench-launch-grid">
        <div className="col" style={{ gap: 16 }} onChange={invalidateCheck}>
          {stage === 0 && (
            <section className="card">
              <div className="card-b col" style={{ gap: 16 }}>
                <label className="bench-field">
                  Registered environment
                  <select
                    className="input"
                    aria-label="Registered environment"
                    value={benchmark}
                    onChange={(e) => selectBenchmark(e.target.value)}
                  >
                    <option value="">Select an environment</option>
                    {benchmark && !registered && (
                      <option value={benchmark} disabled>
                        {benchmark} (not registered)
                      </option>
                    )}
                    {environments.map((b) => (
                      <option key={b.name} value={b.name}>
                        {b.name} · {b.adapter.startsWith("/") ? "Custom adapter" : b.adapter}
                      </option>
                    ))}
                  </select>
                </label>
                {!registered && (
                  <p className="muted">
                    {benchmark
                      ? "This environment is no longer registered. "
                      : "Missing an environment? "}
                    <Link href="/benchmarks?mode=local">Check local setups</Link> or{" "}
                    <Link href="/benchmarks">browse benchmarks</Link>.
                  </p>
                )}
                {benchmark && info.loading && <Loading what="Listing tasks and supported Agents" />}
                {info.error && (
                  <div className="callout" role="alert">
                    {info.error}{" "}
                    <button
                      className="btn sm"
                      type="button"
                      disabled={retryingTasks}
                      aria-busy={retryingTasks}
                      onClick={registered ? info.reload : refreshChecks}
                    >
                      {retryingTasks ? "Retrying…" : "Retry"}
                    </button>
                  </div>
                )}
                {current && !info.loading && !info.error && (
                  <>
                    <PresetConditions capabilities={capabilities} />
                    {current.benchmarkContentDigest && (
                      <p className="muted" title={current.benchmarkContentDigest}>
                        Benchmark inputs pinned ·{" "}
                        <code>{current.benchmarkContentDigest.slice(7, 19)}</code>
                      </p>
                    )}
                    {current.benchmarkContentIssue && (
                      <p className="callout warn">
                        Benchmark inputs could not be pinned. {current.benchmarkContentIssue}
                      </p>
                    )}
                    {planned ? (
                      <>
                        {taskSelection.required && (
                          <div className="callout" style={{ display: "block" }}>
                            <p>
                              This environment uses frozen sample plans. Remove the task file before
                              choosing a sample plan.
                            </p>
                            <button
                              className="btn sm"
                              type="button"
                              onClick={() => setTaskSelection({ required: false })}
                            >
                              Remove task file to use a sample plan
                            </button>
                          </div>
                        )}
                        <div className="bench-field bench-plan-picker">
                          <span>Frozen sample plan</span>
                          <input
                            ref={planInput}
                            key={benchmark}
                            hidden
                            aria-label="Frozen sample plan"
                            type="file"
                            accept=".json,application/json"
                            onChange={(e) => {
                              const file = e.currentTarget.files?.[0];
                              e.currentTarget.value = "";
                              void importPlan(file);
                            }}
                          />
                          <button
                            ref={planChooser}
                            className="btn"
                            type="button"
                            onClick={() => planInput.current?.click()}
                          >
                            Choose sample plan
                          </button>
                        </div>
                        {samplePlan || planFile ? (
                          <section
                            className="bench-plan-review"
                            aria-label="Selected sample plan"
                            aria-busy={readingPlan}
                          >
                            <strong>{planFile || "Copied sample plan"}</strong>
                            {readingPlan ? (
                              <Loading what="Reading sample plan" />
                            ) : samplePlan ? (
                              <>
                                <p role="status">
                                  {amount(sampleCount, "sample")} across{" "}
                                  {amount(planTasks.length, "task")}
                                </p>
                                <details>
                                  <summary>Plan digest</summary>
                                  <code>{samplePlan.digest}</code>
                                </details>
                                <p className="muted">
                                  Samples keep their file order. The full plan and digest are
                                  checked before the evaluation starts.
                                </p>
                              </>
                            ) : null}
                            {planError && <p role="alert">{planError}</p>}
                            <button
                              className="btn sm"
                              type="button"
                              onClick={() => {
                                void importPlan(undefined);
                                planChooser.current?.focus();
                              }}
                            >
                              Remove sample plan
                            </button>
                          </section>
                        ) : (
                          <p className="muted">
                            Upload the JSON plan generated for this benchmark before choosing
                            models.
                          </p>
                        )}
                      </>
                    ) : (
                      <>
                        <TaskFilePicker
                          key={benchmark}
                          benchmark={benchmark}
                          source={
                            source?.spec.benchmark === benchmark && !subset ? source : undefined
                          }
                          selection={taskSelection}
                          onChange={(selection) => {
                            setError(null);
                            setTaskSelection(selection);
                          }}
                          disabled={submitting}
                        />
                        {!taskDraftSaved && taskSelection.required && (
                          <p className="callout" role="status">
                            This task file is too large for browser draft storage or storage is
                            unavailable. It is ready for this session; after refresh you must import
                            it again. The page will require a file rather than silently selecting
                            other tasks.
                          </p>
                        )}
                        {subset && original?.taskFile && (
                          <p className="muted">
                            This copy uses an explicit task subset; the source's frozen partition is
                            not applied.
                          </p>
                        )}
                        <div className="row bench-wrap bench-task-tools">
                          <div className="bench-field grow">
                            <label htmlFor="evaluation-task-search">Find tasks</label>
                            <input
                              id="evaluation-task-search"
                              className="input"
                              type="search"
                              value={search}
                              onChange={(e) => {
                                setSearch(e.target.value);
                                setTaskPage(0);
                              }}
                              placeholder="Task ID or title"
                            />
                            <button
                              type="button"
                              className="chip link"
                              style={{ visibility: exactTask ? "visible" : "hidden" }}
                              title={`Select only the task with ID ${taskQuery}`}
                              disabled={
                                !exactTask ||
                                (selected.length === 1 && selectedTaskIds.has(taskQuery))
                              }
                              onClick={() => setChosen([taskQuery])}
                            >
                              Only this ID
                            </button>
                          </div>
                          <button
                            type="button"
                            className="btn"
                            title="Add unselected supported matches across all pages"
                            disabled={taskSelection.required || !matchesToAdd.length}
                            onClick={() =>
                              setChosen([
                                ...new Set([...selected, ...matchesToAdd.map((t) => t.id)]),
                              ])
                            }
                          >
                            Add matches
                          </button>
                          <button
                            className="btn"
                            type="button"
                            title="Select all supported tasks, including those outside the search"
                            disabled={
                              taskSelection.required ||
                              (selectedTaskIds.size === supported.size && !unavailable.length)
                            }
                            onClick={() => setChosen([...supported])}
                          >
                            Select all supported
                          </button>
                          <button
                            className="btn ghost"
                            type="button"
                            title="Clear the entire selection across all pages"
                            disabled={taskSelection.required || !selected.length}
                            onClick={() => setChosen([])}
                          >
                            Clear all
                          </button>
                        </div>
                        <p className="bench-task-counts" role="status">
                          <strong>{selected.length} selected</strong>
                          <span>
                            {supported.size} supported / {tasks.length} listed
                          </span>
                          {needle && (
                            <span className="bench-task-match-count">
                              {visibleTasks.length} matching
                              {!taskSelection.required && ` · ${matchesToAdd.length} to add`}
                            </span>
                          )}
                        </p>
                        {taskWarning}
                        <div className="bench-task-picker" key={`${needle}:${page}`}>
                          {visibleTasks.slice(page * TASK_PAGE, (page + 1) * TASK_PAGE).map((t) => (
                            <label
                              className={`bench-task-choice${t.supported ? "" : " muted"}`}
                              key={t.id}
                            >
                              <input
                                type="checkbox"
                                className="check"
                                disabled={!t.supported || taskSelection.required}
                                checked={selectedTaskIds.has(t.id)}
                                onChange={() =>
                                  setChosen(
                                    selectedTaskIds.has(t.id)
                                      ? selected.filter((id) => id !== t.id)
                                      : [...selected, t.id],
                                  )
                                }
                              />
                              <span>
                                <span className="mono">{t.id}</span>
                                {t.title && <span className="muted"> · {t.title}</span>}
                                {t.supported && t.methodLimit && (
                                  <span className="bench-task-reason">
                                    {t.methodLimit.methods.join(", ")} only · {t.methodLimit.reason}
                                  </span>
                                )}
                                {!t.supported && (
                                  <span className="bench-task-reason">
                                    Unsupported: {t.reason ?? "Not supported by this adapter"}
                                  </span>
                                )}
                              </span>
                            </label>
                          ))}
                          {!visibleTasks.length && <p className="muted">No matching tasks.</p>}
                        </div>
                        {visibleTasks.length > TASK_PAGE && (
                          <div className="row bench-wrap">
                            <span className="muted">
                              {page * TASK_PAGE + 1}–
                              {Math.min((page + 1) * TASK_PAGE, visibleTasks.length)} of{" "}
                              {visibleTasks.length}
                            </span>
                            <span className="spacer" />
                            <button
                              type="button"
                              className="btn sm"
                              disabled={!page}
                              onClick={() => setTaskPage(page - 1)}
                            >
                              Previous
                            </button>
                            <button
                              type="button"
                              className="btn sm"
                              disabled={(page + 1) * TASK_PAGE >= visibleTasks.length}
                              onClick={() => setTaskPage(page + 1)}
                            >
                              Next
                            </button>
                          </div>
                        )}
                        {!selected.length && !taskSelection.required && (
                          <p role="status" className="muted">
                            Choose at least one supported task to continue.
                          </p>
                        )}
                      </>
                    )}
                  </>
                )}
              </div>
            </section>
          )}
          {stage === 1 && (
            <>
              {planned ? (
                <>
                  {policies.loading && <Loading what="Loading registered policies" />}
                  {policies.error && (
                    <div className="callout" role="alert">
                      {policies.error}{" "}
                      <button
                        className="btn sm"
                        type="button"
                        disabled={policies.loading}
                        aria-busy={policies.loading}
                        onClick={policies.reload}
                      >
                        {policies.loading ? "Retrying…" : "Retry"}
                      </button>
                    </div>
                  )}
                  {!policies.loading && !policies.error && availablePolicies?.length === 0 && (
                    <div className="callout">
                      Register a model first with <code>orbit policy add policy.json</code>.
                    </div>
                  )}
                </>
              ) : (
                refresh
              )}
              {!methodAllowed.length && (
                <div role="alert" className="callout">
                  No registered type matches this environment.{" "}
                  <Link href="/agents?tab=compatibility">Check compatibility</Link>
                </div>
              )}
              {drafts.map((draft, i) => (
                <MethodEditor
                  key={draft.id}
                  draft={draft}
                  index={i}
                  allowed={methodAllowed}
                  unavailableType={
                    capabilities && !capabilityAllows(capabilities.methods, draft.agent)
                      ? "unsupported"
                      : definitions
                        ? "not registered"
                        : "not verified"
                  }
                  profiles={profiles}
                  definition={definitions?.find((definition) => definition.name === draft.agent)}
                  status={status(draft)}
                  policies={planned ? availablePolicies : undefined}
                  originalPolicy={
                    source?.spec.methods.find((method) => method.policyRef === draft.policyRef)
                      ?.policySnapshot
                  }
                  onChange={(patch) => updateMethod(i, patch)}
                  onRemove={
                    calibration || drafts.length === 1
                      ? undefined
                      : () => setDrafts((all) => all.filter((_, j) => j !== i))
                  }
                />
              ))}
              {!calibration && (
                <div>
                  <button
                    className="btn"
                    type="button"
                    disabled={!methodAllowed.length}
                    onClick={() => {
                      let number = drafts.length + 1;
                      while (drafts.some((draft) => draft.name.trim() === `setup-${number}`))
                        number++;
                      setDrafts([
                        ...drafts,
                        methodDraft({ name: `setup-${number}`, agent: planned ? "policy" : "" }),
                      ]);
                    }}
                  >
                    {planned ? "Add another policy" : "Add another setup"}
                  </button>
                </div>
              )}
              {!planned && (
                <section className="card">
                  <div className="card-h">Reuse or import a setup</div>
                  <div className="card-b col" style={{ gap: 12 }}>
                    <label className="bench-field">
                      Copy configurations from an evaluation
                      <select
                        className="input"
                        value=""
                        disabled={!copyReady}
                        onChange={(e) => {
                          const selection = copySources.find(
                            ({ job }) => job.id === e.target.value,
                          );
                          if (!selection) return;
                          const skipped = selection.skipped
                            .map((method) => `${method.name} (${typeLabel(method.agent)})`)
                            .join(", ");
                          setDrafts(selection.methods.map(methodDraft));
                          setError(null);
                          setCopyNotice(
                            skipped
                              ? `Skipped ${skipped}. These configuration types are unavailable in this environment.`
                              : "",
                          );
                        }}
                      >
                        <option value="">
                          {jobs.loading && !jobs.data
                            ? "Loading previous evaluations…"
                            : copySources.length
                              ? "Choose an evaluation…"
                              : jobs.data?.next
                                ? "No compatible setups loaded yet"
                                : "No compatible setups found"}
                        </option>
                        {copySources.map(({ job, methods, skipped }) => (
                          <option key={job.id} value={job.id}>
                            {job.spec.name && job.spec.name !== job.id && `${job.spec.name} · `}
                            {job.id} · {job.spec.benchmark}
                            {skipped.length
                              ? ` · ${methods.length}/${job.spec.methods.length} configurations can be copied`
                              : ""}
                          </option>
                        ))}
                      </select>
                    </label>
                    {jobs.data && (
                      <div className="row">
                        <button
                          type="button"
                          className="btn sm ghost"
                          disabled={jobs.loading}
                          onClick={jobs.reload}
                        >
                          {jobs.loading ? "Refreshing evaluations…" : "Refresh evaluations"}
                        </button>
                        {jobs.data.next && !jobs.error && (
                          <button
                            type="button"
                            className="btn sm"
                            disabled={jobs.loading}
                            onClick={jobs.reload}
                          >
                            {jobs.loading ? "Loading older evaluations…" : "Load older evaluations"}
                          </button>
                        )}
                      </div>
                    )}
                    {jobs.error && (
                      <div className="callout" role="alert">
                        Could not load previous evaluations. {jobs.error}
                        <button
                          type="button"
                          className="btn sm"
                          disabled={jobs.loading}
                          aria-busy={jobs.loading}
                          onClick={jobs.reload}
                        >
                          {jobs.loading ? "Retrying…" : "Retry"}
                        </button>
                      </div>
                    )}
                    {agents.loading ? (
                      <p className="muted" role="status">
                        Loading registered Agents…
                      </p>
                    ) : (
                      agents.error && (
                        <div className="callout" role="alert">
                          Could not load the Agent list. {agents.error}{" "}
                          <button
                            className="btn sm"
                            type="button"
                            disabled={agents.loading}
                            aria-busy={agents.loading}
                            onClick={agents.reload}
                          >
                            {agents.loading ? "Retrying…" : "Retry"}
                          </button>
                        </div>
                      )
                    )}
                    {copyNotice && (
                      <div className="callout" role="status">
                        {copyNotice}
                      </div>
                    )}
                    <details>
                      <summary>Import configurations</summary>
                      <div className="col" style={{ gap: 8, marginTop: 8 }}>
                        <label className="bench-field">
                          Configurations JSON
                          <textarea
                            className="input mono"
                            rows={5}
                            value={importText}
                            onChange={(e) => setImportText(e.target.value)}
                            placeholder={
                              '[{"name":"vision","agent":"external","entrypoint":"my_policy:make_agent"}]'
                            }
                          />
                        </label>
                        <p className="muted">
                          Import non-secret settings only. API keys belong in the daemon
                          environment, referenced by variable name.
                        </p>
                        <button
                          className="btn sm"
                          type="button"
                          disabled={!importText.trim()}
                          onClick={importFromText}
                        >
                          Import configurations
                        </button>
                      </div>
                    </details>
                    {profilesError && drafts.some((d) => isCliAgent(d.agent)) && (
                      <div className="callout" role="alert">
                        Could not load auth profiles: {profilesError}
                      </div>
                    )}
                  </div>
                </section>
              )}
            </>
          )}
          {stage === 2 && (
            <section className="card">
              <div className="card-b col" style={{ gap: 16 }}>
                {calibration && (
                  <dl className="kv">
                    <dt>Total calibration budget</dt>
                    <dd>{calibration.budgetMin} min from submission, including queue time</dd>
                    <dt>Automatic rescore</dt>
                    <dd>{calibration.rescore ? "Enabled" : "Disabled"}</dd>
                    <dt>Solve batch size</dt>
                    <dd>{sampleCount}</dd>
                  </dl>
                )}
                <label className="bench-field">
                  Evaluation name
                  <input
                    className="input"
                    value={name}
                    maxLength={200}
                    placeholder="Optional name"
                    onChange={(e) => setName(e.target.value)}
                  />
                </label>
                <div className="bench-field-grid">
                  {planned ? (
                    !calibration &&
                    (batch || batchSize) && (
                      <div className="bench-field">
                        <label htmlFor="solve-batch-size">Solve batch size</label>
                        <input
                          id="solve-batch-size"
                          className="input"
                          type="number"
                          min="2"
                          max={batch?.maxEpisodes ?? 256}
                          step="1"
                          value={batchSize}
                          placeholder="One sample per solve"
                          aria-invalid={batchSizeError ? true : undefined}
                          aria-describedby={batchSizeError ? "solve-batch-size-error" : undefined}
                          onChange={(e) => {
                            setBatchSize(e.target.value);
                            setBatchSizeError(null);
                          }}
                        />
                        {batchSizeError && (
                          <div className="callout" id="solve-batch-size-error" role="alert">
                            {batchSizeError}
                          </div>
                        )}
                      </div>
                    )
                  ) : (
                    <label className="bench-field">
                      Repetitions per task and configuration
                      <input
                        className="input"
                        type="number"
                        min="1"
                        max="100"
                        step="1"
                        value={seeds}
                        onChange={(e) => setSeeds(e.target.value)}
                      />
                    </label>
                  )}
                  <div className="bench-field">
                    <label htmlFor="evaluation-timeout">
                      {planned ? "Sample timeout (minutes)" : "Solve timeout (minutes)"}
                    </label>
                    <input
                      id="evaluation-timeout"
                      className="input"
                      type="number"
                      min="0"
                      max={calibrationBudget}
                      step="any"
                      value={timeout}
                      placeholder={
                        calibrationBudget === undefined
                          ? "Environment preset"
                          : "Calibration budget"
                      }
                      aria-describedby={timeoutHelp ? "evaluation-timeout-help" : undefined}
                      onChange={(e) => setTimeout(e.target.value)}
                    />
                    {timeoutHelp && (
                      <span id="evaluation-timeout-help" className="muted">
                        {timeoutHelp}
                      </span>
                    )}
                  </div>
                </div>
                <label className="bench-field">
                  Folder
                  <input
                    className="input"
                    value={folder}
                    onChange={(e) => setFolder(e.target.value)}
                    placeholder="Optional, e.g. gui/experiments"
                  />
                </label>
                <PresetConditions capabilities={capabilities} values={environmentRows} />
                {!planned && refresh}
                <TaskFileSummary selection={taskSelection} />
                <div className="bench-review-methods">
                  {drafts.map((d) => {
                    const policy = reviewedPolicies?.get(d.name.trim());
                    const model = draftModel(d, profiles);
                    const cli = isCliAgent(d.agent);
                    const params = runParameters(d);
                    const baseline = policyBaselines.get(d.policyRef);
                    const originalPolicy = original?.spec.methods.find(
                      (method) => method.policyRef === d.policyRef,
                    )?.policySnapshot;
                    const priorPolicy = originalPolicy ?? baseline?.definition;
                    const policyChanged =
                      policy &&
                      (originalPolicy
                        ? policyRegistrationChanged(policy.definition, originalPolicy)
                        : baseline && policy.digest !== baseline.digest);
                    const resources =
                      policy &&
                      reviewValues(
                        policyResourceValues(policy.definition.service),
                        priorPolicy ? policyResourceValues(priorPolicy.service) : undefined,
                        "No restriction",
                      );
                    return (
                      <div key={d.id}>
                        <b>{d.name}</b>
                        <span className="muted">
                          {" "}
                          · {typeLabel(d.agent)}
                          {d.policyRef ? ` · ${d.policyRef}` : ""}
                          {policy ? ` · ${policy.definition.version}` : ""}
                          {model ? ` · ${model}` : ""}
                        </span>
                        {cli && (
                          <p className="muted">
                            Profile · {d.auth} ·{" "}
                            {profiles?.find((p) => p.name === d.auth && p.harness === d.agent)
                              ?.kind ?? "Kind unverified"}
                          </p>
                        )}
                        {(cli || (d.agent === "external" && !d.candidate)) && (
                          <p className="muted">
                            Run parameters · {params.join(" · ") || "Defaults"}
                          </p>
                        )}
                        {cli && d.bundle.trim() && <code>{d.bundle.trim()}</code>}
                        {d.agent === "external" && !d.candidate && d.passEnv.trim() && (
                          <p className="muted">Pass-through names · {d.passEnv.trim()}</p>
                        )}
                        {policy && (
                          <div className="muted">
                            Registration digest{" "}
                            <code title={policy.digest}>{policy.digest.slice(0, 19)}</code>
                          </div>
                        )}
                        {policyChanged && (
                          <div className="muted">
                            Policy registration changed. This evaluation will use the current
                            registration.
                          </div>
                        )}
                        {resources && (
                          <div className="muted">
                            Model service resources ·{" "}
                            {resources
                              .map(({ label, ...value }) => `${label} ${reviewValueText(value)}`)
                              .join(" · ")}
                          </div>
                        )}
                        {d.agent === "external" && d.entrypoint && (
                          <div className="mono muted">{d.entrypoint}</div>
                        )}
                        {d.candidate && (
                          <div className="mono muted">
                            candidate {d.candidate.digest.slice(7, 15)} ·{" "}
                            {d.candidate.command.join(" ")}
                          </div>
                        )}
                        {status(d)}
                      </div>
                    );
                  })}
                </div>
                {lineageMethods.length > 0 && (
                  <details
                    open={
                      Boolean(
                        derive.parent ||
                          derive.informedBy.length ||
                          (original?.spec.lineage && Object.keys(original.spec.lineage).length),
                      ) || undefined
                    }
                  >
                    <summary>
                      Source version & notes
                      {parent || informedBy || note ? " · Edited" : " (optional)"}
                    </summary>
                    <div className="bench-lineage">
                      <p className="faint">
                        Link one setup to a prior revision and the trials that informed it. Leave
                        the source blank to repeat a setup without declaring a relationship.
                      </p>
                      <label className="bench-field">
                        Setup
                        <select
                          className="input"
                          value={lineageMethod?.id ?? ""}
                          onChange={(e) => setLineageTarget(e.target.value)}
                        >
                          {lineageMethods.map((m) => (
                            <option key={m.id} value={m.id}>
                              {m.name || "Unnamed configuration"}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label className="bench-field">
                        Based on version
                        <input
                          className="input mono"
                          value={parent}
                          placeholder="12 hex digits from the prior setup"
                          onChange={(e) => setParent(e.target.value.trim())}
                        />
                      </label>
                      <label className="bench-field">
                        What changed
                        <textarea
                          className="input"
                          rows={2}
                          value={note}
                          placeholder="e.g. change reasoning effort from high to xhigh"
                          onChange={(e) => setNote(e.target.value)}
                        />
                      </label>
                      <label className="bench-field">
                        Supporting trials
                        <input
                          className="input mono"
                          value={informedBy}
                          placeholder="job.00003, …"
                          onChange={(e) => setInformedBy(e.target.value)}
                        />
                      </label>
                    </div>
                  </details>
                )}
                <details>
                  <summary>
                    Advanced evaluation options
                    {options.trim() && options.trim() !== "{}" ? " · Custom adapter options" : ""}
                    {source?.spec.checkpoint ? " · Checkpoint policy" : ""}
                  </summary>
                  <div className="col" style={{ gap: 8, marginTop: 8 }}>
                    <label className="bench-field">
                      Adapter options (JSON)
                      <textarea
                        className="input mono"
                        rows={3}
                        value={options}
                        onChange={(e) => setOptions(e.target.value)}
                      />
                    </label>
                    <p className="muted">
                      String values only. Keep this empty unless your adapter supports
                      per-evaluation options. Environment presets are configured separately.
                    </p>
                    {source?.spec.checkpoint && (
                      <div>
                        <p className="muted">
                          Checkpoint policy copied from the original evaluation:
                        </p>
                        <pre className="mono">
                          {JSON.stringify(source.spec.checkpoint, null, 2)}
                        </pre>
                      </div>
                    )}
                  </div>
                </details>
              </div>
            </section>
          )}
          <div className="row bench-wrap bench-launch-actions">
            {checked !== null && !error && (
              <div className="callout" role="status">
                Last check passed for {amount(checked, "task")}. No job was created. Starting the
                evaluation will check the current settings again.
              </div>
            )}
            {error && (
              <div className="callout" role="alert">
                {error}
              </div>
            )}
            <Link className="btn ghost" href="/bench">
              Cancel
            </Link>
            <div className="spacer" />
            {planned && (stage === 2 || (stage === 1 && info.error)) && (
              <button
                type="button"
                className="btn"
                disabled={submitting || info.loading}
                aria-busy={info.loading}
                onClick={() => {
                  invalidateCheck();
                  info.reload();
                }}
              >
                Refresh environment
              </button>
            )}
            {planned && (stage === 1 || (stage === 2 && error)) && (
              <button
                type="button"
                className="btn"
                disabled={submitting || (configuringPolicies && policies.loading)}
                onClick={refreshPolicies}
              >
                Refresh policies
              </button>
            )}
            {stage > 0 && (
              <button
                type="button"
                className="btn"
                disabled={submitting && !checking}
                onClick={() => {
                  changeStage(stage - 1);
                }}
              >
                Back
              </button>
            )}
            {stage === 2 && (
              <button
                type="button"
                className="btn"
                disabled={cannotSubmit}
                onClick={() => void submit(true)}
              >
                {checking ? "Checking…" : "Check configuration"}
              </button>
            )}
            {stage < 2 ? (
              <button
                type="button"
                className="btn primary"
                disabled={
                  !current ||
                  info.loading ||
                  Boolean(info.error) ||
                  !registered ||
                  readingPlan ||
                  (stage === 0 && (planned ? !samplePlan : !selected.length)) ||
                  tasksBlocked ||
                  (configuringPolicies && policies.loading) ||
                  (stage === 1 && (blocked || !drafts.length || !methodAllowed.length))
                }
                onClick={next}
              >
                Continue
              </button>
            ) : (
              <button
                type="button"
                className="btn primary"
                disabled={cannotSubmit}
                onClick={() => void submit()}
              >
                {submitting && !checking
                  ? "Starting…"
                  : calibration
                    ? "Start calibration"
                    : "Start evaluation"}
              </button>
            )}
          </div>
        </div>
        <aside className="card bench-launch-summary" aria-label="Evaluation summary">
          <div className="card-h">Evaluation summary</div>
          <div className="card-b col" style={{ gap: 14 }}>
            <div className="bench-trial-count" aria-live="polite">
              <strong>{current ? count : "—"}</strong> {count === 1 ? "trial" : "trials"}
              <p className="muted">
                {!current
                  ? "Select a registered environment to estimate the workload."
                  : planned
                    ? `${amount(sampleCount, "sample")} × ${amount(drafts.length, "policy", "policies")}`
                    : `${amount(selected.length, "task")} × ${amount(drafts.length, "setup")} × ${repetitions ? amount(repetitions, "repetition") : "— repetitions"}`}
              </p>
            </div>
            <dl className="kv">
              <dt>Environment</dt>
              <dd>{benchmark || "Not selected"}</dd>
              {planned && (
                <>
                  <dt>Tasks</dt>
                  <dd>{selected.length}</dd>
                </>
              )}
              <dt>{planned ? "Policies" : "Methods"}</dt>
              <dd>
                {setupTypes.slice(0, 3).join(", ") || "Not selected"}
                {setupTypes.length > 3 && ` +${setupTypes.length - 3} more`}
              </dd>
              <dt>Timeout</dt>
              <dd>
                {timeoutMin === null
                  ? "Invalid timeout"
                  : timeoutMin === undefined
                    ? "Environment preset"
                    : `${timeoutMin} min / ${planned ? "sample" : "solve"}`}
              </dd>
            </dl>
            {planned &&
            stage === 2 &&
            current &&
            (current.resourceOverrides || resourcesChanged) ? (
              <ReviewedResources
                key={current.benchmarkDigest}
                rows={taskResources}
                changed={resourcesChanged}
              />
            ) : (
              reviewedRegistration?.resources && (
                <p className="muted">Resource limits come from the registered per-task settings.</p>
              )
            )}
            {capabilities?.rescore === "evidence" && (
              <p className="muted">
                Later verification uses saved evidence without rerunning the environment.
              </p>
            )}
          </div>
        </aside>
      </div>
    </>
  );
}

function ReviewedResources({
  rows,
  changed,
}: {
  rows: ReturnType<typeof taskResourceReview>;
  changed: boolean;
}) {
  return rows.length ? (
    <details open={changed ? true : undefined}>
      <summary>Registered resource overrides</summary>
      <dl className="bench-resource-overrides">
        {rows.map(({ task, values }) => (
          <div key={task}>
            <dt>{task}</dt>
            <dd>
              {values
                .map(({ label, ...value }) => `${label} ${reviewValueText(value)}`)
                .join(" · ")}
            </dd>
          </div>
        ))}
      </dl>
    </details>
  ) : (
    <p className="muted">Selected tasks use the environment's resource defaults.</p>
  );
}

function reviewValueText({ value, previous }: Pick<ReviewValue, "value" | "previous">): string {
  return previous === undefined ? value : `${previous} → ${value}`;
}

function PresetConditions({
  capabilities,
  values,
}: {
  capabilities?: BenchCapabilities;
  values?: ReviewValue[];
}) {
  if (!capabilities)
    return (
      <p className="muted">
        This adapter does not declare its capabilities. Unsupported configurations will be rejected
        by the adapter.
      </p>
    );
  const rows = values ?? reviewValues(capabilities.conditions, undefined, "not recorded");
  if (!rows.length) return null;
  return (
    <details
      className="bench-preset"
      open={rows.some((row) => row.previous !== undefined) || undefined}
    >
      <summary>Environment preset · {rows.length} settings</summary>
      <dl className="kv">
        {rows.map((row) => (
          <div key={row.label} style={{ display: "contents" }}>
            <dt>{row.label}</dt>
            <dd>{reviewValueText(row)}</dd>
          </div>
        ))}
      </dl>
    </details>
  );
}

function MethodEditor({
  draft: d,
  index,
  allowed,
  unavailableType,
  profiles,
  definition,
  status,
  policies,
  originalPolicy,
  onChange,
  onRemove,
}: {
  draft: MethodDraft;
  index: number;
  allowed: Method["agent"][];
  unavailableType: string;
  profiles?: AuthProfile[];
  definition?: AgentDefinition;
  status: React.ReactNode;
  policies?: PolicyDefinition[];
  originalPolicy?: PolicyDefinition;
  onChange: (patch: Partial<MethodDraft>) => void;
  onRemove?: () => void;
}) {
  const cli = isCliAgent(d.agent);
  const params = runParameters(d);
  const availableProfiles = cli
    ? profiles?.filter((p) => profileAllowed(p, d.agent, definition))
    : undefined;
  const selectedProfile = availableProfiles?.find((p) => p.name === d.auth);
  const policy = policies?.find((p) => p.name === d.policyRef);
  const policyChanged =
    policy && originalPolicy && policyRegistrationChanged(policy, originalPolicy);
  return (
    <section className="card">
      <div className="card-h">
        {d.agent === "policy" ? "Policy" : "Setup"} {index + 1}
        <span className="spacer" />
        {onRemove && (
          <button className="btn sm ghost" type="button" onClick={onRemove}>
            Remove
          </button>
        )}
      </div>
      <div className="card-b col" style={{ gap: 12 }}>
        <div className="bench-field-grid">
          {d.agent === "policy" ? (
            <label className="bench-field">
              Registered policy
              <select
                className="input"
                value={d.policyRef}
                onChange={(e) => onChange({ policyRef: e.target.value })}
              >
                <option value="">Select a registered policy</option>
                {d.policyRef && !policy && (
                  <option value={d.policyRef} disabled>
                    {d.policyRef} (unavailable)
                  </option>
                )}
                {policies?.map((p) => (
                  <option key={p.name} value={p.name}>
                    {p.name} · {p.version}
                  </option>
                ))}
              </select>
              {policyChanged && (
                <span className="muted">
                  This policy has changed since the original evaluation. Review the current
                  registration before starting.
                </span>
              )}
            </label>
          ) : (
            <label className="bench-field">
              Agent or baseline
              <select
                className="input"
                aria-label="Agent or baseline"
                value={d.agent}
                disabled={Boolean(d.candidate)}
                onChange={(e) => {
                  const agent = e.target.value;
                  onChange({
                    agent,
                    agentVersion: "",
                    auth: "",
                    ...(index === 0 && (d.name === d.agent || d.name === "default")
                      ? { name: agent }
                      : {}),
                  });
                }}
              >
                <option value="" disabled>
                  Choose an Agent, policy or baseline
                </option>
                {d.agent && !allowed.includes(d.agent) && (
                  <option value={d.agent} disabled>
                    {typeLabel(d.agent)} ({unavailableType})
                  </option>
                )}
                {allowed.map((agent) => (
                  <option key={agent} value={agent}>
                    {typeLabel(agent)}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label className="bench-field">
            Name
            <input
              className="input"
              value={d.name}
              maxLength={64}
              onChange={(e) => onChange({ name: e.target.value })}
            />
          </label>
        </div>
        <div className="bench-field-grid">
          {!d.candidate && (cli || d.agent === "external") && (
            <label className="bench-field">
              Model
              <input
                className="input"
                value={d.model}
                onChange={(e) => onChange({ model: e.target.value })}
                placeholder={
                  selectedProfile?.model
                    ? `${selectedProfile.model} (profile default)`
                    : d.agent === "external"
                      ? "Policy default"
                      : "Agent default"
                }
              />
            </label>
          )}
          {cli && (
            <label className="bench-field">
              Auth profile
              <select
                className="input"
                aria-label="Auth profile"
                value={d.auth}
                onChange={(e) => onChange({ auth: e.target.value })}
              >
                <option value="">
                  {availableProfiles?.length === 0 ? "No compatible profiles" : "Select a profile"}
                </option>
                {d.auth && !selectedProfile && (
                  <option value={d.auth} disabled>
                    {d.auth} ({profiles ? "unavailable or incompatible" : "not verified"})
                  </option>
                )}
                {availableProfiles?.map((p) => (
                  <option key={p.name} value={p.name}>
                    {p.name} · {p.kind}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>
        {d.candidate && (
          <label className="bench-field">
            Candidate execution (read-only)
            <textarea
              className="input mono"
              rows={8}
              readOnly
              value={JSON.stringify(d.candidate, null, 2)}
            />
            <span className="muted">
              The source digest, command, settings and credential references are preserved. Import a
              new candidate configuration to change them.
            </span>
          </label>
        )}
        {d.agent === "external" && !d.candidate && (
          <label className="bench-field">
            Installed policy entrypoint
            <input
              className="input mono"
              value={d.entrypoint}
              onChange={(e) => onChange({ entrypoint: e.target.value })}
              placeholder="my_policy:make_agent"
            />
          </label>
        )}
        {!d.candidate && (cli || d.agent === "external") && (
          <details>
            <summary>
              Run parameters <span className="muted">· {params.join(" · ") || "Defaults"}</span>
            </summary>
            <div className="col" style={{ gap: 12, marginTop: 12 }}>
              {cli && (
                <label className="bench-field">
                  Agent CLI version
                  <input
                    className="input"
                    value={d.agentVersion}
                    maxLength={64}
                    onChange={(e) => onChange({ agentVersion: e.target.value })}
                    placeholder="Node default"
                  />
                </label>
              )}
              <label className="bench-field">
                Reasoning effort
                <input
                  className="input"
                  value={d.effort}
                  onChange={(e) => onChange({ effort: e.target.value })}
                  placeholder="Agent default"
                />
              </label>
              {cli && (
                <label className="bench-field">
                  Prompt and skills directory
                  <input
                    className="input mono"
                    value={d.bundle}
                    onChange={(e) => onChange({ bundle: e.target.value })}
                    placeholder="Optional directory on the daemon host"
                  />
                </label>
              )}
              {d.agent === "external" && (
                <>
                  <label className="bench-field">
                    Non-secret policy configuration (JSON)
                    <textarea
                      className="input mono"
                      rows={3}
                      value={d.config}
                      onChange={(e) => onChange({ config: e.target.value })}
                    />
                  </label>
                  <label className="bench-field">
                    Pass-through variables
                    <input
                      className="input mono"
                      value={d.passEnv}
                      onChange={(e) => onChange({ passEnv: e.target.value })}
                      placeholder="MODEL_API_KEY"
                    />
                    <span className="muted">
                      Variable names only. Values must already exist in the daemon environment and
                      are passed to the solve run.
                    </span>
                  </label>
                </>
              )}
            </div>
          </details>
        )}
        {status}
      </div>
    </section>
  );
}
