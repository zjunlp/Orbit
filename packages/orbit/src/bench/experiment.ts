// Experiment config export (`orbit bench export-config`): the benchmark, dataset versions, tasks,
// methods and Agent releases of finished or running evaluations, with a resubmission that reruns
// them. Everything comes from what the job froze at submission; credentials never appear.
import {
  type BenchJob,
  type BenchJobDetail,
  BenchJobSubmission,
  type Benchmark,
  type Dataset,
  ExperimentConfig,
  type ExperimentDataset,
  type ExperimentJob,
  type ExperimentMethod,
  isCliMethod,
  type Trial,
} from "../contracts/index.ts";
import { shellQuote } from "../contracts/naming.ts";
import { HOST_PACKAGES, releaseOf } from "../harness/versions.ts";
import { jobRevision } from "./hub.ts";
import { supportedBenchmarks } from "./library/benchmarks/index.ts";

const within = (path: string, root: string) => path === root || path.startsWith(`${root}/`);

/** Named datasets the registration points into (longest match per path). */
export function datasetsOf(b: Benchmark, datasets: Dataset[]): ExperimentDataset[] {
  const refs: [string, string][] = [
    ["path", b.path],
    ...Object.entries(b.config)
      .filter(([, v]) => v.startsWith("/"))
      .map(([k, v]): [string, string] => [`config.${k}`, v]),
    ...(b.resources ? [["resources", b.resources] as [string, string]] : []),
  ];
  const found = new Map<string, ExperimentDataset>();
  for (const [field, path] of refs) {
    // Only paths inside a dataset (or one of its resources) establish a link.
    let d: Dataset | undefined;
    let longest = -1;
    for (const candidate of datasets) {
      const roots = [
        candidate.path,
        ...Object.values(candidate.source?.resources ?? {}).map((r) => r.path),
      ];
      for (const root of roots) {
        if (root.length > longest && within(path, root)) {
          d = candidate;
          longest = root.length;
        }
      }
    }
    if (!d) continue;
    const entry = found.get(d.name) ?? {
      name: d.name,
      path: d.path,
      ...(d.version ? { version: d.version } : {}),
      ...(d.source ? { source: (({ run: _run, ...rest }) => rest)(d.source) } : {}),
      usedBy: [],
    };
    entry.usedBy.push(field);
    found.set(d.name, entry);
  }
  return [...found.values()];
}

function methodsOf(job: BenchJob, warnings: string[]): ExperimentMethod[] {
  return job.spec.methods.map((m) => {
    const rev = jobRevision(job, m.name);
    const cli = isCliMethod(m);
    const cliVersion = rev?.basis.cliVersion ?? null;
    const agentVersion = m.agentVersion ?? (cli ? releaseOf(cliVersion) : null);
    if (cli && !agentVersion)
      warnings.push(
        `${m.name}: the ${m.agent} release is unknown (it installed in the run without a pin); a rerun may use a different release.`,
      );
    if (cli && m.model === undefined && rev?.basis.model?.trim())
      warnings.push(
        `Method ${m.name} used auth profile ${m.auth} with default model ${rev.basis.model}. Changing the profile can change the model on rerun. Use --strict to require the original identity.`,
      );
    if (rev?.identity && !rev.identity.exact)
      warnings.push(`${m.name}: identity is not exact (${rev.identity.inexact.join("; ")}).`);
    return {
      name: m.name,
      agent: m.agent,
      kind: cli ? "agent" : m.agent === "external" || m.agent === "policy" ? m.agent : "control",
      agentVersion,
      pinned: Boolean(m.agentVersion),
      cliVersion,
      model: rev?.basis.model ?? m.model ?? null,
      effort: m.effort ?? null,
      auth: m.auth ?? null,
      authKind: rev?.basis.authKind ?? null,
      bundleDigest: rev?.basis.bundleDigest ?? null,
      revision: rev?.revision ?? null,
      identity: rev?.identity
        ? {
            digest: rev.identity.digest,
            exact: rev.identity.exact,
            inexact: rev.identity.inexact,
          }
        : null,
      ...(job.spec.lineage[m.name] ? { lineage: job.spec.lineage[m.name] } : {}),
    };
  });
}

/** The same tasks, sample plan, settings and Agent releases, guarded by the benchmark content. */
function rerunOf(job: BenchJob, methods: ExperimentMethod[], tasks: string[]) {
  const s = job.spec;
  return BenchJobSubmission.parse({
    ...(s.name ? { name: s.name } : {}),
    ...(s.workload ? { workload: s.workload } : {}),
    ...(s.calibration ? { calibration: s.calibration } : {}),
    benchmark: s.benchmark,
    tasks,
    methods: s.methods.map(({ policySnapshot: _snapshot, ...m }) => {
      const version = methods.find((x) => x.name === m.name)?.agentVersion;
      // An observed --version is only a usable selector for supported host packages.
      return isCliMethod(m) && version && Object.hasOwn(HOST_PACKAGES, m.agent)
        ? { ...m, agentVersion: version }
        : m;
    }),
    ...(s.taskPrompts ? { taskPrompts: s.taskPrompts } : {}),
    options: s.options,
    ...(s.checkpoint ? { checkpoint: s.checkpoint } : {}),
    ...(s.timeoutMin ? { timeoutMin: s.timeoutMin } : {}),
    ...(s.samplePlan
      ? { samplePlan: s.samplePlan, ...(s.batchSize ? { batchSize: s.batchSize } : {}) }
      : { seeds: s.seeds }),
    ...(job.benchmarkDigest ? { expectedBenchmarkDigest: job.benchmarkDigest } : {}),
    ...(job.benchmarkContent
      ? { expectedBenchmarkContentDigest: job.benchmarkContent.digest }
      : {}),
  });
}

