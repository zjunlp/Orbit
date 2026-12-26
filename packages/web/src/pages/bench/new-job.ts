import type {
  AgentDefinition,
  AuthProfile,
  BenchCapabilities,
  BenchCompatibility,
  BenchJob,
  BenchJobMethodsList,
  BenchJobSubmissionInput,
  Benchmark,
  BenchTask,
  BenchTaskList,
  CompatibilityCell,
  JobCalibration,
  Method,
  PolicyDefinition,
  ResourceOverride,
  SamplePlan,
  ServiceSpec,
  TaskFileInput,
} from "@zjunlp/orbit/contracts";
import { stableValue } from "./conditions.ts";
import { taskFileTasks } from "./task-file.ts";

/** Method kinds that are not Agent CLIs. */
export const SPECIAL_TYPES = ["empty", "external", "oracle"] as const;
const RESERVED = [...SPECIAL_TYPES, "policy"];

/** Default list before the daemon's Agent registry has loaded. */
export const METHOD_TYPES: Method["agent"][] = [
  "empty",
  "external",
  "codex",
  "claude-code",
  "oracle",
];

/** Method types for a registry: the special kinds around every registered Agent name. */
export function methodTypes(agents: string[]): Method["agent"][] {
  return ["empty", "external", ...agents.filter((a) => !RESERVED.includes(a)), "oracle"];
}

/** Older daemons can return complete Jobs. Keep just the copyable fields in the form. */
export function methodHistory(
  previous: BenchJobMethodsList | null | undefined,
  page: BenchJobMethodsList,
): BenchJobMethodsList {
  const before = previous?.next;
  const { next } = page;
  if (
    before &&
    (next === undefined ||
      (next &&
        (next.createdAt > before.createdAt ||
          (next.createdAt === before.createdAt && next.id >= before.id))))
  )
    throw new Error("Could not advance through older evaluations. Update or restart Orbit.");
  const jobs = before ? previous.jobs.slice() : [];
  const seen = new Set(jobs.map((job) => job.id));
  for (const { id, spec } of page.jobs) {
    if (seen.has(id)) continue;
    seen.add(id);
    jobs.push({ id, spec: { name: spec.name, benchmark: spec.benchmark, methods: spec.methods } });
  }
  return { jobs, next };
}

/** Whether a method runs an Agent CLI (any name that is not a reserved kind). */
export function isCliAgent(agent: string): boolean {
  return Boolean(agent) && !RESERVED.includes(agent);
}

/** Same rule as the daemon: concrete names keep their meaning; `cli` admits every Agent CLI. */
export function capabilityAllows(methods: readonly string[], agent: string): boolean {
  return methods.includes(agent) || (methods.includes("cli") && isCliAgent(agent));
}

export interface MethodDraft {
  id: string;
  name: string;
  agent: Method["agent"];
  agentVersion: string;
  policyRef: string;
  candidate?: Method["candidate"];
  model: string;
  auth: string;
  entrypoint: string;
  config: string;
  passEnv: string;
  effort: string;
  bundle: string;
}

let draftSequence = 0;

export function methodDraft(method: Method): MethodDraft {
  return {
    id: `method-draft-${++draftSequence}`,
    name: method.name,
    agent: method.agent,
    agentVersion: method.agentVersion ?? "",
    policyRef: method.policyRef ?? "",
    ...(method.candidate ? { candidate: structuredClone(method.candidate) } : {}),
    model: method.model ?? "",
    auth: method.auth ?? "",
    entrypoint: method.entrypoint ?? "",
    config: JSON.stringify(method.config ?? {}, null, 2),
    passEnv: method.passEnv?.join(", ") ?? "",
    effort: method.effort ?? "",
    bundle: method.bundle ?? "",
  };
}

