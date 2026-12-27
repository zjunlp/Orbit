// The Web's Agents, compatibility and Methods views (design §5), built from the store and the
// Agent registry. Pure functions over what the service hands in; nothing here writes state.
import { isDeepStrictEqual } from "node:util";
import {
  type AgentCapabilities,
  type AgentCatalogEntry,
  type AgentDefinition,
  type AgentInfo,
  type AgentUsageJob,
  type AuthProfile,
  type BenchCapabilities,
  type BenchCatalogJob,
  type BenchCompatibility,
  type BenchJob,
  type Benchmark,
  type BenchReport,
  type BenchTask,
  type CompatibilityCell,
  capabilityAllows,
  type ExternalMethodEntry,
  isAgentMethod,
  isCliMethod,
  type MethodLine,
  type MethodRevision,
  type MethodRevisionEntry,
  type MethodSummary,
  type Run,
  type Trial,
} from "../contracts/index.ts";
import { pairedDiff, primaryMetric, resolveMetrics, taskMeans } from "../contracts/metrics.ts";
import { methodBasis, revisionOf } from "../harness/revision.ts";
import { stableDigest } from "../lib/content-digest.ts";
import { registrationEvidence } from "./catalog.ts";
import type { Listing } from "./library/index.ts";
import { executionCapabilities } from "./library/registry.ts";
import {
  contentCondition,
  isValid,
  matchingSamples,
  metricSamples,
  planDigest,
  plannedSampleTasks,
  tasksWithMatchingConditions,
} from "./summary.ts";

export type JobWithSummary = BenchJob & { summary: MethodSummary[] };
type AgentJob = AgentUsageJob & { summary: MethodSummary[] };
type Cap = keyof AgentCapabilities;

/** Why an Agent cannot take a benchmark with these requirements (core of submission checks), or null. */
export function agentBlocker(
  def: AgentDefinition,
  methods: readonly string[] | undefined,
  requires: readonly Cap[],
  solveBackend?: BenchCapabilities["solveBackend"],
): string | null {
  if (methods && !capabilityAllows(methods, def.name))
    return `the benchmark does not admit ${def.name}`;
  // Process Runs have no container to install an Agent into (executor/process/backend.ts).
  if (solveBackend === "process" && def.install.kind !== "host")
    return `${def.name} is installed inside a container, but this benchmark's solve Runs are process Runs, which need an Agent mounted from the host`;
  if (
    (requires.includes("mcp") || (requires.includes("gui") && def.capabilities.gui)) &&
    def.command.mcp.kind === "none"
  )
    return `this benchmark requires MCP tool wiring, but ${def.name} has no MCP wiring`;
  const lacking = requires.filter((k) => !def.capabilities[k]);
  if (lacking.length)
    return `this benchmark needs Agent capabilities ${lacking.join(", ")}, which ${def.name} does not declare`;
  if (requires.includes("multiTurn") && !wired(def, "multiTurn"))
    return `this benchmark needs multiTurn, but ${def.name} has no resume command`;
  return null;
}

/** Whether Orbit can deliver a capability to the Agent in a container. */
export function wired(def: AgentDefinition, cap: Cap): boolean {
  if (!def.capabilities[cap]) return false;
  if (cap === "mcp" || cap === "gui") return def.command.mcp.kind !== "none";
  if (cap === "multiTurn") return Boolean(def.command.resume?.length);
  return true;
}

interface Usage {
  jobs: number;
  trials: number;
  valid: number;
  benchmarks: Set<string>;
  lastAt: string | null;
  /** The newest job with a valid trial, and the capabilities its benchmark required. */
  evidenceJob: AgentJob | null;
  evidenced: Set<Cap>;
}

