// Evaluation planning (design §7.1–7.2): freeze a submission into a BenchJob before anything is
// persisted. It resolves the task selection and sample plan against the benchmark's listing, checks
// method kinds, Agents and their auth, frozen Policy bindings, lineage, revisions and exact
// identities, and every expectation the caller pinned; the adapter validates the plan last.
import { z } from "zod";
import type { AuthStore } from "../auth/index.ts";
import {
  type AgentCapabilities,
  type BenchCapabilities,
  BenchInitialStates,
  type BenchJob,
  type BenchJobSpec,
  BenchJobSubmission,
  type BenchJobSubmissionInput,
  type Benchmark,
  type BenchSubmissionIdentity,
  type BenchTask,
  capabilityAllows,
  Folder,
  isAgentMethod,
  isCliMethod,
  type Method,
  type MethodRevision,
  type ResolvedBinding,
  type SampleIdentity,
  SeedPartitionKey,
  submissionFieldIssue,
} from "../contracts/index.ts";
import { resolveMetrics } from "../contracts/metrics.ts";
import { methodIdentity } from "../harness/identity.ts";
import { agentOptionProblem, effectiveModel } from "../harness/index.ts";
import {
  connectorIssues,
  executionPolicySnapshot,
  type PolicyRegistry,
} from "../harness/policies.ts";
import type { AgentRegistry } from "../harness/registry.ts";
import { bundleDigest, methodBasis, revisionOf } from "../harness/revision.ts";
import { inspectCandidate } from "../lib/candidate.ts";
import { contentDigest } from "../lib/content-digest.ts";
import { UserError } from "../lib/errors.ts";
import { nowIso } from "../lib/ids.ts";
import type { Store } from "../store/index.ts";
import { gitSource } from "../workspace/snapshot.ts";
import { datasetsOf } from "./experiment.ts";
import { agentBlocker, jobRevision, taskMethodBlocker } from "./hub.ts";
import type { BenchmarkLibrary } from "./library/index.ts";
import { benchmarkReviewDigest } from "./library/registry.ts";
import { loadResources, resolveResources } from "./library/resources.ts";
import { checkSamplePlan, resolveBinding } from "./samples.ts";
import { resolveTaskFile, taskBenchmark, taskSetDigest } from "./task-sets.ts";

export interface PlanningDeps {
  store: Store;
  library: BenchmarkLibrary;
  agents: AgentRegistry;
  auth?: AuthStore;
  policies: PolicyRegistry;
}

type Expectations = Partial<
  Pick<
    z.output<typeof BenchJobSubmission>,
    "expectedRevisions" | "expectedIdentities" | "expectedBundleDigests" | "expectedPolicyDigests"
  >
>;

/** A submission frozen into the BenchJob to persist; its Trials are created from `job.spec`. */
export interface FrozenPlan {
  job: Omit<BenchJob, "id">;
  /** The submitted task file, saved next to the job once it is persisted. */
  tasksFile?: z.output<typeof BenchJobSubmission>["tasksFile"];
}