const profileName = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const envName = /^[A-Za-z_][A-Za-z0-9_]*$/;
const release = /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$/;
const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Keep the complete candidate for daemon validation; the form does not edit its execution contract. */
function candidateInput(value: unknown): NonNullable<Method["candidate"]> {
  const fields = [
    "source",
    "digest",
    "command",
    "env",
    "passEnv",
    "mounts",
    "inputKind",
    "feedback",
  ];
  const absolute = (path: unknown) =>
    typeof path === "string" &&
    path.startsWith("/") &&
    !path.includes("\0") &&
    !path.split("/").includes("..");
  if (
    !isObject(value) ||
    Object.keys(value).some((key) => !fields.includes(key)) ||
    !absolute(value.source) ||
    typeof value.digest !== "string" ||
    !/^sha256:[a-f0-9]{64}$/.test(value.digest) ||
    !Array.isArray(value.command) ||
    !value.command.length ||
    !value.command[0] ||
    value.command.some((arg) => typeof arg !== "string" || arg.includes("\0"))
  )
    throw new Error("Candidate configuration needs a source directory, digest and command argv.");
  if (
    value.inputKind !== undefined &&
    value.inputKind !== "text" &&
    value.inputKind !== "workspace"
  )
    throw new Error("Candidate inputKind must be text or workspace.");
  if (
    value.feedback !== undefined &&
    (typeof value.feedback !== "string" ||
      value.feedback.length > 200 ||
      !/^[A-Za-z0-9_-][A-Za-z0-9_.,-]*\.jsonl?$/.test(value.feedback))
  )
    throw new Error("Candidate feedback must name a JSON or JSONL file in the solve output.");
  if (
    value.env !== undefined &&
    (!isObject(value.env) ||
      Object.entries(value.env).some(
        ([key, item]) =>
          !envName.test(key) ||
          key.startsWith("ORBIT_") ||
          /(?:^|_)(?:API_KEY|ACCESS_KEY(?:_ID)?|KEY|TOKEN|SECRET|PASSWORD)$/i.test(key) ||
          typeof item !== "string",
      ))
  )
    throw new Error(
      "Candidate environment must contain non-secret string settings; use passEnv for credentials.",
    );
  if (
    value.passEnv !== undefined &&
    (!Array.isArray(value.passEnv) ||
      value.passEnv.some(
        (name) => typeof name !== "string" || !envName.test(name) || name.startsWith("ORBIT_"),
      ))
  )
    throw new Error("Candidate passEnv must contain variable names.");
  if (
    value.mounts !== undefined &&
    (!Array.isArray(value.mounts) ||
      value.mounts.some(
        (mount) =>
          !isObject(mount) ||
          Object.keys(mount).some((key) => !["source", "target", "mode"].includes(key)) ||
          !absolute(mount.source) ||
          typeof mount.target !== "string" ||
          !/^\/orbit-candidate-runtime\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/.test(
            mount.target,
          ) ||
          mount.target.split("/").some((part) => part === "." || part === "..") ||
          (mount.mode !== undefined && mount.mode !== "ro"),
      ))
  )
    throw new Error("Candidate dependencies need read-only runtime mounts.");
  return structuredClone(value) as NonNullable<Method["candidate"]>;
}

export function stringMap(text: string, label: string): Record<string, string> {
  let value: unknown;
  try {
    value = JSON.parse(text.trim() || "{}");
  } catch {
    throw new Error(`${label} must be a JSON object.`);
  }
  if (!isObject(value) || Object.values(value).some((v) => typeof v !== "string"))
    throw new Error(`${label} must be an object with string values.`);
  return value as Record<string, string>;
}

export function compatibilityCells(benchmark: string, result?: BenchCompatibility) {
  return result?.checked?.benchmark === benchmark
    ? result.rows.find((row) => row.benchmark === benchmark)?.cells
    : undefined;
}

export function profileAllowed(profile: AuthProfile, agent: string, definition?: AgentDefinition) {
  return profile.harness === agent && (!definition || definition.auth.kinds.includes(profile.kind));
}