function usageByAgent(jobs: AgentJob[]): Map<string, Usage> {
  const out = new Map<string, Usage>();
  for (const j of jobs) {
    if (j.spec.calibration) continue;
    const counted = new Set<string>();
    for (const m of j.spec.methods) {
      if (!isCliMethod(m)) continue;
      const s = j.summary.find((x) => x.method === m.name);
      const u = out.get(m.agent) ?? {
        jobs: 0,
        trials: 0,
        valid: 0,
        benchmarks: new Set<string>(),
        lastAt: null,
        evidenceJob: null,
        evidenced: new Set<Cap>(),
      };
      if (!counted.has(m.agent)) {
        u.jobs++;
        counted.add(m.agent);
      }
      u.trials += s?.trials ?? 0;
      u.valid += s?.valid ?? 0;
      u.benchmarks.add(j.spec.benchmark);
      if (!u.lastAt || j.createdAt > u.lastAt) u.lastAt = j.createdAt;
      if ((s?.valid ?? 0) > 0) {
        if (!u.evidenceJob || j.createdAt > u.evidenceJob.createdAt) u.evidenceJob = j;
        u.evidenced.add("oneShot");
        for (const r of j.capabilities?.requires ?? []) u.evidenced.add(r);
      }
      out.set(m.agent, u);
    }
  }
  return out;
}

/** Only tests submitted for the current profile can serve as evidence. */
export function authTests(runs: Run[], profiles: AuthProfile[], passed: (r: Run) => boolean) {
  const updated = new Map(profiles.map((p) => [p.name, p.updatedAt]));
  const out = new Map<string, { ok: boolean; at: string; run: string }>();
  for (const r of runs) {
    const name = r.spec.tags.auth;
    if (!name || !r.endedAt) continue;
    const since = updated.get(name);
    if (!since || r.createdAt < since) continue;
    const prev = out.get(name);
    if (prev && prev.at >= r.endedAt) continue;
    out.set(name, { ok: passed(r), at: r.endedAt, run: r.id });
  }
  return out;
}

export function agentCatalog(
  infos: AgentInfo[],
  jobs: AgentJob[],
  profiles: AuthProfile[],
  tests: Map<string, { ok: boolean; at: string; run: string }>,
  /** A valid trial id of a job and method, for the evidence link. */
  validTrial: (job: string, methods: string[]) => Pick<Trial, "id" | "endedAt"> | null,
): { agents: AgentCatalogEntry[]; external: ExternalMethodEntry[] } {
  const usage = usageByAgent(jobs);
  const agents = infos.map((info): AgentCatalogEntry => {
    const def = info.definition;
    const u = usage.get(def.name);
    const own = profiles.filter((p) => p.harness === def.name);
    const state = (cap: Cap) => ({
      declared: def.capabilities[cap],
      wired: wired(def, cap),
      evidence: Boolean(u?.evidenced.has(cap)),
    });
    const job = u?.evidenceJob;
    const trial = job
      ? validTrial(
          job.id,
          job.spec.methods.filter((m) => m.agent === def.name).map((m) => m.name),
        )
      : null;
    const test = own
      .map((p) => tests.get(p.name))
      .filter((t) => t?.ok)
      .sort((a, b) => ((a?.at ?? "") < (b?.at ?? "") ? 1 : -1))[0];
    const evidence =
      trial && job
        ? {
            kind: "trial" as const,
            at: trial.endedAt ?? job.createdAt,
            ref: trial.id,
            job: job.id,
            benchmark: job.spec.benchmark,
          }
        : test
          ? { kind: "auth-test" as const, at: test.at, ref: test.run, detail: "the model replied" }
          : null;
    return {
      definition: def,
      available: info.available,
      detail: info.detail,
      version: info.version,
      capabilities: {
        oneShot: state("oneShot"),
        multiTurn: state("multiTurn"),
        mcp: state("mcp"),
        gui: state("gui"),
      },
      profiles: own.map((p) => ({ name: p.name, kind: p.kind, test: tests.get(p.name) ?? null })),
      evidence,
      usage: {
        jobs: u?.jobs ?? 0,
        trials: u?.trials ?? 0,
        valid: u?.valid ?? 0,
        benchmarks: [...(u?.benchmarks ?? [])].sort(),
        lastAt: u?.lastAt ?? null,
      },
    };
  });
  const ext = new Map<string, ExternalMethodEntry>();
  for (const j of jobs) {
    if (j.spec.calibration) continue;
    const counted = new Set<string>();
    for (const m of j.spec.methods) {
      if (m.agent !== "external" || !m.entrypoint || counted.has(m.entrypoint)) continue;
      counted.add(m.entrypoint);
      const e = ext.get(m.entrypoint) ?? {
        entrypoint: m.entrypoint,
        benchmarks: [],
        jobs: 0,
        lastAt: j.createdAt,
      };
      e.jobs++;
      if (!e.benchmarks.includes(j.spec.benchmark)) e.benchmarks.push(j.spec.benchmark);
      if (j.createdAt > e.lastAt) e.lastAt = j.createdAt;
      ext.set(m.entrypoint, e);
    }
  }
  return { agents, external: [...ext.values()].sort((a, b) => (a.lastAt < b.lastAt ? 1 : -1)) };
}

