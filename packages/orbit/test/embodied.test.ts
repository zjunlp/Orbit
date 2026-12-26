// Real contracts/store/planning; submitted runs and adapter execution are explicitly synthetic.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type AdapterHandlers, handle } from "../src/bench/adapters/handlers.ts";
import * as batches from "../src/bench/batches.ts";
import { methodLines } from "../src/bench/hub.ts";
import { AdapterClient } from "../src/bench/library/adapter-client.ts";
import { BenchmarkRegistry } from "../src/bench/library/registry.ts";
import { checkPlanAgainstBenchmark } from "../src/bench/planning.ts";
import { checkSamplePlan, resolveBinding } from "../src/bench/samples.ts";
import { BenchService } from "../src/bench/service.ts";
import { buildReport, compareJobs, planDigest, summarize } from "../src/bench/summary.ts";
import { ensureHome, orbitPaths } from "../src/config/paths.ts";
import {
  AdapterRequest,
  AdapterTasksResponse,
  BenchInitialStates,
  BenchJob,
  BenchJobSpec,
  EpisodeSample,
  isAgentMethod,
  Method,
  MetricSpec,
  PolicyDefinition,
  Run,
  RunSpec,
  roleRequests,
  SampleIdentity,
  SemanticProfile,
  Trial,
} from "../src/contracts/index.ts";
import { connectorIssues, PolicyRegistry } from "../src/harness/policies.ts";
import { contentDigest } from "../src/lib/content-digest.ts";
import { RunService } from "../src/runs/service.ts";
import { Store } from "../src/store/index.ts";

const reference = JSON.parse(
  readFileSync(
    new URL("../../../examples/bench-adapters/embodied/reference.json", import.meta.url),
    "utf8",
  ),
);
const benchmarkProfile = SemanticProfile.parse(reference.benchmarkProfile);
const policyProfile = SemanticProfile.parse(reference.policyProfile);
const homes: string[] = [];
const stores: Store[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const store of stores.splice(0)) store.close();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function sample(
  initialStateId = "0",
  initialStateDigest = `sha256:${"a".repeat(64)}`,
  environmentSeed = 7,
) {
  const content = {
    taskId: "synthetic:task",
    benchmarkProfile: reference.id,
    initialStateId,
    initialStateDigest,
    environmentSeed,
    policySeed: 0,
    repetition: 0,
  };
  return EpisodeSample.parse({ ...content, sampleId: contentDigest(content) });
}

function plan(states = ["0", "1"]) {
  const items = states.map((id) => sample(id));
  return checkSamplePlan({ version: 1, items, digest: contentDigest(items) });
}

function recordQueuedRuns(runs: RunService, store: Store) {
  let ordinal = 0;
  return vi.spyOn(runs, "submit").mockImplementation(async (spec, options) => {
    const run = Run.parse({
      id: `synthetic-${++ordinal}`,
      spec,
      state: "queued",
      node: "synthetic",
      reason: null,
      exitCode: null,
      image: null,
      containerId: null,
      lease: null,
      code: null,
      cleanup: "pending",
      note: "",
      createdAt: new Date().toISOString(),
      startedAt: null,
      endedAt: null,
    });
    store.putRun(run);
    options?.onAccepted?.(run);
    mkdirSync(runs.dirs(run.id).output, { recursive: true });
    return run;
  });
}

/** Registrable: the shared shape parses and the connector's requirements hold. */
const registrable = (input: unknown) => {
  const parsed = PolicyDefinition.safeParse(input);
  return parsed.success && connectorIssues(parsed.data).length === 0;
};

function policy() {
  return PolicyDefinition.parse({
    name: "synthetic-policy",
    version: "1",
    connector: "openpi-ws",
    profile: policyProfile,
    checkpointDigest: `sha256:${"b".repeat(64)}`,
    normalizationDigest: `sha256:${"c".repeat(64)}`,
    service: {
      name: "policy",
      role: "policy",
      image: `synthetic-model@sha256:${"e".repeat(64)}`,
      command: ["true"],
      gpus: 0,
      healthcheck: { command: ["true"] },
    },
  });
}