/** Check a submission against the benchmark and this node and freeze it; nothing is persisted. */
export async function freezePlan(
  deps: PlanningDeps,
  input: BenchJobSubmissionInput,
  opts: { folder?: string },
  submission?: BenchSubmissionIdentity,
): Promise<FrozenPlan> {
  const parsed = BenchJobSubmission.safeParse(input);
  if (!parsed.success) throw new UserError(parsed.error.issues.map((i) => i.message).join("; "));
  const issue = submissionFieldIssue(input, parsed.data);
  if (issue) throw new UserError(issue);
  const folder = Folder.safeParse(opts.folder ?? "");
  if (!folder.success) throw new UserError(folder.error.issues[0]?.message ?? "invalid folder");
  const {
    requestId: _requestId,
    tasksFile,
    taskSet: expectedTaskSet,
    expectedRevisions,
    expectedIdentities,
    expectedBundleDigests,
    expectedPolicyDigests,
    expectedBenchmarkDigest,
    expectedBenchmarkContentDigest,
    ...spec
  } = parsed.data;
  checkBundleExpectations(spec, { expectedBundleDigests });
  const b = deps.library.benchmark(spec.benchmark);
  deps.library.checkRuntime(b);
  const info = await deps.library.infoOf(b);
  if (
    expectedBenchmarkContentDigest &&
    info.benchmarkContent?.digest !== expectedBenchmarkContentDigest
  )
    throw new UserError(
      `${b.name}: benchmark content changed or cannot be verified. Refresh the task catalog and review it again.`,
    );
  const all = info.tasks;
  const taskIds = all.map((task) => task.id);
  const resourceFile = b.resources ? loadResources(b.resources) : null;
  const overrides = resourceFile ? resolveResources(resourceFile, taskIds, taskIds) : null;
  const benchmarkDigest = benchmarkReviewDigest(b, overrides);
  if (expectedBenchmarkDigest && benchmarkDigest !== expectedBenchmarkDigest)
    throw new UserError(
      `${b.name}: the environment changed since review. Refresh the environment and review it again.`,
    );
  const batch = info.capabilities?.embodied?.batch;
  if (spec.batchSize && (!batch || spec.batchSize > batch.maxEpisodes)) {
    if (spec.calibration?.mode === "policy") {
      if (batch)
        throw new UserError(
          `Policy calibration supports at most ${batch.maxEpisodes} episodes for ${b.name}`,
        );
      throw new UserError(
        `${b.name} does not support fixed-batch policy calibration. Run an ordinary evaluation with \`orbit bench run ${b.name} --method model=policy,policyRef=${spec.methods[0]?.policyRef ?? "POLICY"} --sample-plan samples.json\`. Once the job finishes, rescore one trial with \`orbit bench rescore JOB --trial TRIAL\`.`,
      );
    }
    throw new UserError("batchSize exceeds the benchmark's declared fixed-batch support");
  }
  const source = await gitSource(b.path);
  const file = tasksFile
    ? resolveTaskFile(tasksFile, spec.tasks, all, taskBenchmark(b, info, source, resourceFile))
    : undefined;
  if (file) spec.tasks = file.tasks;
  const { resolvedBindings, policyWarnings } = checkConfigurations(deps, {
    spec,
    benchmark: b,
    capabilities: info.capabilities,
    tasks: all,
    expectedPolicyDigests,
  });
  resolveTaskSelection(spec, all);
  const byId = new Map(all.map((task) => [task.id, task]));
  checkTasksExist(spec, byId, b.name);
  if (spec.taskPrompts) {
    const prompts = spec.taskPrompts;
    if (spec.samplePlan || spec.methods.some((m) => m.candidate?.inputKind !== "text"))
      throw new UserError("taskPrompts require single-question text candidates");
    if (Object.keys(prompts).length !== spec.tasks.length)
      throw new UserError("taskPrompts must cover exactly the selected tasks");
    for (const id of spec.tasks) {
      const prompt = byId.get(id)?.public?.prompt;
      if (!prompt || prompts[id]?.originalDigest !== contentDigest(prompt))
        throw new UserError(`${id}: candidate prompt differs from the public catalog`);
    }
  }
  checkTaskMethods(spec, byId);
  if (new Set(spec.tasks).size !== spec.tasks.length) throw new UserError("duplicate task IDs");
  const taskSet = file?.taskSet ?? taskSetDigest(spec.tasks);
  if (expectedTaskSet && expectedTaskSet !== taskSet)
    throw new UserError("submitted task-set digest does not match the task file or selected tasks");
  checkPlanAgainstBenchmark(spec, all, info.capabilities);
  try {
    if (spec.samplePlan && info.validateSamplePlan) {
      await deps.library.adapter(b).validatePlan(spec.samplePlan);
    } else if (!spec.samplePlan && info.validateSeedSubmission) {
      await deps.library.adapter(b).validateSeedSubmission({
        tasks: spec.tasks,
        seeds: spec.seeds ?? 1,
        options: spec.options,
      });
    }
  } catch (e) {
    throw new UserError((e as Error).message);
  }
  const revisions = await resolveRevisions(deps, spec, {
    expectedRevisions,
    expectedIdentities,
    expectedBundleDigests,
  });
  const resources =
    overrides && Object.fromEntries(spec.tasks.map((task) => [task, overrides[task] ?? {}]));
  const job: FrozenPlan["job"] = {
    ...(submission ? { submission } : {}),
    spec,
    taskSet,
    ...(file ? { taskFile: file.record } : {}),
    benchmarkSnapshot: structuredClone(b),
    benchmarkDigest,
    datasets: datasetsOf(b, deps.library.datasets.list()),
    ...(info.benchmarkContent && { benchmarkContent: info.benchmarkContent }),
    ...(info.benchmarkContentIssue && { benchmarkContentIssue: info.benchmarkContentIssue }),
    ...(spec.samplePlan ? { resolvedBindings } : {}),
    ...(policyWarnings.length ? { policyWarnings } : {}),
    ...(info.capabilities ? { capabilities: structuredClone(info.capabilities) } : {}),
    ...(info.official ? { official: structuredClone(info.official) } : {}),
    revisions,
    resources,
    folder: folder.data,
    metrics: resolveMetrics(info.metrics),
    source,
    state: "running",
    createdAt: nowIso(),
    endedAt: null,
  };
  return { job, ...(tasksFile ? { tasksFile } : {}) };
}