/** Summarize only settings that actually apply to the selected execution type. */
export function runParameters(d: MethodDraft) {
  if (d.candidate || (!isCliAgent(d.agent) && d.agent !== "external")) return [];
  const parts = [];
  if (isCliAgent(d.agent) && d.agentVersion) parts.push(`CLI ${d.agentVersion}`);
  if (d.effort.trim()) parts.push(`${d.effort.trim()} effort`);
  if (isCliAgent(d.agent) && d.bundle.trim()) parts.push("Custom bundle");
  if (d.agent === "external") {
    if (d.config.trim() && d.config.trim() !== "{}") parts.push("Policy settings");
    if (d.passEnv.trim()) parts.push("Pass-through variables");
  }
  return parts;
}

export function draftModel(d: MethodDraft, profiles?: AuthProfile[]) {
  if (d.candidate || (!isCliAgent(d.agent) && d.agent !== "external")) return null;
  if (d.model.trim()) return d.model.trim();
  if (d.agent === "external") return "Policy default";
  const preset = profiles?.find((p) => p.name === d.auth && p.harness === d.agent)?.model;
  return preset ? `${preset} (profile default)` : "Agent default";
}

export function configurationBlocker(
  draft: MethodDraft,
  profiles?: AuthProfile[],
  definitions?: AgentDefinition[],
  cell?: CompatibilityCell,
): string | null {
  if (!draft.agent) return "Select an Agent, policy or baseline.";
  if (!isCliAgent(draft.agent)) return null;
  const definition = definitions?.find((entry) => entry.name === draft.agent);
  if (definitions && !definition) return `Agent ${draft.agent} is not registered.`;
  if (cell?.state === "blocked")
    return cell.reason || "This Agent is blocked for the selected environment.";
  if (!draft.auth) {
    if (definition && !definition.auth.kinds.length)
      return `${draft.agent} declares no supported credential kinds.`;
    if (definition && profiles && !profiles.some((p) => profileAllowed(p, draft.agent, definition)))
      return `No compatible profile for ${draft.agent}. See Agent details, add a profile with the CLI, then refresh configuration checks.`;
    return "Select an auth profile.";
  }
  const profile = profiles?.find((entry) => entry.name === draft.auth);
  if (profiles && !profile) return `Auth profile ${draft.auth} is not available.`;
  if (profile && profile.harness !== draft.agent)
    return `Auth profile ${draft.auth} is for ${profile.harness}, not ${draft.agent}.`;
  if (profile && definition && !definition.auth.kinds.includes(profile.kind))
    return `${draft.agent} does not accept ${profile.kind} auth profiles.`;
  return null;
}

