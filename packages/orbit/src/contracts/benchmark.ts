// What a benchmark is and offers (design §7): its registration, identity and taxonomy, the tasks
// and coverage its adapter lists, its capabilities, metrics, official rule and resources file.
import { z } from "zod";
import { EnvName, ProfileName } from "./common.ts";
import { ContentDigest, EmbodiedCapabilities } from "./embodied.ts";
import { CapabilityMethod, MethodAgent } from "./method.ts";
import { TAXONOMY_VALUES } from "./taxonomy.ts";

/** Adapters shipped with Orbit (`orbit __adapter <name>`). */
export const BUILTIN_ADAPTERS = ["harbor", "asi", "manifest"] as const;

/**
 * What a benchmark is, independent of how it is registered (design §7.8): registrations with the
 * same `id` are one benchmark (e.g. several experiment setups of ASI-Bench).
 */
export const BenchIdentity = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/, "id: lowercase letters, digits, . _ -"),
  name: z.string().min(1).max(120),
  version: z.string().max(80).optional(),
  /** A protocol variant of the same benchmark (e.g. `static` / `executable`). */
  variant: z.string().max(80).optional(),
});

export type BenchIdentity = z.infer<typeof BenchIdentity>;

/** Undefined inherits; null is explicitly unknown; an empty array is a known empty set. */
export const BenchTaxonomy = z.strictObject({
  domains: z.array(z.enum(TAXONOMY_VALUES.domains)).max(12).nullable().optional(),
  taskTypes: z.array(z.enum(TAXONOMY_VALUES.taskTypes)).max(14).nullable().optional(),
  targets: z.array(z.enum(TAXONOMY_VALUES.targets)).max(14).nullable().optional(),
  modalities: z.array(z.enum(TAXONOMY_VALUES.modalities)).max(5).nullable().optional(),
  interfaces: z.array(z.enum(TAXONOMY_VALUES.interfaces)).max(6).nullable().optional(),
  platforms: z.array(z.enum(TAXONOMY_VALUES.platforms)).max(6).nullable().optional(),
  world: z.array(z.enum(TAXONOMY_VALUES.world)).max(2).nullable().optional(),
  feedback: z.array(z.enum(TAXONOMY_VALUES.feedback)).max(3).nullable().optional(),
  participants: z.array(z.enum(TAXONOMY_VALUES.participants)).max(4).nullable().optional(),
  scoringEvidence: z.array(z.enum(TAXONOMY_VALUES.scoringEvidence)).max(4).nullable().optional(),
  scoringMethods: z.array(z.enum(TAXONOMY_VALUES.scoringMethods)).max(5).nullable().optional(),
});

export type BenchTaxonomy = z.infer<typeof BenchTaxonomy>;

/** A registration's own labels, over what its adapter declares (`orbit bench label`). */
export const BenchLabels = z.object({
  identity: BenchIdentity.optional(),
  taxonomy: BenchTaxonomy.optional(),
});

export type BenchLabels = z.infer<typeof BenchLabels>;

/** A registered benchmark checkout. */
export const BenchmarkInput = z.object({
  name: ProfileName,
  /**
   * A built-in adapter (`harbor`: task.toml task directories; `asi`: ASI-Bench with its native
   * runner) or the absolute path of an executable speaking the adapter protocol (design §7).
   */
  adapter: z
    .string()
    .refine(
      (a) => (BUILTIN_ADAPTERS as readonly string[]).includes(a) || a.startsWith("/"),
      `adapter must be ${BUILTIN_ADAPTERS.join(" or ")}, or the absolute path of an executable`,
    ),
  /** Absolute path of the benchmark checkout (the adapter's working directory). */
  path: z.string().refine((p) => p.startsWith("/"), "path must be absolute"),
  /** Adapter settings, e.g. asi `python` and `instances`. Non-secret. */
  config: z.record(z.string(), z.string()).default({}),
  /** Extra non-secret variables for every run of this benchmark. */
  env: z.record(EnvName, z.string()).default({}),
  /** Variables copied from the daemon environment into verify runs (judge API keys); never stored. */
  passEnv: z.array(EnvName).default([]),
  /** Absolute path of a resources file (`BenchResources`) overriding the solve resources per task. */
  resources: z
    .string()
    .refine((p) => p.startsWith("/"), "resources must be an absolute path")
    .optional(),
  /** Identity and domains set at registration; not part of how the benchmark runs. */
  labels: BenchLabels.optional(),
});