/** Pinned bundle digests name CLI methods that have bundles (checked before anything else). */
export function checkBundleExpectations(spec: BenchJobSpec, expected: Expectations): void {
  for (const name of Object.keys(expected.expectedBundleDigests ?? {})) {
    const method = spec.methods.find((item) => item.name === name);
    if (!method) throw new UserError(`${name}: expected bundle digest has no matching method`);
    if (!isCliMethod(method))
      throw new UserError(`${name}: expected bundle digest requires a CLI Agent method`);
    if (!method.bundle)
      throw new UserError(`${name}: expected bundle digest requires a method bundle`);
  }
}

/**
 * Each method against the benchmark and this node: kind, candidate protocol and source, Agent and
 * auth, and for Policy methods the frozen snapshot (written into the method) and semantic binding.
 */
export function checkConfigurations(
  deps: PlanningDeps,
  input: {
    spec: BenchJobSpec;
    benchmark: Benchmark;
    capabilities: BenchCapabilities | undefined;
    tasks: BenchTask[];
    expectedPolicyDigests: Expectations["expectedPolicyDigests"];
  },
): { resolvedBindings: Record<string, ResolvedBinding>; policyWarnings: string[] } {
  const { spec, benchmark, capabilities, tasks, expectedPolicyDigests } = input;
  const names = new Set<string>();
  const policyDigests = new Map(Object.entries(expectedPolicyDigests ?? {}));
  const resolvedBindings: Record<string, ResolvedBinding> = {};
  const policyWarnings: string[] = [];
  const plannedTasks = new Set(spec.samplePlan?.items.map((sample) => sample.taskId));
  for (const m of spec.methods) {
    if (names.has(m.name)) throw new UserError(`duplicate method name: ${m.name}`);
    names.add(m.name);
    if (capabilities && !capabilityAllows(capabilities.methods, m.agent))
      throw new UserError(`${benchmark.name} does not support ${m.agent} methods`);
    if (m.agent === "external" && capabilities?.candidateRequired && !m.candidate)
      throw new UserError(
        `${benchmark.name} requires an orbit.candidate/1 source for external methods`,
      );
    if (m.candidate) {
      if (capabilities?.candidateProtocol !== "orbit.candidate/1")
        throw new UserError(`${benchmark.name} does not support the orbit.candidate/1 protocol`);
      const kind = m.candidate.inputKind;
      if (kind && capabilities.candidateInputKind !== kind)
        throw new UserError(
          `${m.name}: candidate requires ${kind} input, but ${benchmark.name} declares ${capabilities.candidateInputKind ?? "no input kind"}`,
        );
      if (capabilities.solveBackend === "process")
        throw new UserError(`${m.name}: orbit.candidate/1 requires a container`);
      if (capabilities.requires.some((cap) => cap === "mcp" || cap === "gui"))
        throw new UserError(`${m.name}: orbit.candidate/1 cannot supply MCP or GUI tools`);
      try {
        inspectCandidate(m.candidate.source, undefined, m.candidate.digest);
      } catch (error) {
        throw new UserError(`${m.name}: ${(error as Error).message}`);
      }
    }
    checkMethod(
      deps,
      m,
      capabilities?.requires ?? [],
      capabilities?.solveBackend,
      capabilities?.methods.includes("cli"),
    );
    if (m.agent === "policy") {
      if (m.effort) throw new UserError(`${m.name}: effort is a CLI Agent option`);
      const policy = deps.policies.get(m.policyRef ?? "");
      const expectedDigest = policyDigests.get(m.name);
      if (!policy)
        throw new UserError(
          `${m.name}: unknown policy ${m.policyRef}${expectedDigest ? ". Refresh policies and review again." : ""}`,
        );
      const snapshot = structuredClone(executionPolicySnapshot(policy));
      if (expectedDigest && contentDigest(snapshot) !== expectedDigest)
        throw new UserError(
          `${m.name}: registered policy ${policy.name} changed since review. Refresh policies and review again.`,
        );
      policyDigests.delete(m.name);
      const issues = connectorIssues(policy);
      if (issues.length) throw new UserError(`${m.name}: ${issues.join("; ")}`);
      if (spec.calibration?.mode === "policy" && policy.kind !== "model")
        throw new UserError(
          "policy integration checks require a real model registration, not a calibration fixture",
        );
      m.policySnapshot = snapshot;
      const endpoint = capabilities?.embodied;
      if (!endpoint) throw new UserError("the benchmark has no independent policy contract");
      // Legacy OpenPI registrations use the native runner's five-step default.
      const policyReplanSteps = policy.replanSteps ?? 5;
      if (endpoint.replanSteps !== undefined && endpoint.replanSteps !== policyReplanSteps)
        throw new UserError(
          `${m.name}: policy replanSteps ${policyReplanSteps} differs from benchmark replanSteps ${endpoint.replanSteps}`,
        );
      try {
        resolvedBindings[m.name] = resolveBinding(
          endpoint.semanticProfile,
          policy.profile,
          endpoint.observationMap,
        );
      } catch (e) {
        throw new UserError(`${m.name}: ${(e as Error).message}`);
      }
      const { recommendedScope } = policy;
      if (recommendedScope) {
        if (!recommendedScope.profiles.includes(endpoint.profile))
          policyWarnings.push(
            `${m.name}: ${policy.name} recommends ${recommendedScope.profiles.join(", ")}. This plan uses ${endpoint.profile}.`,
          );
        const supportedTypes = recommendedScope.taskTypes;
        if (supportedTypes) {
          const outside = new Set(
            tasks.flatMap((task) => {
              const type = task.tags.taskType;
              return plannedTasks.has(task.id) && type && !supportedTypes.includes(type)
                ? [type]
                : [];
            }),
          );
          if (outside.size)
            policyWarnings.push(
              `${m.name}: ${policy.name} recommends ${supportedTypes.join(", ")}. The plan also includes ${[...outside].sort().join(", ")}.`,
            );
        }
      }
    }
  }
  for (const name of policyDigests.keys())
    throw new UserError(`${name}: expected policy digest has no matching policy method`);
  return { resolvedBindings, policyWarnings };
}

