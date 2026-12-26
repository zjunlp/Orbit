// Sample selection over one report: the single place that decides which samples a query, an export
// or an SDK view covers and whether a sample counts as pass or fail.
import type { BenchReport, Outcome, ReportEntry } from "../../contracts/index.ts";
import { SCORE } from "../../contracts/metrics.ts";

export type SampleOutcome = "pass" | "fail";
/** Why a sample has no pass/fail class: not a valid result, no score to compare, or an old revision. */
export type Unclassified = "not_valid" | "unscored" | "unverifiable";
export type SampleClass = SampleOutcome | Unclassified;
export type Exclusion = "method" | "task" | "trial" | "sample" | "outcome" | Unclassified;

/**
 * A valid result with a recorded score and a positive maximum is `pass` at the maximum and `fail`
 * below it (partial and zero scores alike). Invalid, unknown and pending results are never failures.
 */
export function classify(
  s:
    | (Pick<Outcome, "score" | "maxScore"> & { evaluation: ReportEntry["evaluation"] })
    | null
    | undefined,
): SampleClass {
  if (s?.evaluation !== "valid") return "not_valid";
  if (s.score === null || !Number.isFinite(s.score) || !(s.maxScore > 0)) return "unscored";
  return s.score >= s.maxScore ? "pass" : "fail";
}

/**
 * The class a report entry published. Revisions written before verdicts were frozen only recorded
 * the primary metric; on the `score` scale (100 · score / maxScore) the class still follows from it.
 */
export function entryClass(entry: ReportEntry, metric: string): SampleClass {
  if (entry.verdict) {
    const { score, maxScore } = entry.verdict;
    return classify({ evaluation: entry.evaluation, score, maxScore });
  }
  if (entry.evaluation !== "valid") return "not_valid";
  if (metric !== SCORE) return "unverifiable";
  if (entry.value === null || !Number.isFinite(entry.value)) return "unscored";
  return entry.value >= 100 ? "pass" : "fail";
}

export interface SampleFilter {
  methods: string[];
  tasks: string[];
  trials?: string[];
  /** Report sample keys (`sample`): the legacy `<task>#<seed>` or the planned sampleRef. */
  samples?: string[];
  validOnly: boolean;
  outcome?: SampleOutcome;
}

type RunCost = NonNullable<BenchReport["methods"][number]["costs"]>[number];

export interface ReportSample {
  method: string;
  entry: ReportEntry;
  cost?: RunCost;
  class: SampleClass;
  /** Position among all of the report's samples (methods in report order, then entries). */
  position: number;
}

export interface SampleSelection {
  samples: ReportSample[];
  planned: number;
  excluded: Partial<Record<Exclusion, number>>;
}

/** The report's samples matching the filter, in report order, with the first reason for each miss. */
export function selectSamples(
  report: BenchReport,
  filter: SampleFilter,
  includeUsage = false,
): SampleSelection {
  const only = (ids: string[] | undefined) => (ids?.length ? new Set(ids) : null);
  const methods = only(filter.methods);
  const tasks = only(filter.tasks);
  const trials = only(filter.trials);
  const samples = only(filter.samples);
  const selection: SampleSelection = { samples: [], planned: 0, excluded: {} };
  const exclude = (why: Exclusion, count = 1) => {
    selection.excluded[why] = (selection.excluded[why] ?? 0) + count;
  };
  for (const m of report.methods) {
    if (methods && !methods.has(m.method)) {
      selection.planned += m.entries.length;
      if (m.entries.length) exclude("method", m.entries.length);
      continue;
    }
    const usage: ReportSample[] = [];
    for (const entry of m.entries) {
      const position = selection.planned++;
      if (tasks && !tasks.has(entry.task)) exclude("task");
      else if (trials && !trials.has(entry.trial)) exclude("trial");
      else if (samples && !samples.has(entry.sample)) exclude("sample");
      else if (filter.validOnly && entry.evaluation !== "valid") exclude("not_valid");
      else {
        const sampleClass = entryClass(entry, report.metric);
        if (filter.outcome && sampleClass !== filter.outcome) {
          exclude(sampleClass === "pass" || sampleClass === "fail" ? "outcome" : sampleClass);
          continue;
        }
        const sample = { method: m.method, entry, class: sampleClass, position };
        selection.samples.push(sample);
        if (includeUsage && m.costs && entry.solveRunId) usage.push(sample);
      }
    }
    const first = usage[0];
    if (!m.costs || !first) continue;
    if (usage.length === 1) {
      first.cost = m.costs.find((cost) => cost.run === first.entry.solveRunId);
      continue;
    }
    const costs = new Map<string, RunCost>();
    for (const cost of m.costs) if (!costs.has(cost.run)) costs.set(cost.run, cost);
    for (const sample of usage) sample.cost = costs.get(sample.entry.solveRunId as string);
  }
  return selection;
}
