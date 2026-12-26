import { readFileSync } from "node:fs";
import type { Command } from "commander";
import {
  canCompareSchedulingChoices,
  latestSchedulingWindow,
  type OrbitClient,
  schedulingAdaptiveLimits,
  schedulingForecastCoverage,
} from "../client/index.ts";
import { BenchTimeline, type SchedulingPolicy, type TimelineRun } from "../contracts/index.ts";
import { resourceReadings } from "../contracts/metrics.ts";
import type { Print } from "./auth.ts";
import { formatAdaptiveWindow, compactTable as table } from "./format.ts";
import { resolveCliPath } from "./options.ts";

function distribution(values: (number | null | undefined)[]) {
  const xs = values.filter((n): n is number => n != null).sort((a, b) => a - b);
  const rank = (p: number) => xs[Math.ceil(xs.length * p) - 1] ?? null;
  return { n: xs.length, p50: rank(0.5), p95: rank(0.95) };
}

type Key = {
  benchmark: string;
  digest: string | null;
  unversionedJob: string | null;
  tasks: string[];
  phase: string | null;
  backend: string;
  candidate: string | null;
  unversionedMethod: string | null;
  shared: boolean;
};

type Observation = Pick<TimelineRun, "state" | "seconds" | "measurement">;

function summarize(key: Key, rows: Observation[]) {
  const measurements = rows.map((r) => r.measurement);
  const usages = measurements.map((m) => m?.usage);
  const queueReasons: Record<string, number> = {};
  for (const m of measurements)
    for (const w of m?.waits ?? []) {
      if (w.seconds !== null)
        queueReasons[w.category] = (queueReasons[w.category] ?? 0) + w.seconds;
    }
  return {
    ...key,
    runs: rows.length,
    failed: rows.filter((r) => r.state === "failed").length,
    timeouts: measurements.filter((m) => m?.timedOut).length,
    oomKilled: usages.filter((u) => u?.oomKilled).length,
    queueReasons,
    queue: distribution(rows.map((r) => r.seconds.queue)),
    start: distribution(rows.map((r) => r.seconds.start)),
    image: distribution(measurements.map((m) => m?.seconds.image)),
    containerStart: distribution(measurements.map((m) => m?.seconds.containerStart)),
    agentInstall: distribution(measurements.map((m) => m?.seconds.agentInstall)),
    postCommand: distribution(measurements.map((m) => m?.seconds.postCommand)),
    reservedCpus: distribution(measurements.map((m) => m?.reserved?.cpus)),
    reservedMemGB: distribution(measurements.map((m) => m?.reserved?.memGB)),
    command: distribution(measurements.map((m) => m?.seconds.command)),
    run: distribution(rows.map((r) => r.seconds.run)),
    cleanup: distribution(rows.map((r) => r.seconds.cleanup)),
    lease: distribution(measurements.map((m) => m?.seconds.lease)),
    peakCpus: distribution(usages.map((u) => (resourceReadings(u).cpu ? u?.peakCpus : null))),
    peakMemGB: distribution(usages.map((u) => (resourceReadings(u).memory ? u?.peakMemGB : null))),
    peakGpuMemGB: distribution(
      usages.map((u) => (resourceReadings(u).gpu ? u?.peakGpuMemGB : null)),
    ),
    ioReadBytes: distribution(usages.map((u) => u?.ioReadBytes)),
    ioWriteBytes: distribution(usages.map((u) => u?.ioWriteBytes)),
    calls: distribution(measurements.map((m) => m?.tokens?.calls)),
    inputTokens: distribution(measurements.map((m) => m?.tokens?.input)),
    outputTokens: distribution(measurements.map((m) => m?.tokens?.output)),
  };
}