/**
 * Lineage, each method's revision and exact identity on this node, and the revisions, identities and
 * bundle digests the caller pinned.
 */
export async function resolveRevisions(
  deps: PlanningDeps,
  spec: BenchJobSpec,
  expected: Expectations,
): Promise<Record<string, MethodRevision>> {
  const { expectedRevisions, expectedIdentities, expectedBundleDigests } = expected;
  checkLineage(deps, spec);
  const revisions = await methodRevisions(deps, spec.methods);
  for (const [name, expected] of Object.entries(expectedBundleDigests ?? {}))
    if (revisions[name]?.basis.bundleDigest !== expected)
      throw new UserError(
        `${name}: expected bundle digest ${expected}, got ${revisions[name]?.basis.bundleDigest ?? "none"}; the method bundle changed since capture or review`,
      );
  for (const [name, expected] of Object.entries(expectedIdentities ?? {})) {
    const identity = revisions[name]?.identity;
    if (!identity)
      throw new UserError(`${name}: expected identity has no matching evaluated configuration`);
    if (!identity.exact)
      throw new UserError(
        `${name}: the exact identity cannot be verified (${identity.inexact.join("; ")})`,
      );
    if (identity.digest !== expected)
      throw new UserError(
        `${name}: expected identity ${expected}, got ${identity.digest}; the Harness, its dependencies or its settings changed`,
      );
  }
  for (const [name, expected] of Object.entries(expectedRevisions ?? {}))
    if (revisions[name]?.revision !== expected)
      throw new UserError(
        `${name}: expected configuration revision ${expected}, got ${revisions[name]?.revision ?? "none"}; reconcile the method, bundle or CLI before submitting`,
      );
  for (const [name, lineage] of Object.entries(spec.lineage))
    if (lineage.parentRef) {
      const ref = lineage.parentRef;
      const parent = deps.store.getJob(ref.job);
      const rev = parent && jobRevision(parent, ref.method);
      if (
        !rev?.identity?.exact ||
        rev.identity.digest !== ref.identity ||
        (lineage.parent && lineage.parent !== rev.revision)
      )
        throw new UserError(`${name}: parent job, method or exact identity does not match`);
      const child = revisions[name]?.identity;
      if (!child?.exact || child.digest === ref.identity)
        throw new UserError(`${name}: derived method must have a distinct exact identity`);
    } else if (lineage.parent && lineage.parent === revisions[name]?.revision)
      throw new UserError(
        `${name}: parent revision matches this method; change the method or remove the parent to rerun it`,
      );
  return revisions;
}