export function taskMethodBlocker(task: BenchTask, agent: string): string | null {
  const limit = task.methodLimit;
  return limit && !capabilityAllows(limit.methods, agent)
    ? limit.reason || `task does not support ${agent}`
    : null;
}

/** Declared admission and existence of a compatible profile; not model connectivity. */
export function agentCompatibility(
  def: AgentDefinition,
  caps: BenchCapabilities | null | undefined,
  profiles: AuthProfile[],
  tasks?: readonly BenchTask[],
): CompatibilityCell {
  if (!caps) return { state: "unknown", reason: "benchmark capabilities are not available" };
  const reason = agentBlocker(def, caps.methods, caps.requires, caps.solveBackend);
  if (reason) return { state: "blocked", reason };
  const coverage: Pick<CompatibilityCell, "eligibleTasks" | "totalTasks"> = {};
  if (tasks) {
    let eligible = 0;
    let firstReason: string | null = null;
    for (const task of tasks) {
      if (!task.supported) continue;
      const blocker = taskMethodBlocker(task, def.name);
      if (blocker) firstReason ??= blocker;
      else eligible++;
    }
    coverage.eligibleTasks = eligible;
    coverage.totalTasks = tasks.length;
    if (!eligible)
      return { ...coverage, state: "blocked", reason: firstReason ?? "no supported tasks" };
  }
  if (!profiles.some((p) => p.harness === def.name && def.auth.kinds.includes(p.kind)))
    return {
      ...coverage,
      state: "needs-auth",
      reason: `no compatible auth profile for ${def.name}`,
    };
  return { ...coverage, state: "allowed" };
}

/** Agent × benchmark: what a submission would say, and what already ran. */
export function compatibility(
  defs: AgentDefinition[],
  entries: { benchmark: Benchmark; listing: Listing }[],
  jobs: (BenchCatalogJob & { summary: MethodSummary[] })[],
  profiles: AuthProfile[],
): BenchCompatibility {
  const byBenchmark = Map.groupBy(jobs, (j) => j.spec.benchmark);
  const rows = entries.map(({ benchmark, listing }) => {
    const own = byBenchmark.get(benchmark.name) ?? [];
    const { matching, capabilities } = registrationEvidence(benchmark, listing, own);
    const usage = usageByAgent(matching);
    const cells: Record<string, CompatibilityCell> = {};
    for (const def of defs) {
      const history = usage.get(def.name);
      const evidence = history?.evidenceJob
        ? { valid: history.valid, trials: history.trials, job: history.evidenceJob.id }
        : {};
      const cell = agentCompatibility(def, capabilities, profiles, listing.data?.tasks);
      cells[def.name] = {
        ...evidence,
        ...cell,
        ...(cell.state === "allowed" && history?.evidenceJob ? { state: "ran" as const } : {}),
      };
    }
    return { benchmark: benchmark.name, cells };
  });
  return { agents: defs.map((d) => d.name), rows };
}

/** A job's revision of a method: recorded at submission, else computed from what the job kept. */
export function jobRevision(
  j: { spec: Pick<BenchJob["spec"], "methods">; revisions: BenchJob["revisions"] },
  method: string,
): MethodRevision | null {
  const recorded = j.revisions[method];
  if (recorded) return recorded;
  const m = j.spec.methods.find((x) => x.name === method);
  if (!m || !isAgentMethod(m)) return null;
  return revisionOf(methodBasis(m, { authKind: null, cliVersion: null, bundleDigest: null }), true);
}