export async function buildProfiles(
  timelines: Iterable<BenchTimeline> | AsyncIterable<BenchTimeline>,
  byCandidate = false,
) {
  const jobs: string[] = [];
  const groups = new Map<string, { key: Key; rows: Observation[] }>();
  const seen = new Set<string>();
  const partialJobs: string[] = [];
  let excluded = 0;
  for await (const { analysis: a, runs, jobId, schemaVersion } of timelines) {
    jobs.push(jobId);
    if (schemaVersion !== 2 || !a)
      throw new Error(`${jobId}: export a version 2 timeline to build profiles`);
    if (!a.complete) partialJobs.push(jobId);
    for (const r of runs) {
      if (seen.has(r.runId))
        throw new Error(`Duplicate Run ${r.runId}; use a single snapshot per job`);
      seen.add(r.runId);
      if (
        !r.measurement ||
        r.measurement.remote ||
        r.measurement.cleanup !== "done" ||
        r.measurement.seconds.lease === null ||
        r.seconds.queue === null ||
        r.seconds.cleanup === null ||
        !r.trials.length
      ) {
        excluded++;
        continue;
      }
      const candidate = byCandidate && r.method ? (a.methods[r.method]?.identity ?? null) : null;
      const key: Key = {
        benchmark: a.benchmark,
        digest: a.benchmarkDigest,
        unversionedJob: !a.benchmarkDigest || (byCandidate && !candidate) ? jobId : null,
        tasks: [...r.tasks].sort(),
        phase: r.phase,
        backend: r.backend,
        candidate,
        unversionedMethod: byCandidate && !candidate ? r.method : null,
        shared: r.trials.length > 1,
      };
      const hash = JSON.stringify(key);
      const group = groups.get(hash) ?? { key, rows: [] };
      group.rows.push({ state: r.state, seconds: r.seconds, measurement: r.measurement });
      groups.set(hash, group);
    }
  }
  return {
    jobs,
    partialJobs,
    excluded,
    profiles: [...groups.values()].map((g) => summarize(g.key, g.rows)),
  };
}

const value = (n: number | null | undefined) => (n == null ? "-" : n.toFixed(2));

function schedulingSummary(t: BenchTimeline): string[] {
  const decisions = t.runs.flatMap((r) => r.scheduling ?? []);
  if (!decisions.length) return [];
  const multi = decisions.filter((d) => d.feasibleChains >= 2);
  const compare = (left: SchedulingPolicy, right: SchedulingPolicy) => {
    const comparable = multi.filter((d) => canCompareSchedulingChoices(d, left, right));
    const differences = comparable.filter((d) => d.choices[left] !== d.choices[right]);
    const summary = comparable.length
      ? `differ in ${differences.length}/${comparable.length} comparisons`
      : "no comparable decisions";
    return `${left} vs ${right} · ${summary}`;
  };
  const total = decisions.reduce((ms, d) => ms + d.planningMs, 0);
  const lines = [
    `Scheduling · ${decisions.length} decisions · ${multi.length} with ≥2 feasible chains · ${total.toFixed(2)} ms planning total`,
    compare("lookahead", "feedback-first"),
  ];
  const structured = decisions.filter((d) => d.structure);
  if (structured.length) {
    const count = (mode: string) => structured.filter((d) => d.structure?.mode === mode).length;
    lines.push(
      `Structure · ${count("coverage")} first solves · ${count("rotation")} rotations · ${count("work") + count("work-gap")} ranked · ${count("visible")} visible`,
      compare("structure-first", "coverage-first"),
    );
    if (structured.some((d) => d.policy === "delivery-first"))
      lines.push(
        `Delivery · ${count("first-due")} first solves due · ${count("measurement")} by measurement · ${count("delivery-fraction")} by fraction · ${count("delivery-work")} by work`,
        compare("delivery-first", "structure-first"),
      );
  }
  for (const scope of ["host", "inference"] as const) {
    const limits = schedulingAdaptiveLimits(decisions, scope);
    if (!limits) continue;
    const { min, max, count } = limits;
    const name = scope === "host" ? "Docker" : "inference";
    lines.push(
      `Adaptive ${name} limit at dispatch · ${min === max ? min : `${min}–${max}`} · ${count}/${decisions.length} decisions`,
    );
  }
  const latest = latestSchedulingWindow(decisions);
  if (latest) lines.push(`Latest window seen at dispatch · ${formatAdaptiveWindow(latest)}`);
  const coverage = Object.entries(schedulingForecastCoverage(t))
    .filter(([, counts]) => counts.total > 0)
    .map(([name, counts]) => `${name} ${counts.estimated}/${counts.total}`);
  if (coverage.length) lines.push(`Dispatch estimates · ${coverage.join(" · ")}`);
  for (const policy of ["online-lpt", "caas-adapted"] as const) {
    if (decisions.some((d) => d.choices[policy])) lines.push(compare(policy, "fifo"));
  }
  return lines;
}