/** The Agent a CLI method runs, pinned to its `agentVersion` when it names one. */
export function methodAgent(deps: Pick<PlanningDeps, "agents">, m: Method) {
  try {
    return deps.agents.get(m.agent, m.agentVersion);
  } catch (e) {
    throw new UserError(`${m.name}: ${(e as Error).message}`);
  }
}

/** Each method's content revision on this node at submission (design §7.2). */
async function methodRevisions(
  deps: PlanningDeps,
  methods: Method[],
): Promise<Record<string, MethodRevision>> {
  const out: Record<string, MethodRevision> = {};
  for (const m of methods) {
    if (!isAgentMethod(m)) continue;
    let cliVersion: string | null = null;
    const def = isCliMethod(m) ? methodAgent(deps, m) : null;
    if (def) {
      const info = await deps.agents.info(def);
      if (def.install.kind === "host" && !info.available)
        throw new UserError(`${m.name}: ${info.detail}`);
      cliVersion = info.version ?? null;
    }
    let digest: string | null = null;
    if (m.bundle)
      try {
        digest = bundleDigest(m.bundle);
      } catch (e) {
        throw new UserError(`${m.name}: method bundle: ${(e as Error).message}`);
      }
    const profile = m.auth ? deps.auth?.get(m.auth)?.profile : null;
    const authKind = profile?.kind ?? null;
    const model = effectiveModel(m, profile);
    // A policy is identified by its frozen snapshot; CLI Agents by version, model and auth.
    const approximate =
      m.agent === "policy"
        ? !m.policySnapshot
        : m.agent === "external" || !cliVersion || cliVersion === "unknown" || !model;
    out[m.name] = {
      ...revisionOf(
        methodBasis({ ...m, model }, { authKind, cliVersion, bundleDigest: digest }),
        approximate,
      ),
      identity: methodIdentity({
        method: m,
        definition: def,
        cli: def ? await deps.agents.host(def) : null,
        authKind,
        bundleDigest: digest,
        model: model ?? null,
        profile,
      }),
    };
  }
  return out;
}

