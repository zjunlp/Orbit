// Aggregate only the columns and quota rules frozen by the adapter. Ordinary Orbit metrics
// continue to use all valid results, including trials outside an official test split.
import type { OfficialRule, OfficialValue, ReportEntry } from "../contracts/index.ts";

type Scored = { entry: ReportEntry; value: number };
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const numbers = (xs: (number | null | undefined)[]) => xs.filter((v): v is number => v != null);

function average(rows: Scored[], unit: OfficialRule["unit"], secondary = false) {
  const values = (xs: Scored[]) =>
    mean(numbers(xs.map((x) => (secondary ? x.entry.secondary : x.value))));
  if (unit === "sample") return values(rows);
  return mean(numbers(Array.from(Map.groupBy(rows, (x) => x.entry.task).values(), values)));
}

function scoped(rows: Scored[], c: NonNullable<OfficialRule["coverage"]>) {
  const reps = c.repetitions ?? 1;
  const counts = new Map(c.tasks.map((task) => [task, c.perTask ?? c.counts?.[task] ?? 0]));
  const required = Array.from(counts.values()).reduce((total, n) => total + n * reps, 0);
  const slots = new Set<string>();
  const selected: Scored[] = [];
  const used = new Map<string, number>();
  for (const row of rows) {
    const { task, scene } = row.entry;
    const count = counts.get(task);
    const repetition = scene?.repetition ?? 0;
    if (!count || repetition >= reps || (!scene && row.entry.seed === undefined)) continue;
    if (c.environmentSeed !== undefined && c.environmentSeed !== scene?.environmentSeed) continue;
    // Non-native trials are numbered from one. Native initial states are zero-based.
    const initial = scene ? Number(scene.initialStateId) : Number(row.entry.seed) - 1;
    if (!Number.isSafeInteger(initial) || initial < 0 || (c.firstStates && initial >= count))
      continue;
    const key = JSON.stringify([
      task,
      c.firstStates ? null : scene?.environmentSeed,
      initial,
      repetition,
    ]);
    const taskCount = used.get(task) ?? 0;
    if (slots.has(key) || taskCount >= count * reps) continue;
    slots.add(key);
    used.set(task, taskCount + 1);
    selected.push(row);
  }
  // Coverage is independent of the user's plan. Most benchmarks still show a provisional
  // score for a short selection. A fixed public denominator instead ignores non-test rows.
  return { selected: c.missingAsZero ? selected : rows, required, covered: selected.length };
}

/** RoboDojo: sort native layout ordinals before taking the first eligible trials. No cell
 *  contributes until both halves (or the standalone quota) have been filled. */
function stratified(
  rows: Scored[],
  groups: Record<string, string>,
  rule: NonNullable<OfficialRule["strata"]>,
  secondary = false,
) {
  const perSeed = Map.groupBy(rows, (r) => r.entry.scene?.environmentSeed);
  const columns = Map.groupBy(Object.keys(groups), (t) => groups[t] as string);
  const scores = new Map<string, number[]>();
  const counts = new Map<string, number>();
  const bySeed: Record<string, number | null> = {};
  let samples = 0;
  const required = Object.keys(groups).length * rule.seeds.length * rule.perTask;
  for (const seed of rule.seeds) {
    const tasks = Map.groupBy(perSeed.get(seed) ?? [], (r) => r.entry.task);
    const take = (task: string, n: number) => {
      const scenes = new Map<number, number | null>();
      for (const { entry, value } of tasks.get(task) ?? []) {
        if (entry.scene?.repetition !== 0) continue;
        scenes.set(
          Number(entry.scene.initialStateId),
          secondary ? (entry.secondary ?? null) : value,
        );
      }
      return [...scenes]
        .sort(([a], [b]) => a - b)
        .slice(0, n)
        .map(([, v]) => v);
    };
    const dimensions: number[] = [];
    for (const [dimension, names] of columns) {
      const cellMeans: number[] = [];
      for (const task of names) {
        const variant = Object.hasOwn(rule.pairs, task) ? rule.pairs[task] : undefined;
        const n = rule.perTask;
        // Filter missing values only after selecting the primary score's exact scenes.
        const cell = numbers(
          variant ? [...take(task, n / 2), ...take(variant, n / 2)] : take(task, n),
        );
        if (cell.length !== n) continue;
        cellMeans.push(cell.reduce((a, b) => a + b, 0) / n);
        samples += n;
        counts.set(dimension, (counts.get(dimension) ?? 0) + n);
      }
      const v = mean(cellMeans);
      if (v === null) continue;
      dimensions.push(v);
      const history = scores.get(dimension) ?? [];
      history.push(v);
      scores.set(dimension, history);
    }
    bySeed[seed] = mean(dimensions);
  }
  const complete = numbers(Object.values(bySeed));
  const value = mean(complete);
  return {
    value,
    bySeed,
    samples,
    required,
    covered: samples,
    ...(value === null
      ? {}
      : {
          std: Math.sqrt(complete.reduce((sum, v) => sum + (v - value) ** 2, 0) / complete.length),
        }),
    groups: Object.fromEntries(
      Array.from(columns.keys(), (name) => [
        name,
        { value: mean(scores.get(name) ?? []), samples: counts.get(name) ?? 0 },
      ]),
    ),
  };
}