it("admits explicit GR00T identities and main-GPU sharing without changing saved OpenPI definitions", () => {
  const original = policy();
  expect(original).not.toHaveProperty("replanSteps");
  expect(original).not.toHaveProperty("backboneDigest");
  const reference = JSON.parse(
    readFileSync(
      new URL(
        "../../../examples/bench-adapters/embodied/profiles/groot-widowx.json",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  const input = {
    ...original,
    connector: "groot-zmq",
    profile: reference.policyProfile,
    replanSteps: 4,
    ioAdapter: "gr00t-flat",
    backboneDigest: `sha256:${"d".repeat(64)}`,
    randomness: { backend: "torch", initialSeed: 0, scope: "service" },
    service: { ...original.service, role: undefined, gpus: 0, gpusOf: "main" },
  };
  expect(PolicyDefinition.parse(input).service.gpusOf).toBe("main");
  expect(registrable(input)).toBe(true);
  for (const changed of [
    { ...input, backboneDigest: undefined },
    { ...input, replanSteps: undefined },
    { ...input, randomness: original.randomness },
    { ...input, randomness: { ...input.randomness, initialSeed: 42 } },
    { ...input, service: { ...input.service, role: "policy" } },
    { ...input, service: { ...input.service, gpusOf: "sim" } },
  ])
    expect(registrable(changed)).toBe(false);
});

it("preserves a custom policy's declared service-scoped Torch seed", () => {
  const input = {
    ...policy(),
    connector: "policy-ws",
    replanSteps: 20,
    randomness: { backend: "torch", initialSeed: 42, scope: "service" },
  };
  expect(registrable(input)).toBe(true);
  expect(PolicyDefinition.parse(input).randomness).toEqual(input.randomness);
  for (const initialSeed of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1])
    expect(registrable({ ...input, randomness: { ...input.randomness, initialSeed } })).toBe(false);
});

it("freezes the OpenVLA-OFT recipe without adding fields to existing policy snapshots", () => {
  const original = policy();
  const input = {
    ...original,
    connector: "openvla-ws",
    replanSteps: 8,
    ioAdapter: "libero-native",
    randomness: { backend: "torch", initialSeed: 0, scope: "service" },
  };
  const parsed = PolicyDefinition.parse(input);
  expect(parsed.connector).toBe("openvla-ws");
  expect(resolveBinding(benchmarkProfile, parsed.profile, reference.observationMap).digest).toBe(
    resolveBinding(benchmarkProfile, original.profile, reference.observationMap).digest,
  );
  for (const changed of [
    { ...input, replanSteps: undefined },
    { ...input, replanSteps: 5 },
    { ...input, ioAdapter: "gr00t-flat" },
    { ...input, randomness: original.randomness },
  ])
    expect(registrable(changed)).toBe(false);
  expect(registrable(input)).toBe(true);
  expect(PolicyDefinition.parse(original)).toEqual(original);
  expect(original).not.toHaveProperty("normalizationKey");
  expect(
    PolicyDefinition.parse({ ...input, normalizationKey: "libero_object_no_noops" })
      .normalizationKey,
  ).toBe("libero_object_no_noops");
  expect(PolicyDefinition.safeParse({ ...input, normalizationKey: "" }).success).toBe(false);
  expect(registrable({ ...original, normalizationKey: "libero_object_no_noops" })).toBe(false);
});

it("binds OpenPI and GR00T policies with the native RoboCasa observation and action profile", () => {
  const recipe = JSON.parse(
    readFileSync(
      new URL(
        "../../../examples/bench-adapters/embodied/profiles/robocasa365-atomic-seen.json",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  const input = {
    ...policy(),
    ioAdapter: "robocasa-native",
    replanSteps: 5,
    profile: { ...recipe.benchmarkProfile, id: "openpi-robocasa365-input/1" },
  };
  const parsed = PolicyDefinition.parse(input);
  expect(
    resolveBinding(recipe.benchmarkProfile, parsed.profile, recipe.observationMap),
  ).toBeTruthy();
  expect(registrable({ ...input, connector: "groot-zmq" })).toBe(false);
  const groot = PolicyDefinition.parse({
    ...input,
    connector: "groot-zmq",
    replanSteps: 16,
    backboneDigest: `sha256:${"c".repeat(64)}`,
    randomness: { backend: "torch", initialSeed: 0, scope: "service" },
    profile: { ...recipe.benchmarkProfile, id: "gr00t-n15-robocasa365-input/1" },
  });
  expect(registrable(groot)).toBe(true);
  expect(
    resolveBinding(recipe.benchmarkProfile, groot.profile, recipe.observationMap),
  ).toBeTruthy();
  expect(() =>
    resolveBinding(recipe.benchmarkProfile, policyProfile, recipe.observationMap),
  ).toThrow();
});

function comparisonFixture(states?: string[]) {
  const samplePlan = plan(states);
  const job = BenchJob.parse({
    id: "synthetic-job",
    spec: {
      benchmark: "synthetic",
      tasks: ["synthetic:task"],
      samplePlan,
      methods: [
        { name: "p", agent: "policy", policyRef: "synthetic-policy", policySnapshot: policy() },
      ],
    },
    benchmarkSnapshot: {
      name: "synthetic",
      adapter: "harbor",
      path: "/synthetic-benchmark",
      createdAt: "2026-11-06",
      updatedAt: "2026-11-06",
    },
    resources: { "synthetic:task": { cpus: 2, memGB: 4, gpus: 0, timeoutMin: 10 } },
    state: "done",
    createdAt: "2026-11-06",
    endedAt: "2026-11-06",
  });
  const trials = samplePlan.items.map((item, i) =>
    Trial.parse({
      id: `synthetic-trial-${i}`,
      jobId: job.id,
      task: item.taskId,
      method: "p",
      sampleRef: item.sampleId,
      state: "done",
      solveRunId: null,
      verifyRunId: null,
      createdAt: job.createdAt,
      endedAt: job.endedAt,
      outcome: {
        execution: "succeeded",
        evaluation: "valid",
        score: i,
        maxScore: 1,
        cleanup: "done",
        issues: [],
      },
    }),
  );
  return { job, trials };
}

it.each([
  [
    "environment",
    (job: BenchJob) => {
      if (job.benchmarkSnapshot) job.benchmarkSnapshot.env.RENDERER = "other";
    },
  ],
  [
    "options",
    (job: BenchJob) => {
      job.spec.options.protocol = "other";
    },
  ],
  [
    "job timeout",
    (job: BenchJob) => {
      job.spec.timeoutMin = 20;
    },
  ],
  [
    "task timeout",
    (job: BenchJob) => {
      job.resources = {
        "synthetic:task": { ...job.resources?.["synthetic:task"], timeoutMin: 20 },
      };
    },
  ],
  ...(["cpus", "memGB", "gpus", "gpuMemGB"] as const).map(
    (field) =>
      [
        field,
        (job: BenchJob) => {
          job.resources = {
            "synthetic:task": { ...job.resources?.["synthetic:task"], [field]: 8 },
          };
        },
      ] as const,
  ),
  [
    "source",
    (job: BenchJob) => {
      job.source = { commit: "other", describe: null, dirty: false };
    },
  ],
  [
    "declared conditions",
    (job: BenchJob) => {
      job.capabilities = AdapterTasksResponse.parse({
        tasks: [],
        capabilities: {
          methods: ["policy"],
          scoreKind: "binary",
          rescore: "evidence",
          conditions: { Protocol: "other" },
        },
      }).capabilities;
    },
  ],
] as const)(
  "fingerprints %s and excludes mismatched conditions from paired statistics",
  (_label, change) => {
    const original = comparisonFixture();
    const other = structuredClone(original);
    other.job.id = "other-job";
    change(other.job);
    expect(planDigest(other.job)).not.toBe(planDigest(original.job));
    const comparison = compareJobs([original, other]);
    expect(comparison.stats.score?.pairedTasks).toBe(0);
    expect(
      Object.values(comparison.stats.score?.columns ?? {}).every((column) => column.diff === null),
    ).toBe(true);
  },
);

it("pairs common samples with equivalent effective budgets despite registration metadata", () => {
  const original = comparisonFixture();
  const other = structuredClone(original);
  other.job.id = "other-job";
  other.job.spec.timeoutMin = 10;
  other.job.resources = { "synthetic:task": { cpus: 2, memGB: 4, gpus: 0, timeoutMin: 99 } };
  if (!other.job.benchmarkSnapshot) throw new Error("missing synthetic snapshot");
  other.job.benchmarkSnapshot.updatedAt = "2026-11-07";
  other.job.benchmarkSnapshot.resources = "/synthetic-other-resources.json";
  expect(planDigest(other.job)).toBe(planDigest(original.job));
  other.job.spec.tasks.push("synthetic:unpaired-task");
  other.job.resources["synthetic:unpaired-task"] = { cpus: 32 };
  const comparison = compareJobs([original, other]);
  expect(comparison.stats.score?.pairedTasks).toBe(1);
  expect(Object.values(comparison.stats.score?.columns ?? {}).at(1)?.diff?.mean).toBe(0);
});

function revisionPair(states?: string[]) {
  const before = comparisonFixture();
  const after = comparisonFixture(states);
  after.job.id = "next";
  after.job.createdAt = "2026-11-07";
  const snapshot = after.job.spec.methods[0]?.policySnapshot;
  if (!snapshot) throw new Error("missing policy");
  snapshot.checkpointDigest = contentDigest("new checkpoint");
  for (const t of after.trials) t.jobId = after.job.id;
  const jobs = [before, after];
  const history = (frozen: boolean, metric?: string) => {
    const lines = methodLines(
      jobs.map(({ job, trials }) => ({ ...job, summary: summarize(["p"], trials, job.metrics) })),
      (id) => jobs.find(({ job }) => job.id === id)?.trials ?? [],
      ({ id }) =>
        frozen
          ? jobs
              .filter(({ job }) => job.id === id)
              .map(({ job, trials }) => buildReport(job, trials, "finished", 1, job.createdAt))
          : [],
      metric,
    );
    const result = lines[0]?.revisions[0]?.results[0];
    if (result?.job !== after.job.id) throw new Error("missing new revision");
    return result;
  };
  return { before, after, history, compare: () => compareJobs(jobs).stats };
}

it.each([
  { states: ["1", "0"], paired: 1 },
  { states: ["1", "2"], paired: 0 },
  { states: ["2", "3"], paired: 0 },
])("matches scored samples in both live and frozen history for $states", ({ states, paired }) => {
  const { compare, history } = revisionPair(states);
  expect(compare().score?.pairedTasks).toBe(paired);
  for (const frozen of [true, false]) {
    const result = history(frozen);
    expect(result.reportRevision).toBe(frozen ? 1 : null);
    expect(result.summary.metrics.score?.mean).toBe(50);
    expect(result.versus?.pairedTasks ?? 0).toBe(paired);
    if (!paired) expect(result.versus).toBeNull();
  }
});

it("keeps unpaired values when planned evidence has only legacy seed identities", () => {
  const { before, after, compare, history } = revisionPair();
  for (const { trials } of [before, after]) {
    trials.forEach((trial, i) => {
      Object.assign(trial, { sampleRef: undefined, seed: i + 1 });
    });
  }
  expect(compare().score?.pairedTasks).toBe(0);
  const result = history(true);
  expect(result.reportRevision).toBe(1);
  expect(result.summary.metrics.score?.mean).toBe(50);
  expect(result.versus).toBeNull();
});

it("requires the same batch conditions for configuration history as Compare", () => {
  const { before, after, compare, history } = revisionPair(["1", "0"]);
  before.job.spec.batchSize = after.job.spec.batchSize = 2;
  expect(compare().score?.pairedTasks).toBe(0);
  expect(history(true).versus).toBeNull();
  expect(history(false).versus).toBeNull();
});

it("pairs each metric only on the valid samples contributing its values", () => {
  const { before, after, compare, history } = revisionPair();
  const steps = MetricSpec.parse({ name: "steps", label: "Steps" });
  before.job.metrics = after.job.metrics = [steps];
  const first = before.trials[0]?.outcome;
  const second = after.trials[1]?.outcome;
  if (!first || !second) throw new Error("missing fixture outcomes");
  first.metrics = { steps: 0 };
  second.metrics = { steps: 100 };
  expect(compare().score?.pairedTasks).toBe(1);
  expect(compare().steps).toMatchObject({
    pairedTasks: 0,
    pairedTaskIds: [],
    columns: { "next/p": { all: { mean: 100 }, paired: null, diff: null } },
  });
  expect(history(false, "steps").versus).toBeNull();
  expect(history(true).versus?.pairedTasks).toBe(1);
  steps.primary = true;
  expect(history(true).versus).toBeNull();
  const other = after.trials[0]?.outcome;
  if (!other) throw new Error("missing fixture outcome");
  other.metrics = { steps: 10 };
  expect(compare().steps?.pairedTasks).toBe(0);
  expect(history(true).versus).toBeNull();
  second.metrics = {};
  expect(compare().steps?.columns["next/p"]?.diff?.mean).toBe(10);
  expect(history(true).versus?.diff?.mean).toBe(10);
  second.evaluation = "invalid";
  expect(compare().score?.pairedTasks).toBe(0);
  expect(compare().steps?.pairedTasks).toBe(1);
  expect(history(false, "score").versus).toBeNull();
  expect(history(true).versus?.pairedTasks).toBe(1);
});

it("reuses each job's batch partition across Compare metrics", () => {
  const original = comparisonFixture();
  original.job.spec.batchSize = 2;
  original.job.metrics = [MetricSpec.parse({ name: "steps", label: "Steps" })];
  for (const trial of original.trials) {
    if (trial.outcome) trial.outcome.metrics = { steps: 1 };
  }
  const other = structuredClone(original);
  other.job.id = "other-job";
  const split = vi.spyOn(batches, "splitBatches");

  const { stats } = compareJobs([original, other]);

  expect(stats.score?.pairedTaskIds).toEqual(["synthetic:task"]);
  expect(stats.steps?.pairedTaskIds).toEqual(["synthetic:task"]);
  expect(split).toHaveBeenCalledTimes(2);
  expect(split.mock.calls[0]?.[0]).toBe(original.job);
  expect(split.mock.calls[1]?.[0]).toBe(other.job);
});

describe("planned sample and explicit binding contracts", () => {
  it("retains required legacy seeds and rejects mixed identities and submission parameters", () => {
    expect(SampleIdentity.parse({ seed: 1 })).toEqual({ seed: 1 });
    expect(SampleIdentity.parse({ sampleRef: sample().sampleId })).not.toHaveProperty("seed");
    expect(SampleIdentity.safeParse({}).success).toBe(false);
    expect(SampleIdentity.safeParse({ seed: 1, sampleRef: sample().sampleId }).success).toBe(false);
    const input = {
      benchmark: "synthetic",
      methods: [{ name: "p", agent: "policy", policyRef: "synthetic-policy" }],
    };
    expect(BenchJobSpec.parse({ ...input, samplePlan: plan() }).seeds).toBeUndefined();
    expect(BenchJobSpec.safeParse({ ...input, samplePlan: plan(), seeds: 1 }).success).toBe(false);
    expect(Method.safeParse({ name: "p", agent: "policy" }).success).toBe(false);
    expect(isAgentMethod({ agent: "policy", policySnapshot: { kind: "calibration" } })).toBe(false);
    expect(isAgentMethod({ agent: "policy", policySnapshot: { kind: "model" } })).toBe(true);
  });

  it("checks content digests and duplicate samples, including initial-state identity", () => {
    const original = plan();
    expect(original.items[0]?.sampleId).not.toBe(original.items[1]?.sampleId);
    expect(() => checkSamplePlan({ ...original, digest: `sha256:${"d".repeat(64)}` })).toThrow(
      "digest mismatch",
    );
    const repeated = [sample(), sample()];
    expect(() =>
      checkSamplePlan({ version: 1, items: repeated, digest: contentDigest(repeated) }),
    ).toThrow("duplicate");
    const changed = structuredClone(original);
    if (changed.items[0]) changed.items[0].initialStateId = "9";
    expect(() => checkSamplePlan(changed)).toThrow("sampleId");
  });

  it("rejects missing mappings and frame/action mismatches instead of inferring them", () => {
    const mapping = reference.observationMap;
    const binding = resolveBinding(benchmarkProfile, policyProfile, mapping);
    expect(binding.digest).toMatch(/^sha256:/);
    expect(resolveBinding(benchmarkProfile, policyProfile, mapping)).toEqual(binding);
    expect(() => resolveBinding(benchmarkProfile, policyProfile, {})).toThrow("exactly");
    const changed = structuredClone(policyProfile);
    if (changed.observations.eef_position) changed.observations.eef_position.frame = "tool";
    expect(() => resolveBinding(benchmarkProfile, changed, mapping)).toThrow("semantics");
    expect(() =>
      resolveBinding(
        benchmarkProfile,
        { ...policyProfile, action: { ...policyProfile.action, unit: "metre" } },
        mapping,
      ),
    ).toThrow("action semantics");
  });

  it("resolves or rejects the same vector action orders in TypeScript and Python", () => {
    const order = ["x", "y", "z", "roll", "pitch", "yaw", "gripper"];
    const cases = [
      { action: policyProfile.action },
      { action: { ...policyProfile.action, order } },
      {
        action: { ...policyProfile.action, order: [...order, "terminate"] },
        issue: "action order length must match the action dimension",
      },
      {
        action: { ...policyProfile.action, order: [...order.slice(0, -1), "x"] },
        issue: "action order must not contain duplicate names",
      },
    ].map(({ action, issue }) => ({
      benchmark: { ...benchmarkProfile, action },
      policy: { ...policyProfile, action },
      issue,
    }));
    const sdk = fileURLToPath(new URL("../../../examples/sdk", import.meta.url));
    const output = execFileSync(
      "python3",
      [
        "-S",
        "-B",
        "-c",
        `
import json, sys
sys.path.insert(0, sys.argv[1])
from orbit_embodied import resolve_binding
request = json.load(sys.stdin)
outcomes = []
for case in request["cases"]:
    try:
        outcomes.append(resolve_binding(case["benchmark"], case["policy"], request["mapping"])["digest"])
    except ValueError as error:
        outcomes.append(str(error))
print(json.dumps(outcomes))
`,
        sdk,
      ],
      { encoding: "utf8", input: JSON.stringify({ cases, mapping: reference.observationMap }) },
    );
    expect(JSON.parse(output)).toEqual(
      cases.map(({ benchmark, policy, issue }) => {
        const resolve = () => resolveBinding(benchmark, policy, reference.observationMap);
        if (issue) {
          expect(resolve).toThrow(issue);
          return issue;
        }
        return resolve().digest;
      }),
    );
  });
});

it("checks connector requirements when a policy is registered", () => {
  const home = mkdtempSync(join(tmpdir(), "orbit-embodied-test-"));
  homes.push(home);
  const registry = new PolicyRegistry(join(home, "policies.json"));
  const base = policy();
  expect(() => registry.put({ ...base, connector: "policy-ws" })).toThrow(/execution horizon/);
  const native = { ...base, connector: "policy-ws", replanSteps: 4 } as const;
  expect(() => registry.put({ ...native, ioAdapter: "libero-native" })).toThrow(
    /observation fields/,
  );
  expect(() => registry.put({ ...base, connector: "openvla-ws" })).toThrow(/eight-step/);
  expect(() =>
    registry.put({ ...base, connector: "groot-zmq", replanSteps: 8, ioAdapter: "libero-native" }),
  ).toThrow(/torch random-stream declaration and backbone digest/);
  expect(registry.list()).toEqual([]);
  expect(registry.put(native).connector).toBe("policy-ws");
  const actionConversion = "lightnav-hssd-velocity/1" as const;
  expect(() => registry.put({ ...base, actionConversion })).toThrow(/requires the policy-ws/);
  expect(() => registry.put({ ...native, actionConversion })).toThrow(/HSSD-OV discrete action/);
  const action = {
    semantic: "discrete_navigation_action_id",
    shape: [1],
    order: ["action_id"],
    controller: "habitat-stretch-25cm-30deg-stop/1",
    frame: "agent",
    unit: "index",
    rotation: "30-deg-yaw",
    gripper: "none",
  };
  const profile = { ...native.profile, action };
  const lightNav = { ...native, actionConversion, replanSteps: 1, profile };
  for (const invalid of [
    { ...lightNav, replanSteps: 4 },
    { ...lightNav, profile: { ...profile, action: { ...action, shape: [7] } } },
    { ...lightNav, profile: { ...profile, action: { ...action, controller: "other" } } },
    { ...lightNav, profile: { ...profile, action: { ...action, frame: "world" } } },
  ])
    expect(() => registry.put(invalid)).toThrow(/HSSD-OV discrete action/);
  expect(registry.put(lightNav).actionConversion).toBe(actionConversion);
  expect(registry.get(lightNav.name)?.actionConversion).toBe(actionConversion);
  expect(registry.put(base).connector).toBe("openpi-ws");
});

it("preserves free-form task tags and enforces structured initial-state counts", () => {
  const spec = BenchJobSpec.parse({
    benchmark: "synthetic",
    tasks: ["synthetic:task"],
    methods: [{ name: "p", agent: "policy", policyRef: "synthetic-policy" }],
    samplePlan: plan(),
  });
  const info = AdapterTasksResponse.parse({
    tasks: [
      {
        id: "synthetic:task",
        title: null,
        supported: true,
        reason: null,
        tags: { initialStateCount: "procedural", initialStateCounts: "generated" },
      },
    ],
    capabilities: {
      methods: ["policy"],
      conditions: {},
      scoreKind: "binary",
      rescore: "evidence",
      embodied: {
        profile: reference.id,
        semanticProfile: benchmarkProfile,
        observationMap: reference.observationMap,
      },
    },
  });
  expect(() => checkPlanAgainstBenchmark(spec, info.tasks, info.capabilities)).not.toThrow();
  const typed = info.tasks.map((task) => ({ ...task, initialStates: { count: 1 } }));
  expect(() => checkPlanAgainstBenchmark(spec, typed, info.capabilities)).toThrow(
    /outside the declared range/,
  );
  const legacy = info.tasks.map((task) => ({
    ...task,
    tags: { initialStateCounts: '{"007":100,"7":1}' },
  }));
  expect(() => checkPlanAgainstBenchmark(spec, legacy, info.capabilities)).toThrow(
    /outside the declared range/,
  );
  const fallback = info.tasks.map((task) => ({
    ...task,
    tags: { initialStateCounts: '{"0007":5}', initialStateCount: "5" },
  }));
  expect(() => checkPlanAgainstBenchmark(spec, fallback, info.capabilities)).not.toThrow();
  const empty = fallback.map((task) => ({
    ...task,
    tags: { ...task.tags, initialStateCounts: "{}" },
  }));
  expect(() => checkPlanAgainstBenchmark(spec, empty, info.capabilities)).toThrow(
    /has no declared initial states/,
  );
  for (const seed of ["007", "9007199254740992"])
    expect(BenchInitialStates.safeParse({ countsBySeed: { [seed]: 1 } }).success).toBe(false);
  expect(
    BenchInitialStates.safeParse({ countsBySeed: { "0": 1, "9007199254740991": 2 } }).success,
  ).toBe(true);
});

it("waits for asynchronous TypeScript plan validators and propagates their errors", async () => {
  const request = AdapterRequest.parse({
    protocol: 1,
    op: "validate-plan",
    benchmark: { name: "fixture", path: "/fixture", config: {} },
    samplePlan: plan(),
  });
  const handlers: AdapterHandlers = {
    tasks: vi.fn(),
    solve: vi.fn(),
    verify: vi.fn(),
    score: vi.fn(),
    validatePlan: vi.fn().mockRejectedValue(new Error("native reset rejected")),
  };
  await expect(handle(handlers, request)).rejects.toThrow("native reset rejected");
  vi.mocked(handlers.validatePlan)?.mockResolvedValue(undefined);
  await expect(handle(handlers, request)).resolves.toEqual({ ok: true });
});

it.each([false, true, "batch-separate", "batch-shared"])(
  "freezes independent policies and bindings per job (execution mode: %s)",
  async (mode) => {
    const shared = mode === true || mode === "batch-shared";
    const batch = typeof mode === "string";
    const home = mkdtempSync(join(tmpdir(), "orbit-embodied-test-"));
    homes.push(home);
    const paths = orbitPaths({ ORBIT_HOME: home });
    ensureHome(paths);
    const store = new Store(paths.db);
    stores.push(store);
    const registry = new BenchmarkRegistry(paths.benchmarks);
    registry.put({ name: "synthetic", adapter: "manifest", path: home });
    const runs = new RunService({ store, paths, probe: vi.fn() });
    const bench = new BenchService({ store, paths, runs, registry, self: [process.execPath] });
    const definition = policy();
    if (shared)
      definition.service = { ...definition.service, role: undefined, gpusOf: "main", gpuMemGB: 24 };
    bench.policies.put(definition);
    expect(new PolicyRegistry(join(home, "policies.json")).list()).toHaveLength(1);
    vi.spyOn(AdapterClient.prototype, "tasks").mockResolvedValue(
      AdapterTasksResponse.parse({
        tasks: [
          {
            id: "synthetic:task",
            title: "Synthetic task",
            supported: true,
            reason: null,
            tags: {
              initialStateDigest: `sha256:${"a".repeat(64)}`,
              ...(batch ? { initialStateCounts: '{"7":2,"8":1}' } : { initialStateCount: "2" }),
            },
          },
        ],
        capabilities: {
          methods: ["policy"],
          conditions: {},
          scoreKind: "binary",
          rescore: "evidence",
          embodied: {
            profile: reference.id,
            semanticProfile: benchmarkProfile,
            observationMap: reference.observationMap,
            replanSteps: reference.parameters.replanSteps,
            batch: { maxEpisodes: 128 },
          },
        },
      }),
    );
    const solve = vi.spyOn(AdapterClient.prototype, "solve").mockResolvedValue({
      spec: {
        image: "synthetic-benchmark",
        command: ["true"],
        resources: { gpus: shared ? 1 : 0, ...(shared ? { gpuMemGB: 4 } : {}) },
      },
      issues: [],
    });
    const verify = vi.spyOn(AdapterClient.prototype, "verify").mockResolvedValue({
      spec: { image: "synthetic-verifier", command: ["true"] },
      issues: [],
    });
    vi.spyOn(AdapterClient.prototype, "score").mockResolvedValue({
      score: 1,
      maxScore: 1,
      invalid: false,
      issues: [],
    });
    const submit = recordQueuedRuns(runs, store);
    const mismatched = [sample("0", `sha256:${"f".repeat(64)}`)];
    await expect(
      bench.submit({
        benchmark: "synthetic",
        samplePlan: checkSamplePlan({
          version: 1,
          items: mismatched,
          digest: contentDigest(mismatched),
        }),
        methods: [{ name: "p", agent: "policy", policyRef: "synthetic-policy" }],
      }),
    ).rejects.toThrow("initial-state asset");
    const invalidPlans: [EpisodeSample[], string][] = [
      [[sample("2")], "initial-state index 2 is outside the declared range"],
      [
        [sample("0"), sample("00")],
        "initial-state index 00 for synthetic:task must use digits without leading zeros",
      ],
    ];
    if (batch) {
      invalidPlans.push(
        [[sample("1", undefined, 8)], "initial-state index 1 is outside the declared range"],
        [[sample("0", undefined, 9)], "environment seed 9 has no declared initial states"],
      );
    }
    for (const [items, error] of invalidPlans) {
      await expect(
        bench.submit({
          benchmark: "synthetic",
          samplePlan: { version: 1, items, digest: contentDigest(items) },
          ...(batch ? { batchSize: 2 } : {}),
          methods: [{ name: "p", agent: "policy", policyRef: "synthetic-policy" }],
        }),
      ).rejects.toThrow(error);
    }
    const wrongReplan = bench.policies.put({ ...definition, name: "wrong-replan", replanSteps: 4 });
    await expect(
      bench.submit({
        benchmark: "synthetic",
        samplePlan: plan(),
        methods: [{ name: "p", agent: "policy", policyRef: wrongReplan.name }],
      }),
    ).rejects.toThrow("policy replanSteps 4 differs from benchmark replanSteps 5");
    expect(solve).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    expect(store.listJobs()).toHaveLength(0);
    const job = await bench.submit({
      benchmark: "synthetic",
      samplePlan: plan(),
      ...(batch ? { batchSize: 2 } : {}),
      methods: [{ name: "p", agent: "policy", policyRef: "synthetic-policy" }],
    });
    await expect
      .poll(() => store.trials(job.id).filter((t) => t.state === "solving").length)
      .toBe(2);
    expect(job.spec.tasks).toEqual(["synthetic:task"]);
    const submitted = submit.mock.calls[0]?.[0];
    if (submitted && "requestId" in submitted) throw new Error("Internal trial unexpectedly keyed");

    if (batch) {
      const trials = store.trials(job.id);
      expect(solve).toHaveBeenCalledTimes(1);
      expect(new Set(trials.map((trial) => trial.solveRunId)).size).toBe(1);
      expect(store.trialsByRun(trials[0]?.solveRunId ?? "", "solve")).toHaveLength(2);
      expect(() => store.trialByRun(trials[0]?.solveRunId ?? "")).toThrow("multiple trials");
      expect(solve.mock.calls[0]?.[1]?.plan.members.map((member) => member.sampleRef)).toEqual(
        plan().items.map((sample) => sample.sampleId),
      );
      expect(submitted?.params?.batchDigest).toBe(trials[0]?.batch?.plan.digest);
    }
    const changedRuntime = structuredClone(job);
    const frozenPolicy = changedRuntime.spec.methods[0]?.policySnapshot;
    if (!frozenPolicy) throw new Error("missing policy snapshot");
    frozenPolicy.service.image = `synthetic-model@sha256:${"f".repeat(64)}`;
    expect(planDigest(changedRuntime)).not.toBe(planDigest(job));
    const changedBinding = structuredClone(job);
    if (!changedBinding.resolvedBindings?.p) throw new Error("missing resolved binding");
    changedBinding.resolvedBindings.p.digest = `sha256:${"f".repeat(64)}`;
    expect(planDigest(changedBinding)).not.toBe(planDigest(job));
    expect(store.trials(job.id).every((t) => !Object.hasOwn(t, "seed"))).toBe(true);
    expect(solve.mock.calls[0]?.[0].binding).toEqual(job.resolvedBindings?.p);
    expect(submitted?.services?.[0]).toMatchObject({
      name: "policy",
      ...(shared ? { gpusOf: "main" } : { role: "policy" }),
      gpus: 0,
    });
    if (shared) expect(submitted?.services?.[0]?.role).toBeUndefined();
    if (shared) {
      const spec = RunSpec.parse(submit.mock.calls[0]?.[0]);
      expect(roleRequests(spec)[0]).toMatchObject({ gpus: 1, gpuMemGB: 28 });
    }
    expect(submitted?.tags?.execution_trial).toBe(store.trials(job.id)[0]?.id);
    bench.policies.remove("synthetic-policy");
    expect(store.getJob(job.id)?.spec.methods[0]?.policySnapshot?.checkpointDigest).toBe(
      policy().checkpointDigest,
    );
    function finish(id: string | null) {
      if (!id) throw new Error("missing synthetic run");
      const run = store.getRun(id);
      if (!run) throw new Error("missing synthetic run record");
      const complete = {
        ...run,
        state: "succeeded" as const,
        cleanup: "done" as const,
        exitCode: 0,
        startedAt: job.createdAt,
        endedAt: new Date().toISOString(),
      };
      store.putRun(complete);
      runs.emit("change", { run: complete });
    }
    for (const runId of new Set(store.trials(job.id).map((trial) => trial.solveRunId)))
      finish(runId);
    await expect.poll(() => verify.mock.calls.length).toBe(2);
    await expect
      .poll(() => store.trials(job.id).filter((t) => t.state === "verifying").length)
      .toBe(2);
    expect(
      submit.mock.calls
        .slice(batch ? 1 : 2)
        .every(([spec]) => !("requestId" in spec) && !spec.services?.length),
    ).toBe(true);
    for (const trial of store.trials(job.id)) finish(trial.verifyRunId);
    await expect.poll(() => store.getJob(job.id)?.state).toBe("done");
    const before = store.trials(job.id);
    const first = before[0];
    if (!first) throw new Error("missing planned trial");
    bench.rescore(job.id, { trials: [first.id] });
    await expect.poll(() => verify.mock.calls.length).toBe(3);
    const rescored = store.trials(job.id).find((t) => t.id === first.id);
    finish(rescored?.verifyRunId ?? null);
    await expect
      .poll(() => store.trials(job.id).find((t) => t.id === first.id)?.state)
      .toBe("done");
    expect(solve).toHaveBeenCalledTimes(batch ? 1 : 2);
    expect(store.trials(job.id)[1]).toEqual(before[1]);
    expect(store.trials(job.id)[0]?.history).toHaveLength(1);
    const report = buildReport(
      store.getJob(job.id) ?? job,
      store.trials(job.id),
      "rescore",
      1,
      new Date().toISOString(),
    );
    expect(report.methods[0]?.entries.map((entry) => entry.sample).sort()).toEqual(
      plan()
        .items.map((item) => item.sampleId)
        .sort(),
    );
    expect(report.aggregator).toBe("orbit-report/2");
    const alternate = [sample("9")];
    const alternatePlan = checkSamplePlan({
      version: 1,
      items: alternate,
      digest: contentDigest(alternate),
    });
    const otherJob = BenchJob.parse({
      ...job,
      id: "synthetic-other",
      spec: { ...job.spec, seeds: undefined, samplePlan: alternatePlan },
    });
    const otherTrials = [
      Trial.parse({
        ...before[0],
        id: "synthetic-other.1",
        jobId: otherJob.id,
        sampleRef: alternate[0]?.sampleId,
      }),
    ];
    const comparison = compareJobs([
      { job, trials: store.trials(job.id) },
      { job: otherJob, trials: otherTrials },
    ]);
    expect(comparison.stats.score?.pairedTasks).toBe(0);
    expect(
      Object.values(comparison.stats.score?.columns ?? {}).every((column) => column.diff === null),
    ).toBe(true);

    expect(
      AdapterRequest.safeParse({
        protocol: 1,
        op: "solve",
        benchmark: { name: "x", path: home, config: {} },
        trial: { ...solve.mock.calls[0]?.[0], seed: 1 },
      }).success,
    ).toBe(false);

    // Simulate legacy evidence with no execution_trial, then adopt it twice and rescore.
    const sourceTrial = store.trials(job.id)[0];
    if (!sourceTrial?.solveRunId) throw new Error("missing source solve");
    const sourceRun = store.getRun(sourceTrial.solveRunId);
    if (!sourceRun) throw new Error("missing source Run");
    delete sourceRun.spec.tags.execution_trial;
    store.putRun(sourceRun);
    let sourceJob = store.getJob(job.id) ?? job;
    for (const id of ["synthetic-merge-one", "synthetic-merge-two"]) {
      const target = { ...structuredClone(sourceJob), id };
      store.putJob(target);
      for (const [i, trial] of store.trials(sourceJob.id).entries()) {
        store.putTrial(
          Trial.parse({
            ...trial,
            id: `${id}.${i}`,
            jobId: id,
            outcome: null,
            solveRunId: null,
            verifyRunId: null,
            history: [],
            state: "done",
          }),
        );
      }
      const preview = await bench.consolidate(id, { sources: [sourceJob.id] });
      await bench.consolidate(id, {
        sources: [sourceJob.id],
        dryRun: false,
        expect: preview.digest,
      });
      sourceJob = store.getJob(id) ?? target;
      expect(store.getRun(sourceRun.id)?.spec.tags.execution_trial).toBe(sourceTrial.id);
    }
    const adopted = store.trials(sourceJob.id).find((trial) => trial.solveRunId === sourceRun.id);
    if (!adopted) throw new Error("missing adopted trial");
    bench.rescore(sourceJob.id, { trials: [adopted.id] });
    await expect.poll(() => verify.mock.calls.length).toBe(4);
    expect(verify.mock.calls.at(-1)?.[1]?.run.spec.tags).toMatchObject({
      ...(!batch ? { trial: adopted.id } : { batch_size: "2" }),
      execution_trial: sourceTrial.id,
    });
    finish(store.getTrial(adopted.id)?.verifyRunId ?? null);
    await expect.poll(() => store.getTrial(adopted.id)?.outcome?.evaluation).toBe("valid");
    expect(solve).toHaveBeenCalledTimes(batch ? 1 : 2);
  },
);