function formatTimeline(t: BenchTimeline) {
  const a = t.analysis;
  const summary = a
    ? [
        `${a.measuredRuns}/${t.runs.length} released local runs · ${a.validExecuted}/${a.trialCount} valid executed trials · ${a.complete ? "complete" : "partial"} timing`,
        `Execution ${value(a.executionSeconds)} s · last trial alone ${value(a.lastTrialSeconds)} s · release to report ${value(a.publicationSeconds)} s · ${value(a.validPerHour)} valid/h`,
        `Leases mean ${value(a.meanLeases)} · peak ${a.peakLeases ?? "-"}`,
      ]
    : [];
  const rows = t.runs.map((r) => {
    const u = r.measurement?.usage;
    const readings = resourceReadings(u);
    return [
      r.runId,
      r.phase ?? "-",
      r.tasks.join(",").slice(0, 32),
      value(r.seconds.queue),
      value(r.seconds.start),
      value(r.measurement?.seconds.command),
      value(r.seconds.run),
      value(r.seconds.cleanup),
      `${r.requested.cpus}/${r.requested.memGB}G/${r.requested.gpus}`,
      r.measurement
        ? `${value(readings.cpu ? u?.peakCpus : undefined)}/${value(readings.memory ? u?.peakMemGB : undefined)}G`
        : r.usage
          ? `${value(r.usage.peakCpus)}/${value(r.usage.peakMemGB)}G`
          : "-",
    ];
  });
  const stats = (["queue", "start", "run", "cleanup"] as const).map((k) => {
    const d = distribution(t.runs.map((r) => r.seconds[k]));
    return `${k} p50 ${value(d.p50)} s / p95 ${value(d.p95)} s`;
  });
  return [
    ...summary,
    table([
      [
        "RUN",
        "PHASE",
        "TASKS",
        "QUEUE s",
        "START s",
        "CMD s",
        "RUN s",
        "CLEANUP s",
        "REQ cpu/mem/gpu",
        "PEAK cpu/mem",
      ],
      ...rows,
    ]),
    stats.join(" · "),
    ...schedulingSummary(t),
  ].join("\n");
}

export function registerTiming(bench: Command, client: () => Promise<OrbitClient>, print: Print) {
  bench
    .command("timeline <job>")
    .description("inspect Run timing, queue causes, resource measurements and trial completion")
    .option("--json", "print JSON")
    .action(async (id: string, o: { json?: boolean }) => {
      const t = await (await client()).benchTimeline(id);
      print(o.json, t, () => formatTimeline(t));
    });
  bench
    .command("profile <inputs...>")
    .description("derive task and phase profiles from job IDs or exported timeline files")
    .option("--files", "read version 2 timeline JSON files offline")
    .option("--by-candidate", "separate method identities")
    .option(
      "--allow-partial",
      "include finished runs from incomplete jobs (biased toward early finishes)",
    )
    .option("--json", "print JSON")
    .action(
      async (
        inputs: string[],
        o: { files?: boolean; byCandidate?: boolean; allowPartial?: boolean; json?: boolean },
      ) => {
        const api = o.files ? null : await client();
        async function* timelines() {
          for (const id of inputs)
            yield api
              ? await api.benchTimeline(id)
              : BenchTimeline.parse(JSON.parse(readFileSync(resolveCliPath(id, "input"), "utf8")));
        }
        const result = await buildProfiles(timelines(), o.byCandidate);
        if (result.partialJobs.length && !o.allowPartial)
          throw new Error(
            `Incomplete timing for ${result.partialJobs.join(", ")}. Wait for cleanup or use --allow-partial for diagnostics.`,
          );
        const candidateLabel = (p: Key) => {
          const scope = result.jobs.length > 1 && p.unversionedJob ? `${p.unversionedJob}/` : "";
          return scope + (p.candidate?.slice(0, 19) ?? p.unversionedMethod ?? "-");
        };
        print(o.json, result, () =>
          [
            `${result.profiles.length} profiles · ${result.excluded} runs excluded · ${result.partialJobs.length} partial jobs · p50/p95`,
            table([
              [
                "BENCHMARK",
                ...(o.byCandidate ? ["CANDIDATE"] : []),
                "TASKS",
                "PHASE",
                "RUNS",
                "LEASE s",
                "PEAK GB",
                "FAILURES",
              ],
              ...result.profiles.map((p) => [
                p.benchmark,
                ...(o.byCandidate ? [candidateLabel(p)] : []),
                p.tasks.join(",").slice(0, 32),
                p.phase ?? "-",
                String(p.runs),
                `${value(p.lease.p50)}/${value(p.lease.p95)}`,
                `${value(p.peakMemGB.p50)}/${value(p.peakMemGB.p95)}`,
                String(p.failed),
              ]),
            ]),
          ].join("\n"),
        );
      },
    );
}