/** Lineage names methods of the job, a known parent revision and existing trials. */
function checkLineage(deps: PlanningDeps, spec: BenchJobSpec): void {
  const names = new Set(spec.methods.map((m) => m.name));
  const missing = new Set(Object.values(spec.lineage).flatMap((l) => (l.parent ? [l.parent] : [])));
  if (missing.size) {
    for (const job of deps.store.revisionHistory()) {
      for (const method of job.spec.methods) {
        const rev = jobRevision(job, method.name);
        if (rev) missing.delete(rev.revision);
      }
      if (!missing.size) break;
    }
  }
  for (const [name, l] of Object.entries(spec.lineage)) {
    if (!names.has(name)) throw new UserError(`lineage names no method of this job: ${name}`);
    if (l.parent && missing.has(l.parent))
      throw new UserError(`${name}: parent revision ${l.parent} is not in any job`);
    for (const t of l.informedBy)
      if (!deps.store.getTrial(t)) throw new UserError(`${name}: trial not found: ${t}`);
  }
}

/** A method this node can run: a known Agent with matching capabilities and auth profile. */
export function checkMethod(
  deps: PlanningDeps,
  m: Method,
  requires: readonly (keyof AgentCapabilities)[] = [],
  solveBackend?: BenchCapabilities["solveBackend"],
  standardCommand = false,
): void {
  if (m.agent === "external") return;
  if (!isCliMethod(m)) {
    if (m.auth || m.bundle || m.model)
      throw new UserError(`${m.name}: ${m.agent} takes no auth, model or bundle`);
    return;
  }
  const def = methodAgent(deps, m);
  if (!def) throw new UserError(`${m.name}: unknown Agent ${m.agent}; see \`orbit agent ls\``);
  // The same check the compatibility matrix shows (bench/hub.ts).
  const why = agentBlocker(def, undefined, requires, solveBackend);
  if (why) throw new UserError(`${m.name}: ${why}`);
  const entry = m.auth ? deps.auth?.get(m.auth) : null;
  if (!entry) throw new UserError(`${m.name}: auth profile not found: ${m.auth}`);
  if (!def.auth.kinds.includes(entry.profile.kind))
    throw new UserError(
      `${m.name}: ${m.agent} does not support ${entry.profile.kind} auth profiles`,
    );
  if (entry.profile.harness !== m.agent)
    throw new UserError(
      `${m.name}: auth profile ${m.auth} is for ${entry.profile.harness}, not ${m.agent}`,
    );
  if (standardCommand) {
    const options = { model: effectiveModel(m, entry.profile), effort: m.effort };
    const issue =
      agentOptionProblem(def, options) ??
      (requires.includes("multiTurn") && agentOptionProblem(def, options, "resume"));
    if (issue) throw new UserError(`${m.name}: ${issue}`);
  }
}

// ---- task selection and sample plans ----

/** Every selected task admits every method kind (`BenchTask.methodLimit`). */
export function checkTaskMethods(spec: BenchJobSpec, byId: ReadonlyMap<string, BenchTask>): void {
  for (const id of spec.tasks) {
    const task = byId.get(id);
    if (!task?.methodLimit) continue;
    for (const m of spec.methods) {
      const reason = taskMethodBlocker(task, m.agent);
      if (reason)
        throw new UserError(`${id} does not admit method ${m.name} (${m.agent}): ${reason}`);
    }
  }
}

const LegacySeedCounts = z.record(z.string().regex(/^\d+$/), z.number().int().nonnegative());

export function initialStates(task: BenchTask): BenchTask["initialStates"] {
  if (task.initialStates) return task.initialStates;
  // Older native adapters reported these numbers in free-form task tags.
  const { initialStateCounts, initialStateCount } = task.tags;
  const total =
    initialStateCount !== undefined && /^\d+$/.test(initialStateCount)
      ? BenchInitialStates.safeParse({ count: Number(initialStateCount) })
      : undefined;
  if (initialStateCounts !== undefined) {
    try {
      const result = LegacySeedCounts.safeParse(JSON.parse(initialStateCounts));
      if (result.success) {
        const entries = Object.entries(result.data);
        const valid = entries.filter(([key]) => SeedPartitionKey.safeParse(key).success);
        if (valid.length || !entries.length || !total?.success)
          return { countsBySeed: Object.fromEntries(valid) };
      }
    } catch {
      // Treat free text as a tag.
    }
  }
  return total?.success ? total.data : undefined;
}