export function buildMethods(
  drafts: MethodDraft[],
  capabilities?: BenchCapabilities,
  profiles?: AuthProfile[],
  definitions?: AgentDefinition[],
  cells?: Record<string, CompatibilityCell>,
): Method[] {
  if (!drafts.length) throw new Error("Add at least one configuration.");
  const names = new Set<string>();
  return drafts.map((d) => {
    const name = d.name.trim();
    if (!profileName.test(name))
      throw new Error(
        "Configuration names need 1–64 letters, digits, '.', '_' or '-', starting with a letter or digit.",
      );
    if (names.has(name)) throw new Error(`Duplicate configuration name: ${name}.`);
    names.add(name);
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(d.agent))
      throw new Error(`${name}: unknown configuration type.`);
    if (capabilities && !capabilityAllows(capabilities.methods, d.agent))
      throw new Error(`${name}: ${d.agent} is not supported by this environment.`);
    const m: Method = { name, agent: d.agent };
    if (d.agentVersion) {
      if (!isCliAgent(d.agent) || !release.test(d.agentVersion))
        throw new Error(`${name}: agentVersion must be a CLI Agent release such as 1.2.3.`);
      m.agentVersion = d.agentVersion;
    }
    if (
      d.candidate &&
      (d.agent !== "external" ||
        d.entrypoint.trim() ||
        d.auth ||
        d.bundle ||
        d.passEnv.trim() ||
        Object.keys(stringMap(d.config, `${name} configuration`)).length)
    )
      throw new Error(
        `${name}: candidate execution is exclusive with policy entrypoints, CLI auth and separate policy settings.`,
      );
    if (d.agent === "policy") {
      const policyRef = d.policyRef.trim();
      if (!profileName.test(policyRef)) throw new Error(`${name}: select a registered policy.`);
      return { ...m, policyRef };
    }
    const cli = isCliAgent(d.agent);
    if (cli) {
      const blocker = configurationBlocker(d, profiles, definitions, cells?.[d.agent]);
      if (blocker) throw new Error(`${name}: ${blocker}`);
      if (!profileName.test(d.auth)) throw new Error(`${name}: select an auth profile.`);
      m.auth = d.auth;
      if (d.bundle.trim()) m.bundle = d.bundle.trim();
    }
    if (cli || d.agent === "external") {
      if (d.model.trim()) m.model = d.model.trim();
      if (d.effort.trim()) {
        if (!/^[A-Za-z0-9_-]+$/.test(d.effort.trim()))
          throw new Error(`${name}: effort must be a plain word.`);
        m.effort = d.effort.trim();
      }
    }
    if (d.candidate) {
      if (capabilities && capabilities.candidateProtocol !== "orbit.candidate/1")
        throw new Error(`${name}: this environment does not support orbit.candidate/1.`);
      m.candidate = candidateInput(d.candidate);
      if (
        m.candidate.inputKind &&
        capabilities &&
        capabilities.candidateInputKind !== m.candidate.inputKind
      )
        throw new Error(`${name}: this candidate requires ${m.candidate.inputKind} input.`);
      return m;
    }
    if (d.agent === "external") {
      if (capabilities?.candidateRequired)
        throw new Error(`${name}: import an orbit.candidate/1 source for this environment.`);
      if (!d.entrypoint.trim()) throw new Error(`${name}: enter the installed policy entrypoint.`);
      m.entrypoint = d.entrypoint.trim();
      m.config = stringMap(d.config, `${name} configuration`);
      const passEnv = [...new Set(d.passEnv.split(/[\s,]+/).filter(Boolean))];
      if (passEnv.some((key) => !envName.test(key)))
        throw new Error(
          `${name}: use environment variable names, not values, in Pass-through variables.`,
        );
      if (passEnv.length) m.passEnv = passEnv;
    }
    return m;
  });
}