export function officialValue(
  entries: ReportEntry[],
  rule: OfficialRule,
  metric: string,
): OfficialValue {
  const rows: Scored[] = [];
  let missing = 0;
  for (const entry of entries) {
    if (entry.evaluation === "pending" || entry.evaluation === "unknown") missing++;
    else if (entry.evaluation === "invalid") {
      if (rule.errors === "fail") rows.push({ entry, value: rule.failValue });
    } else if (entry.value !== null) rows.push({ entry, value: entry.value });
  }
  const planned = entries.length;
  function result(
    values: Pick<
      OfficialValue,
      "samples" | "value" | "groups" | "required" | "covered" | "std" | "bySeed"
    >,
  ): OfficialValue {
    return {
      metric,
      ...values,
      planned,
      excluded: planned - values.samples - missing,
      missing,
      partial:
        (rule.strata || rule.coverage?.missingAsZero ? missing > 0 : values.samples < planned) ||
        (values.required !== undefined &&
          (values.covered !== values.required || values.samples !== values.required)),
    };
  }
  if (rule.strata && rule.groups) {
    const score = result(stratified(rows, rule.groups, rule.strata));
    if (rule.groupMetric && score.groups) {
      const companion = stratified(rows, rule.groups, rule.strata, true);
      const complete = companion.samples === score.samples;
      score.secondary = complete ? companion.value : null;
      if (complete) {
        score.secondaryBySeed = companion.bySeed;
        score.secondaryStd = companion.std;
      }
      for (const [name, group] of Object.entries(score.groups)) {
        const part = companion.groups[name];
        group.secondary = part?.samples === group.samples ? part.value : null;
      }
    }
    return score;
  }
  const scope = rule.coverage ? scoped(rows, rule.coverage) : undefined;
  const selected = scope?.selected ?? rows;
  let value = average(selected, rule.unit);
  if (rule.coverage?.missingAsZero && scope) {
    value = selected.reduce((sum, x) => sum + x.value, 0) / scope.required;
  }
  const labels = rule.groups;
  const columns = labels ? Map.groupBy(selected, (r) => labels[r.entry.task]) : undefined;
  return result({
    samples: selected.length,
    value:
      rule.groupOnly ||
      (rule.coverage?.requireComplete &&
        (scope?.covered !== scope?.required ||
          selected.length !== scope?.required ||
          selected.length !== planned))
        ? null
        : value,
    ...(scope ? { required: scope.required, covered: scope.covered } : {}),
    ...(labels && columns
      ? {
          groups: Object.fromEntries(
            Array.from(new Set(Object.values(labels)), (label) => {
              const items = columns.get(label) ?? [];
              return [
                label,
                {
                  samples: items.length,
                  value: average(items, rule.unit),
                  ...(rule.groupMetric ? { secondary: average(items, rule.unit, true) } : {}),
                },
              ];
            }),
          ),
        }
      : {}),
  });
}