type ExportDetail = Pick<BenchJobDetail, "job" | "summary"> & { trials?: Trial[] };

function experimentJob(detail: ExportDetail): ExperimentJob {
  const { job } = detail;
  const b = job.benchmarkSnapshot;
  const warnings: string[] = [];
  if (!b)
    warnings.push("This job predates registration snapshots; benchmark settings are unknown.");
  if (!job.datasets)
    warnings.push("This job predates dataset snapshots. Its dataset versions are unknown.");
  if (!job.benchmarkDigest)
    warnings.push("The original registration and resource settings were not pinned for replay.");
  if (!job.benchmarkContent)
    warnings.push(
      `Benchmark content was not pinned${job.benchmarkContentIssue ? `: ${job.benchmarkContentIssue}` : ""}; a rerun cannot prove it reads the same data.`,
    );
  if (job.source?.dirty) warnings.push("The benchmark checkout had uncommitted changes.");
  const methods = methodsOf(job, warnings);
  const ids =
    !job.spec.tasks.length && detail.trials
      ? [...new Set(detail.trials.map((t) => t.task))]
      : job.spec.tasks;
  return {
    id: job.id,
    ...(job.spec.name ? { name: job.spec.name } : {}),
    folder: job.folder,
    state: job.state,
    createdAt: job.createdAt,
    endedAt: job.endedAt,
    benchmark: {
      registration: job.spec.benchmark,
      ...((b?.labels?.identity ?? job.capabilities?.identity)
        ? { identity: b?.labels?.identity ?? job.capabilities?.identity }
        : {}),
      adapter: b?.adapter ?? "unknown",
      path: b?.path ?? "",
      ...(job.benchmarkContent ? { contentDigest: job.benchmarkContent.digest } : {}),
      ...(job.benchmarkContentIssue ? { contentIssue: job.benchmarkContentIssue } : {}),
      source: job.source,
      config: b?.config ?? {},
    },
    datasets: job.datasets ?? [],
    tasks: {
      count: ids.length,
      ids,
      ...(job.spec.seeds !== undefined ? { seeds: job.spec.seeds } : {}),
      ...(job.spec.samplePlan ? { samplePlanItems: job.spec.samplePlan.items.length } : {}),
    },
    methods,
    settings: {
      ...(job.spec.timeoutMin ? { timeoutMin: job.spec.timeoutMin } : {}),
      options: job.spec.options,
      ...(job.spec.checkpoint ? { checkpoint: job.spec.checkpoint } : {}),
      calibration: Boolean(job.spec.calibration),
    },
    results: detail.summary.map((r) => ({
      method: r.method,
      trials: r.trials,
      valid: r.valid,
      invalid: r.invalid,
      metrics: Object.fromEntries(Object.entries(r.metrics).map(([k, v]) => [k, v?.mean ?? null])),
      ...(r.official ? { official: { metric: r.official.metric, value: r.official.value } } : {}),
    })),
    rerun: rerunOf(job, methods, ids),
    warnings,
  };
}

export function experimentConfig(
  details: Iterable<ExportDetail>,
  orbit: { version: string; node: string; exportedAt: string },
): ExperimentConfig {
  const jobs = Array.from(details, experimentJob);
  const families = new Set(supportedBenchmarks([]).map((f) => f.id));
  const setup = new Set<string>();
  for (const job of jobs) {
    for (const { name, source } of job.datasets) {
      if (!source) continue;
      const resources = Object.values(source.resources);
      const direct = source.catalog ? undefined : resources[0];
      const args = ["orbit", "pull"];
      if (direct?.kind === "file") {
        args.push(source.ref);
        if (direct.sha256) args.push("--sha256", direct.sha256);
      } else {
        args.push(`${source.ref}@${direct?.resolved ?? source.version}`);
      }
      if (name && name !== source.ref) args.push("--name", name);
      const hf = resources.find((r) => r.kind === "huggingface");
      for (const pattern of hf?.includes ?? []) args.push("--include", pattern);
      setup.add(shellQuote(args));
    }
    for (const m of job.methods)
      if (m.agentVersion && Object.hasOwn(HOST_PACKAGES, m.agent))
        setup.add(
          `orbit agent install ${m.agent}@${m.agentVersion}   # unless it is the default CLI`,
        );
    const family = job.benchmark.identity?.id;
    if (family && families.has(family))
      setup.add(
        `orbit bench prepare ${family}${job.benchmark.registration === family ? "" : ` --name ${job.benchmark.registration}`}   # unless ${job.benchmark.registration} is registered`,
      );
  }
  setup.add(
    "orbit bench rerun CONFIG_FILE --check   # replace CONFIG_FILE with your YAML or JSON export. --strict pins exact identities",
  );
  return ExperimentConfig.parse({
    kind: "orbit.experiment",
    schemaVersion: 1,
    exportedAt: orbit.exportedAt,
    orbit: { version: orbit.version, node: orbit.node },
    jobs,
    setup: [...setup],
  });
}