export function importMethods(text: string): MethodDraft[] {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error("Configurations must be a JSON array.");
  }
  if (!Array.isArray(value) || !value.length)
    throw new Error("Import a non-empty configurations array.");
  const keys = [
    "name",
    "agent",
    "agentVersion",
    "candidate",
    "model",
    "auth",
    "entrypoint",
    "config",
    "passEnv",
    "effort",
    "bundle",
  ];
  const drafts = value.map((v) => {
    if (!isObject(v) || Object.keys(v).some((k) => !keys.includes(k)))
      throw new Error("Each configuration must contain only supported fields.");
    for (const key of ["name", "agent"]) {
      if (typeof v[key] !== "string") throw new Error(`Every configuration needs a ${key}.`);
    }
    if (v.agent === "policy")
      throw new Error("Choose registered policies in the frozen sample plan workflow.");
    if (v.agentVersion !== undefined && (typeof v.agentVersion !== "string" || !v.agentVersion))
      throw new Error("Configuration agentVersion must be a non-empty release string.");
    for (const key of ["model", "auth", "entrypoint", "effort", "bundle"]) {
      if (v[key] !== undefined && typeof v[key] !== "string")
        throw new Error(`Configuration ${key} must be text.`);
    }
    if (
      v.config !== undefined &&
      (!isObject(v.config) || Object.values(v.config).some((x) => typeof x !== "string"))
    )
      throw new Error("Configuration settings must contain string values.");
    if (
      v.passEnv !== undefined &&
      (!Array.isArray(v.passEnv) || v.passEnv.some((x) => typeof x !== "string"))
    )
      throw new Error("Configuration passEnv must be an array of variable names.");
    if (v.agent === "external" && (v.auth || v.bundle))
      throw new Error("External policies use passEnv, not CLI auth profiles or bundles.");
    if (
      v.agent !== "external" &&
      (v.entrypoint !== undefined || v.config !== undefined || v.passEnv !== undefined)
    )
      throw new Error("entrypoint, config and passEnv are only supported for external policies.");
    if (
      (v.agent === "empty" || v.agent === "oracle") &&
      (v.model || v.auth || v.bundle || v.effort)
    )
      throw new Error("Empty and oracle configurations do not take model or auth settings.");
    if (v.candidate !== undefined) {
      if (
        v.agent !== "external" ||
        v.entrypoint !== undefined ||
        v.config !== undefined ||
        v.passEnv !== undefined ||
        v.auth !== undefined ||
        v.bundle !== undefined
      )
        throw new Error(
          "Candidate configurations use external execution without separate entrypoint or policy settings.",
        );
      candidateInput(v.candidate);
    }
    return methodDraft(v as Method);
  });
  buildMethods(drafts);
  return drafts;
}

export interface EvaluationFields {
  benchmark: string;
  tasks: string[];
  name: string;
  seeds: string;
  timeout: string;
  options: string;
  samplePlan?: SamplePlan;
  tasksFile?: TaskFileInput;
  batchSize?: string;
  maxBatchSize?: number;
  calibration?: JobCalibration;
}

export function parseSamplePlan(text: string): SamplePlan {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error("The frozen sample plan must be valid JSON.");
  }
  if (
    !isObject(value) ||
    value.version !== 1 ||
    typeof value.digest !== "string" ||
    !Array.isArray(value.items) ||
    !value.items.length ||
    value.items.some((item) => !isObject(item) || typeof item.taskId !== "string" || !item.taskId)
  )
    throw new Error("Choose a version 1 frozen sample plan with a digest and at least one sample.");
  // The daemon validates the complete plan and its digest on submission.
  return value as unknown as SamplePlan;
}

export function samplePlanTasks(plan: SamplePlan): string[] {
  return [...new Set(plan.items.map(({ taskId }) => taskId))];
}

export function evaluationTasks(
  fields: Pick<
    EvaluationFields,
    "benchmark" | "tasks" | "samplePlan" | "calibration" | "tasksFile"
  >,
  tasks: BenchTask[],
): string[] {
  if (!fields.benchmark) throw new Error("Select a registered environment.");
  const { samplePlan, calibration } = fields;
  if (calibration?.mode === "policy") {
    if (!samplePlan) throw new Error("Policy calibration needs a frozen sample plan.");
    const sampleCount = samplePlan.items.length;
    if (sampleCount < 2 || sampleCount > 5)
      throw new Error("Policy calibration needs 2–5 samples.");
  }
  if (samplePlan && fields.tasksFile)
    throw new Error("Choose a sample plan or a task file, not both.");
  let selected: string[];
  if (samplePlan) selected = samplePlanTasks(samplePlan);
  else if (fields.tasksFile) {
    selected = taskFileTasks(fields.tasksFile.content);
    const requested = new Set(fields.tasks);
    if (
      fields.tasks.length !== selected.length ||
      requested.size !== selected.length ||
      selected.some((task) => !requested.has(task))
    )
      throw new Error(
        "Task-file selections are fixed. Remove the task file before changing tasks.",
      );
  } else selected = [...new Set(fields.tasks)];
  if (!selected.length) throw new Error("Select at least one supported task.");
  const supported = new Set(tasks.filter((t) => t.supported).map((t) => t.id));
  const unsupported = selected.find((id) => !supported.has(id));
  if (unsupported !== undefined) {
    if (samplePlan)
      throw new Error(
        `The sample plan task ${unsupported} is missing or unsupported in this environment.`,
      );
    throw new Error("Some selected tasks are missing or unsupported. Review the task selection.");
  }
  return selected;
}