/** Source and scoring conditions must match before a method change can be compared. */
export function comparisonCondition(j: BenchJob): string {
  const b = j.benchmarkSnapshot;
  return stableDigest({
    benchmark: j.spec.benchmark,
    ...contentCondition(j),
    source: j.source ?? null,
    // A dirty flag has no content digest, so different dirty checkouts cannot be equated.
    dirtyJob: j.source?.dirty ? j.id : null,
    benchmarkSettings: b
      ? {
          adapter: b.adapter,
          path: b.path,
          config: b.config,
          env: b.env,
          passEnv: b.passEnv,
        }
      : null,
    capabilities: executionCapabilities(j.capabilities) ?? null,
    options: j.spec.options,
    seeds: j.spec.seeds,
    timeoutMin: j.spec.timeoutMin,
    metrics: resolveMetrics(j.metrics),
    official: j.official ?? null,
  });
}

function exactIdentity(rev: MethodRevision) {
  return rev.identity?.exact ? rev.identity.digest : undefined;
}

// A named parent can compare across methods, even within a single revision.
function needsComparison(group: { job: BenchJob }[]) {
  if (group.length < 2) return false;
  const revisions = new Map<string, string>();
  for (const { job } of group) {
    for (const method of job.spec.methods) {
      const { name } = method;
      const lineage = job.spec.lineage[name];
      if (lineage?.parent || lineage?.parentRef) return true;
      const rev = job.revisions[name];
      if (!rev) {
        if (isAgentMethod(method)) return true;
        continue;
      }
      const key = exactIdentity(rev) ?? rev.revision;
      const previous = revisions.get(name);
      if (previous && previous !== key) return true;
      revisions.set(name, key);
    }
  }
  return false;
}