/** The selected tasks: explicit, else the sample plan's, else every supported task. */
export function resolveTaskSelection(spec: BenchJobSpec, tasks: BenchTask[]): { tasks: string[] } {
  if (spec.tasks.length === 0)
    spec.tasks = spec.samplePlan
      ? [...new Set(spec.samplePlan.items.map((sample) => sample.taskId))]
      : tasks.filter((t) => t.supported).map((t) => t.id);
  return { tasks: spec.tasks };
}

/** Every selected task exists and is supported by the benchmark. */
export function checkTasksExist(
  spec: BenchJobSpec,
  byId: ReadonlyMap<string, BenchTask>,
  benchmarkName: string,
): void {
  for (const id of spec.tasks) {
    const t = byId.get(id);
    if (!t) throw new UserError(`task not found in ${benchmarkName}: ${id}`);
    if (!t.supported) throw new UserError(`task ${id} is not supported: ${t.reason}`);
  }
  if (spec.tasks.length === 0) throw new UserError(`${benchmarkName} has no supported tasks`);
}

/** A frozen sample plan must agree with the benchmark's profile, tasks and declared initial states. */
export function checkPlanAgainstBenchmark(
  spec: BenchJobSpec,
  tasks: BenchTask[],
  capabilities: BenchCapabilities | undefined,
): void {
  if (!spec.samplePlan) {
    if (spec.methods.some((m) => m.agent === "policy"))
      throw new UserError(
        "policy methods require a frozen samplePlan; legacy seeds cannot identify their samples",
      );
    return;
  }
  try {
    checkSamplePlan(spec.samplePlan);
  } catch (e) {
    throw new UserError((e as Error).message);
  }
  if (spec.methods.some((m) => m.agent !== "policy"))
    throw new UserError("planned C6 jobs currently require independent policy methods");
  const selected = new Set(spec.tasks);
  const byId = new Map(
    tasks.map((task) => [task.id, { tags: task.tags, states: initialStates(task) }]),
  );
  const planned = new Set<string>();
  for (const sample of spec.samplePlan.items) {
    const { taskId, initialStateId, environmentSeed } = sample;
    if (sample.benchmarkProfile !== capabilities?.embodied?.profile)
      throw new UserError("sample evaluation profile does not match the benchmark");
    if (!selected.has(taskId)) throw new UserError(`sample task is not selected: ${taskId}`);
    if (initialStateId.length > 1 && initialStateId.startsWith("0"))
      throw new UserError(
        `initial-state index ${initialStateId} for ${taskId} must use digits without leading zeros`,
      );
    planned.add(taskId);
    const { tags, states } = byId.get(taskId) ?? {};
    if (tags?.initialStateDigest && tags.initialStateDigest !== sample.initialStateDigest)
      throw new UserError(`initial-state asset differs from the benchmark: ${taskId}`);

    let count: number | undefined;
    if (states && "countsBySeed" in states) {
      count = states.countsBySeed[String(environmentSeed)];
      if (count === undefined)
        throw new UserError(
          `environment seed ${environmentSeed} has no declared initial states for ${taskId}`,
        );
    } else count = states?.count;
    if (count !== undefined && Number(initialStateId) >= count)
      throw new UserError(
        `initial-state index ${initialStateId} is outside the declared range for ${taskId} (${count} states)`,
      );
  }
  if (spec.tasks.some((task) => !planned.has(task)))
    throw new UserError("every selected task needs at least one planned sample");
}

/** The (method, sample) slots a job expands into, in plan order. */
export function trialSlots(spec: BenchJobSpec): {
  method: BenchJobSpec["methods"][number];
  sample: { task: string } & SampleIdentity;
}[] {
  if (spec.samplePlan)
    return spec.samplePlan.items.flatMap((sample) =>
      spec.methods.map((method) => ({
        method,
        sample: { task: sample.taskId, sampleRef: sample.sampleId } as {
          task: string;
        } & SampleIdentity,
      })),
    );
  return spec.tasks.flatMap((task) =>
    spec.methods.flatMap((method) =>
      Array.from({ length: spec.seeds ?? 1 }, (_, index) => ({
        method,
        sample: { task, seed: index + 1 } as { task: string } & SampleIdentity,
      })),
    ),
  );
}