export class BatchSizeError extends Error {}

/** Undefined uses the environment preset; null means the input is invalid. */
export function evaluationTimeoutMin(
  value: string,
  calibrationBudget?: number,
): number | undefined | null {
  const minutes = value.trim() ? Number(value) : undefined;
  if (minutes !== undefined && (!Number.isFinite(minutes) || minutes <= 0)) return null;
  return calibrationBudget === undefined
    ? minutes
    : Math.min(minutes ?? calibrationBudget, calibrationBudget);
}

export function taskMethodBlocker(
  selectedTasks: readonly BenchTask[],
  methods: readonly Pick<Method, "agent" | "name">[],
): string | null {
  for (const task of selectedTasks) {
    const limit = task.methodLimit;
    if (!limit) continue;
    const rejected = methods.find((method) => !capabilityAllows(limit.methods, method.agent));
    if (rejected)
      return `${task.id} cannot run ${rejected.name || rejected.agent}. ${limit.reason}`;
  }
  return null;
}

export function evaluationSpec(
  fields: EvaluationFields,
  methods: Method[],
  tasks: BenchTask[],
  source?: BenchJob,
): BenchJobSubmissionInput {
  const selected = evaluationTasks(fields, tasks);
  const samplePlan = fields.samplePlan;
  const calibration = fields.calibration?.mode === "policy" ? fields.calibration : undefined;
  const timeoutMin = evaluationTimeoutMin(fields.timeout, calibration?.budgetMin);
  if (timeoutMin === null)
    throw new Error("Timeout must be a positive number of minutes, or blank for the preset.");
  if (fields.name.length > 200) throw new Error("Evaluation name must be at most 200 characters.");
  if (!methods.length) throw new Error("Add at least one configuration.");
  const selection = new Set(selected);
  const taskBlocker = taskMethodBlocker(
    tasks.filter((task) => task.methodLimit && selection.has(task.id)),
    methods,
  );
  if (taskBlocker) throw new Error(taskBlocker);
  const prompts = source?.spec.benchmark === fields.benchmark ? source.spec.taskPrompts : undefined;
  if (prompts && selected.some((id) => !prompts[id]))
    throw new Error(
      "This copy includes task-specific prompts. Choose a subset of the original tasks.",
    );
  const spec = {
    ...(prompts && {
      taskPrompts: Object.fromEntries(Object.entries(prompts).filter(([id]) => selection.has(id))),
    }),
    benchmark: fields.benchmark,
    tasks: selected,
    ...(fields.tasksFile ? { tasksFile: fields.tasksFile } : {}),
    methods,
    options: stringMap(fields.options, "Evaluation options"),
    ...(fields.name.trim() ? { name: fields.name.trim() } : {}),
    ...(timeoutMin !== undefined ? { timeoutMin } : {}),
    ...(source?.spec.checkpoint ? { checkpoint: source.spec.checkpoint } : {}),
  };
  if (samplePlan) {
    if (methods.some((method) => method.agent !== "policy"))
      throw new Error("Frozen sample plans require registered policy configurations.");
    if (calibration) {
      if (methods.length !== 1)
        throw new Error("Policy calibration needs exactly one registered policy.");
      if (calibration.budgetMin === undefined)
        throw new Error("The copied policy calibration has no total budget.");
      return {
        ...spec,
        samplePlan,
        batchSize: samplePlan.items.length,
        calibration,
      };
    }
    const batchSize = fields.batchSize?.trim() ? Number(fields.batchSize) : undefined;
    const maxBatchSize = fields.maxBatchSize ?? 256;
    if (
      batchSize !== undefined &&
      (!Number.isInteger(batchSize) || batchSize < 2 || batchSize > maxBatchSize)
    )
      throw new BatchSizeError(
        `Batch size must be a whole number from 2 to ${maxBatchSize}. Leave it blank to run one sample per solve.`,
      );
    return { ...spec, samplePlan, ...(batchSize === undefined ? {} : { batchSize }) };
  }
  if (methods.some((method) => method.agent === "policy"))
    throw new Error("Upload a frozen sample plan to evaluate a registered policy.");
  const seeds = Number(fields.seeds);
  if (!Number.isInteger(seeds) || seeds < 1 || seeds > 100)
    throw new Error("Repetitions must be a whole number between 1 and 100.");
  return { ...spec, seeds };
}