/** Method revisions and comparable results, preferring immutable report evidence when available. */
export function methodLines(
  jobs: JobWithSummary[],
  trialsOf: (job: string) => Trial[],
  reportsOf: (job: BenchJob) => BenchReport[] = () => [],
  selectedMetric?: string,
): MethodLine[] {
  const lines = new Map<string, Map<string, MethodRevisionEntry>>();
  const agents = new Map<string, Set<string>>();
  const records = new Map<
    string,
    {
      tasks: Set<string>;
      means: ReturnType<typeof taskMeans>;
      job: BenchJob;
      samples: ReturnType<typeof metricSamples>;
    }
  >();
  const ordered = jobs
    .filter((job) => !job.spec.calibration)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .map((job) => ({ job, condition: comparisonCondition(job) }));
  const byCondition = Map.groupBy(ordered, (entry) => entry.condition);
  const comparisons = new Set<string>();
  for (const [condition, group] of byCondition) {
    if (needsComparison(group)) comparisons.add(condition);
  }
  for (const { job: j, condition } of ordered) {
    const metrics = resolveMetrics(j.metrics);
    const metric = metrics.find((m) => m.name === selectedMetric) ?? primaryMetric(metrics);
    const report = reportsOf(j)
      .filter((r) => r.metric === metric.name && r.planDigest === planDigest(j))
      .at(-1);
    const comparable = comparisons.has(condition);
    const planned = comparable ? plannedSampleTasks(j) : undefined;
    let validByMethod: Map<string, Trial[]> | undefined;
    const taskGroup = (tasks: Set<string>) => ({
      tasks,
      taskSet: j.taskSet ?? stableDigest([...tasks].sort()),
    });
    let liveTasks: ReturnType<typeof taskGroup> | undefined;
    for (const m of j.spec.methods) {
      const rev = jobRevision(j, m.name);
      const live = j.summary.find((s) => s.method === m.name);
      if (!rev || !live) continue;
      const saved = report?.methods.find((r) => r.method === m.name);
      const summary: MethodSummary = saved
        ? {
            method: m.name,
            trials: saved.planned,
            valid: saved.valid,
            invalid: saved.invalid,
            unknown: saved.unknown,
            pending: saved.planned - saved.completed,
            metrics: { [metric.name]: saved.orbit },
            ...(saved.official ? { official: saved.official } : {}),
          }
        : live;
      const group = saved
        ? taskGroup(new Set(saved.entries.map((e) => e.task)))
        : (liveTasks ?? taskGroup(new Set(j.spec.tasks)));
      if (!saved) liveTasks = group;
      const { tasks, taskSet } = group;
      if (comparable) {
        if (!saved && live.valid && !validByMethod)
          validByMethod = Map.groupBy(trialsOf(j.id).filter(isValid), (t) => t.method);
        const valid = validByMethod?.get(m.name) ?? [];
        const entries = saved?.entries ?? valid;
        records.set(`${j.id}/${m.name}`, {
          tasks,
          means: taskMeans(entries, metric.name),
          job: j,
          samples: metricSamples(planned, entries, metric.name),
        });
      }
      const line = lines.get(m.name) ?? new Map<string, MethodRevisionEntry>();
      const identity = exactIdentity(rev);
      const key = identity ?? rev.revision;
      const entry = line.get(key) ?? {
        identity,
        revision: rev.revision,
        basis: rev.basis,
        approximate: rev.approximate,
        lineage: j.spec.lineage[m.name] ?? null,
        firstAt: j.createdAt,
        results: [],
      };
      if (!entry.lineage && j.spec.lineage[m.name]) entry.lineage = j.spec.lineage[m.name] ?? null;
      entry.results.push({
        lineage: j.spec.lineage[m.name] ?? null,
        benchmark: j.spec.benchmark,
        job: j.id,
        method: m.name,
        at: j.createdAt,
        tasks: tasks.size,
        taskSet,
        condition,
        metric,
        metrics,
        reportRevision: saved && report ? report.revision : null,
        summary,
        versus: null,
      });
      line.set(key, entry);
      lines.set(m.name, line);
      agents.set(m.name, (agents.get(m.name) ?? new Set()).add(m.agent));
    }
  }
  const history = [...lines.values()]
    .flatMap((revs) => [...revs.values()].flatMap((x) => x.results.map((res) => ({ x, res }))))
    .sort((a, b) => b.res.at.localeCompare(a.res.at));
  const byMethod = Map.groupBy(history, ({ res }) => res.method);
  const byRevision = Map.groupBy(history, ({ x }) => x.revision);
  const byJob = Map.groupBy(history, ({ res }) => res.job);
  return [...lines].map(([name, revs]) => {
    const list = [...revs.values()];
    const otherRevisions = list.length > 1 ? byMethod.get(name) : undefined;
    for (const entry of list) {
      for (const r of entry.results) {
        const { parent, parentRef } = r.lineage ?? {};
        const candidates = parentRef
          ? byJob.get(parentRef.job)
          : parent
            ? byRevision.get(parent)
            : otherRevisions;
        const current = records.get(`${r.job}/${r.method}`);
        if (!current) continue;
        for (const { x, res } of candidates ?? []) {
          if (parentRef && (x.identity !== parentRef.identity || res.method !== parentRef.method))
            continue;
          if (!parentRef && !parent && x === entry) continue;
          if (res.benchmark !== r.benchmark || res.condition !== r.condition || res.at >= r.at)
            continue;
          const previous = records.get(`${res.job}/${res.method}`);
          if (!previous) continue;
          const shared = [...current.tasks].filter((task) => previous.tasks.has(task));
          const matched = shared.filter((task) =>
            matchingSamples(task, [previous.samples, current.samples]),
          );
          if (!matched.length) continue;
          const pair = [previous.job, current.job];
          const planned = pair.some((job) => job.spec.samplePlan);
          const eligible = planned ? tasksWithMatchingConditions(pair, matched) : new Set(matched);
          if (
            !planned &&
            pair.some((job) => job.resources || job.spec.taskPrompts) &&
            shared.some(
              (task) =>
                !isDeepStrictEqual(
                  current.job.resources?.[task] ?? {},
                  previous.job.resources?.[task] ?? {},
                ) ||
                !isDeepStrictEqual(
                  current.job.spec.taskPrompts?.[task],
                  previous.job.spec.taskPrompts?.[task],
                ),
            )
          )
            continue;
          const diff = pairedDiff(previous.means, current.means, eligible);
          if (!diff) continue;
          r.versus = {
            revision: x.revision,
            job: res.job,
            method: res.method,
            pairedTasks: diff.tasks,
            diff,
            subset:
              current.tasks.size < previous.tasks.size &&
              [...current.tasks].every((t) => previous.tasks.has(t)),
          };
          break;
        }
      }
    }
    return {
      name,
      agents: [...(agents.get(name) ?? [])].sort(),
      revisions: list.sort((a, b) => b.firstAt.localeCompare(a.firstAt)),
    };
  });
}