export type BenchmarkInput = z.input<typeof BenchmarkInput>;

export const Benchmark = BenchmarkInput.extend({
  // Historical Scenario registrations and job snapshots remain readable after retirement.
  adapter: z.union([BenchmarkInput.shape.adapter, z.literal("scenario")]),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type Benchmark = z.infer<typeof Benchmark>;

export const SeedPartitionKey = z
  .string()
  .regex(/^(0|[1-9]\d*)$/)
  .refine((key) => Number.isSafeInteger(Number(key)), "seed partition key must be a safe integer");

export const BenchInitialStates = z.union([
  z.strictObject({ count: z.number().int().nonnegative() }),
  z.strictObject({
    countsBySeed: z.record(SeedPartitionKey, z.number().int().nonnegative()),
  }),
]);

export const BenchTask = z.object({
  id: z.string(),
  title: z.string().nullable(),
  /** Task declarations override the registration's taxonomy defaults field by field. */
  taxonomy: BenchTaxonomy.optional(),
  /** Unsupported tasks are listed but never run (e.g. docker-compose environments). */
  supported: z.boolean(),
  reason: z.string().nullable(),
  initialStates: BenchInitialStates.optional(),
  /**
   * The method kinds this task admits when fewer than the benchmark's (e.g. a runtime cannot give a
   * CLI Agent the task's MCP servers); submissions pairing it with another kind are rejected.
   */
  methodLimit: z
    .object({ methods: z.array(CapabilityMethod).min(1), reason: z.string().max(500) })
    .optional(),
  /** Public problem data for task selection and learning; never reference answers or grader secrets. */
  public: z
    .object({
      prompt: z.string().optional(),
      metadata: z.record(z.string(), z.unknown()).optional(),
    })
    .optional(),
  tags: z.record(z.string(), z.string()).default({}),
});

export type BenchTask = z.infer<typeof BenchTask>;

/** How much of a benchmark Orbit can run, by suite and by reason (`orbit bench coverage`). */
export const BenchCoverage = z.object({
  total: z.number().int().nonnegative(),
  supported: z.number().int().nonnegative(),
  suites: z.array(
    z.object({
      suite: z.string(),
      total: z.number().int().nonnegative(),
      supported: z.number().int().nonnegative(),
    }),
  ),
  reasons: z.array(
    z.object({
      reason: z.string(),
      tasks: z.number().int().nonnegative(),
      suites: z.array(z.string()),
    }),
  ),
});

export type BenchCoverage = z.infer<typeof BenchCoverage>;

/** A task's suite: its `suite` tag, else the id up to the first `.`, `:` or `/`. */
export function taskSuite(t: Pick<BenchTask, "id" | "tags">): string {
  return t.tags.suite || (/^([^.:/]+)[.:/]/.exec(t.id)?.[1] ?? "-");
}

/** One reason without the parts that name a single task (service names, variable help texts). */
export function normalizeReason(reason: string): string {
  return (
    reason
      .trim()
      .replace(/^compose service (?!main:)[\w.-]+:/, "compose service <service>:")
      // biome-ignore lint/suspicious/noTemplateCurlyInString: rewrites compose's ${VAR:?msg} form
      .replace(/\$\{([A-Za-z_][A-Za-z0-9_]*):\?[^}]*\}/g, "${$1}")
      .slice(0, 240)
  );
}

export function benchCoverage(tasks: Pick<BenchTask, "id" | "tags" | "supported" | "reason">[]) {
  const suites = new Map<string, { suite: string; total: number; supported: number }>();
  const reasons = new Map<string, { reason: string; tasks: number; suites: Set<string> }>();
  for (const t of tasks) {
    const suite = taskSuite(t);
    const row = suites.get(suite) ?? { suite, total: 0, supported: 0 };
    row.total++;
    if (t.supported) row.supported++;
    suites.set(suite, row);
    if (t.supported) continue;
    for (const reason of new Set((t.reason ?? "unsupported").split("; ").map(normalizeReason))) {
      const r = reasons.get(reason) ?? { reason, tasks: 0, suites: new Set<string>() };
      r.tasks++;
      r.suites.add(suite);
      reasons.set(reason, r);
    }
  }
  return {
    total: tasks.length,
    supported: tasks.filter((t) => t.supported).length,
    suites: [...suites.values()].sort(
      (a, b) => b.total - a.total || a.suite.localeCompare(b.suite),
    ),
    reasons: [...reasons.values()]
      .sort((a, b) => b.tasks - a.tasks || a.reason.localeCompare(b.reason))
      .map((r) => ({ ...r, suites: [...r.suites].sort() })),
  } satisfies BenchCoverage;
}

/**
 * A metric an adapter declares (`tasks` reply) and reports per trial (`score` reply `metrics`).
 * Valid trials average per task, then over tasks (see `contracts/metrics.ts`). `score`, the score
 * as a percent of its maximum, always exists; declaring it changes only how it is labelled.
 */
export const MetricSpec = z.object({
  name: z
    .string()
    .regex(/^[a-z][a-zA-Z0-9_]{0,39}$/, "metric names are camelCase or snake_case identifiers"),
  label: z.string().min(1).max(40),
  description: z.string().max(200).optional(),
  unit: z.string().max(8).optional(),
  range: z
    .tuple([z.number(), z.number()])
    .refine(([lo, hi]) => hi > lo, "range must be [low, high]")
    .optional(),
  higherIsBetter: z.boolean().default(true),
  primary: z.boolean().default(false),
  reference: z.number().optional(),
});

export type MetricSpec = z.infer<typeof MetricSpec>;

export type MetricSpecInput = z.input<typeof MetricSpec>;

const Range = z.object({ min: z.number(), max: z.number() }).refine((r) => r.max >= r.min);

/**
 * What calibration may expect of a benchmark (`orbit bench calibrate`, design §7.7). A benchmark
 * declares what differs from `CALIBRATION_DEFAULTS` (e.g. a do-nothing policy that can already
 * satisfy a goal, no reference solution, or a judge that is not exactly repeatable).
 */
export const CalibrationExpect = z.object({
  /** `min`: 0; `any`: no expectation; or a range. */
  empty: z.union([z.literal("min"), z.literal("any"), Range]).optional(),
  /** `max`: full marks; `none`: no reference solution; or a range. */
  oracle: z.union([z.literal("max"), z.literal("none"), Range]).optional(),
  /** `exact`, or the largest allowed spread of repeated seeds of a task × method. */
  repeat: z
    .union([z.literal("exact"), z.object({ tolerance: z.number().nonnegative() })])
    .optional(),
  /** Repeated seeds are different episodes (initial states), not repeats of one. */
  seedsVary: z.boolean().optional(),
});

export type CalibrationExpect = z.infer<typeof CalibrationExpect>;

/** Empty scores the minimum, oracle full marks, repeated seeds agree exactly. */
export const CALIBRATION_DEFAULTS = {
  empty: "min",
  oracle: "max",
  repeat: "exact",
  seedsVary: false,
} as const satisfies CalibrationExpect;

export const BenchCapabilities = z.object({
  candidateProtocol: z.literal("orbit.candidate/1").optional(),
  /** External methods must provide a source candidate. Controls are unaffected. */
  candidateRequired: z.literal(true).optional(),
  /** Input delivered by this adapter to an orbit.candidate/1 command. */
  candidateInputKind: z.enum(["text", "workspace"]).optional(),
  embodied: EmbodiedCapabilities.optional(),
  /** What the benchmark is (source, version); registrations with the same id are one benchmark. */
  identity: BenchIdentity.optional(),
  /** Discovery metadata; it does not grant capabilities or change execution conditions. */
  taxonomy: BenchTaxonomy.optional(),
  methods: z.array(CapabilityMethod).min(1),
  /**
   * The backend every solve Run uses, when the adapter always uses one. `process` solves can only
   * run CLI Agents mounted from the host; others are rejected at submission.
   */
  solveBackend: z.enum(["docker", "process"]).optional(),
  conditions: z.record(z.string().max(80), z.string().max(2000)),
  scoreKind: z.enum(["binary", "scalar"]),
  rescore: z.enum(["evidence", "score", "none"]),
  /** Agent capabilities (registry `capabilities`) a CLI method needs; checked on submission. */
  requires: z.array(z.enum(["oneShot", "multiTurn", "mcp", "gui"])).default([]),
  calibration: CalibrationExpect.optional(),
  /**
   * Evidence of a comparison with the benchmark's own runner or published results, which Orbit
   * cannot establish by itself (design §7.7). Recorded as a fact, not a grade.
   */
  parity: z
    .object({
      evidence: z.string().max(2000),
      checkedAt: z.string().max(40).optional(),
    })
    .optional(),
});

export type BenchCapabilities = z.infer<typeof BenchCapabilities>;

/**
 * A benchmark's own aggregation rule (design §7.3), declared by its adapter and fixed per job.
 * `errors`: whether invalid trials are left out (`exclude`) or count as a failed sample with
 * `failValue` (`fail`, as harnesses that put infrastructure errors in the denominator).
 * `unit`: the mean over all samples (`sample`) or the mean of per-task means (`task`).
 */
export const OfficialRule = z.object({
  name: z.string().min(1).max(80),
  version: z.string().max(40).optional(),
  metric: z.string().optional(),
  errors: z.enum(["exclude", "fail"]),
  unit: z.enum(["sample", "task"]),
  failValue: z.number().default(0),
});

export type OfficialRule = z.infer<typeof OfficialRule>;

/** Solve resources of one task; `evidence` / `confidence` / `note` are for people and ignored. */
export const TaskResources = z.strictObject({
  cpus: z.number().positive().optional(),
  memGB: z.number().positive().optional(),
  gpus: z.number().int().min(0).optional(),
  gpuMemGB: z.number().positive().optional(),
  gpuReservationGB: z.number().positive().optional(),
  timeoutMin: z.number().positive().optional(),
  evidence: z.string().optional(),
  confidence: z.string().optional(),
  note: z.string().optional(),
});

export type TaskResources = z.infer<typeof TaskResources>;

/**
 * A benchmark's resources file: `default` and per-task entries override what the adapter asks for
 * the solve run (a task entry over `default` over the adapter; `orbit bench run --timeout` wins).
 */
export const BenchResources = z.strictObject({
  version: z.literal(1),
  note: z.string().optional(),
  default: TaskResources.default({}),
  tasks: z.record(z.string(), TaskResources).default({}),
});

export type BenchResources = z.infer<typeof BenchResources>;

/** Resolved overrides for one task (the fields Orbit applies). */
export const ResourceOverride = TaskResources.pick({
  cpus: true,
  memGB: true,
  gpus: true,
  gpuMemGB: true,
  gpuReservationGB: true,
  timeoutMin: true,
});

export type ResourceOverride = z.infer<typeof ResourceOverride>;

export const BenchmarkList = z.object({ benchmarks: z.array(Benchmark) });

export const BenchTaskList = z.object({
  /** Set only for coverage filtered by the daemon against its local Agent registry. */
  checkedMethod: MethodAgent.optional(),
  tasks: z.array(BenchTask),
  metrics: z.array(MetricSpec).default([]),
  capabilities: BenchCapabilities.optional(),
  official: OfficialRule.optional(),
  registration: Benchmark.optional(),
  resourceOverrides: z.record(z.string(), ResourceOverride).optional(),
  resourceError: z.string().optional(),
  benchmarkDigest: ContentDigest.optional(),
  benchmarkContentDigest: ContentDigest.optional(),
  benchmarkContentIssue: z.string().optional(),
});

export type BenchTaskList = z.infer<typeof BenchTaskList>;

export const BenchRegistrationCheck = z.object({
  definition: BenchmarkInput,
  /** Validated file overrides, not final Run requests; null without a file, absent on old daemons. */
  resourceFile: BenchResources.nullable().optional(),
  coverage: BenchCoverage,
  metrics: z.array(MetricSpec),
  capabilities: BenchCapabilities.optional(),
  existing: z.boolean(),
});

export type BenchRegistrationCheck = z.infer<typeof BenchRegistrationCheck>;