export function taskSubsetHref(from: string, tasks: ReadonlySet<string>) {
  const base = `/bench/new?${new URLSearchParams({ from })}`;
  const ids = new URLSearchParams();
  for (const task of tasks) ids.append("task", task);
  const href = `${base}&${ids}`;
  if (href.length <= 8192) return href;
  // Keep large selections out of the HTTP request. A missing or clipped fragment must never
  // silently expand a subset into the entire source evaluation.
  ids.set("source", from);
  return `${base}&taskSubset=${tasks.size}#${ids}`;
}

export function taskSubset(query: URLSearchParams, hash = ""): string[] | undefined {
  if (query.has("task")) return query.getAll("task").filter(Boolean);
  if (query.has("tasks")) return (query.get("tasks") ?? "").split(",").filter(Boolean);
  if (!query.has("taskSubset")) return;
  const fragment = new URLSearchParams(hash);
  const tasks = fragment.getAll("task").filter(Boolean);
  return query.has("from") &&
    fragment.get("source") === query.get("from") &&
    String(tasks.length) === query.get("taskSubset")
    ? tasks
    : [];
}

export function registrationChanged(source: BenchJob, registered: Benchmark): boolean | null {
  const saved = source.benchmarkSnapshot;
  if (!saved) return null;
  return ["adapter", "path", "config", "env", "passEnv", "resources"].some(
    (key) =>
      stableValue(saved[key as keyof Benchmark]) !==
      stableValue(registered[key as keyof Benchmark]),
  );
}

export type ReviewValue = { label: string; value: string; previous?: string };

export function policyRegistrationChanged(current: PolicyDefinition, baseline: PolicyDefinition) {
  return (
    stableValue({ ...current, recommendedScope: null }) !==
    stableValue({ ...baseline, recommendedScope: null })
  );
}

export function reviewValues(
  current: Record<string, string>,
  baseline: Record<string, string> | undefined,
  missing: string,
): ReviewValue[] {
  const labels = new Set([...Object.keys(current), ...Object.keys(baseline ?? {})]);
  return [...labels].map((label) => {
    const value = current[label] ?? missing;
    const previous = baseline && (baseline[label] ?? missing);
    return { label, value, previous: previous !== value ? previous : undefined };
  });
}

function resourceValues(resources?: ResourceOverride): Record<string, string> {
  const fields = [
    ["cpus", "CPU", " cores"],
    ["memGB", "Memory", " GB"],
    ["gpus", "GPU count", ""],
    ["gpuMemGB", "GPU memory", " GB"],
    ["gpuReservationGB", "Shared GPU reservation", " GiB per card"],
    ["timeoutMin", "Timeout", " min"],
  ] as const;
  return Object.fromEntries(
    fields.flatMap(([field, label, unit]) => {
      const value = resources?.[field];
      return value === undefined ? [] : [[label, `${value}${unit}`]];
    }),
  );
}

export function policyResourceValues(
  service: Pick<
    ServiceSpec,
    | "cpus"
    | "memGB"
    | "gpus"
    | "gpuMemGB"
    | "gpuReservationGB"
    | "gpuModels"
    | "gpuFeatures"
    | "gpusOf"
  >,
): Record<string, string> {
  return {
    CPU: "No limit",
    Memory: "No limit",
    "GPU count": "0",
    "GPU memory": "No minimum",
    ...resourceValues(service),
    ...(service.gpuModels?.length
      ? { "GPU models": [...new Set(service.gpuModels)].sort().join(" / ") }
      : {}),
    ...(service.gpuFeatures?.length
      ? { "GPU features": [...new Set(service.gpuFeatures)].sort().join(", ") }
      : {}),
    ...(service.gpusOf
      ? {
          "GPU count":
            service.gpusOf === "main" ? "Shared with simulator" : `Shared with ${service.gpusOf}`,
        }
      : {}),
  };
}

export function taskResourceReview(
  current: Pick<BenchTaskList, "tasks" | "resourceOverrides">,
  selected: readonly string[],
  baselines: { tasks: readonly string[]; resources?: BenchJob["resources"] }[],
): { task: string; values: ReviewValue[] }[] {
  const known = new Set(current.tasks.map(({ id }) => id));
  const previous = baselines.map(({ tasks, resources }) => ({ tasks: new Set(tasks), resources }));
  return selected.flatMap((task) => {
    if (!known.has(task)) return [];
    const baseline = previous.find(({ tasks }) => tasks.has(task));
    const values = reviewValues(
      resourceValues(current.resourceOverrides?.[task]),
      baseline ? resourceValues(baseline.resources?.[task]) : undefined,
      "no override",
    );
    return values.length ? [{ task, values }] : [];
  });
}

/** Attach explicit lineage to one method under test. */
export function withLineage(
  spec: BenchJobSubmissionInput,
  l: { parent: string; note: string; informedBy: string; method?: string },
  source?: BenchJob,
  sourceMethod?: string,
): BenchJobSubmissionInput {
  const parent = l.parent.trim();
  const note = l.note.trim();
  const informedBy = l.informedBy
    .split(/[\s,]+/)
    .map((x) => x.trim())
    .filter(Boolean);
  if (!parent && !note && !informedBy.length) return spec;
  const methods = spec.methods.filter((m) => m.agent !== "oracle" && m.agent !== "empty");
  if (!methods.length && !l.method) return spec;
  if (parent && !/^[0-9a-f]{12}$/.test(parent))
    throw new Error("Source version must be 12 lowercase hex digits.");
  const method = l.method ? methods.find((m) => m.name === l.method) : methods[0];
  if (!method) throw new Error("Select the configuration these notes apply to.");
  if (methods.length > 1 && !l.method) throw new Error("Select one configuration for these notes.");
  const record = sourceMethod ? source?.revisions[sourceMethod] : undefined;
  const parentRef =
    source && sourceMethod && record?.identity?.exact && record.revision === parent
      ? { job: source.id, method: sourceMethod, identity: record.identity.digest }
      : undefined;
  return {
    ...spec,
    lineage: {
      [method.name]: {
        ...(parentRef ? { parentRef } : parent ? { parent } : {}),
        ...(note ? { note } : {}),
        informedBy,
      },
    },
  };
}

/** Deriving a trial copies only its method; an ordinary copy retains the whole evaluation. */
export function copiedMethods(source: BenchJob, method: string, parent: string): Method[] {
  if (!method && !parent) return source.spec.methods;
  const candidates = source.spec.methods.filter((m) =>
    method ? m.name === method : source.revisions[m.name]?.revision === parent,
  );
  if (
    candidates.length !== 1 ||
    candidates.some((m) => m.agent === "oracle" || m.agent === "empty")
  )
    throw new Error("Select a single evaluated configuration to adjust.");
  const recorded = source.revisions[candidates[0]?.name ?? ""];
  if (parent && recorded && recorded.revision !== parent)
    throw new Error("The source version does not match this configuration.");
  return candidates;
}
