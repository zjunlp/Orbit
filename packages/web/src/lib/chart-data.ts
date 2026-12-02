import { ema } from "./ema.ts";

export interface ChartSeries {
  label: string;
  color: string;
  points: [number, number][];
  emphasis?: boolean;
  faint?: boolean;
}

export interface ChartValue {
  label: string;
  color: string;
  value: number | null;
  seriesIndex: number;
}

export interface ChartCurve {
  xs: number[];
  ys: (number | null)[];
  raw: boolean;
  seriesIndex: number;
}

export function prepareChartData(series: ChartSeries[], smoothing: number) {
  const curves: ChartCurve[] = [];
  const steps = new Set<number>();
  for (const [seriesIndex, s] of series.entries()) {
    const indices = new Map<number, number>();
    for (const [i, [x]] of s.points.entries()) if (Number.isFinite(x)) indices.set(x, i);
    const xs = [...indices.keys()].sort((a, b) => a - b);
    for (const x of xs) steps.add(x);
    const values = s.points.map((point) => point[1]);
    const aligned = (values: number[]) =>
      xs.map((x) => {
        const value = values[indices.get(x) as number];
        return value !== undefined && Number.isFinite(value) ? value : null;
      });
    if (smoothing > 0 && !s.faint) {
      curves.push({ xs, ys: aligned(values), raw: true, seriesIndex });
      curves.push({ xs, ys: aligned(ema(values, smoothing)), raw: false, seriesIndex });
    } else curves.push({ xs, ys: aligned(values), raw: false, seriesIndex });
  }
  const data: [null, ...[number[], (number | null)[]][]] = [
    null,
    ...curves.map((c) => [c.xs, c.ys] as [number[], (number | null)[]]),
  ];
  return { curves, steps: [...steps].sort((a, b) => a - b), data };
}

export function lowerBound(values: readonly number[], value: number): number {
  let lo = 0;
  let hi = values.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((values[mid] as number) < value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function exactStepIndex(values: readonly number[], value: number): number | null {
  const index = lowerBound(values, value);
  return values[index] === value ? index : null;
}

export function nearestChartStep(
  values: readonly number[],
  value: number,
  min: number,
  max: number,
): number | null {
  if (!Number.isFinite(value) || !values.length || min > max) return null;
  const first = lowerBound(values, min);
  let end = lowerBound(values, max);
  if (values[end] === max) end++;
  if (first >= end) return null;
  const right = Math.max(first, Math.min(end - 1, lowerBound(values, value)));
  const left = Math.max(first, right - 1);
  const a = values[left] as number;
  const b = values[right] as number;
  return Math.abs(value - a) <= Math.abs(value - b) ? a : b;
}

export function visibleChartRange(
  curves: ChartCurve[],
  min: number,
  max: number,
  positive: boolean,
) {
  let low = Infinity;
  let high = -Infinity;
  for (const { xs, ys } of curves) {
    for (let i = lowerBound(xs, min); i < xs.length && (xs[i] as number) <= max; i++) {
      const value = ys[i];
      if (value === null || value === undefined || (positive && value <= 0)) continue;
      low = Math.min(low, value);
      high = Math.max(high, value);
    }
  }
  return Number.isFinite(low) && Number.isFinite(high) ? ([low, high] as [number, number]) : null;
}

/** Average only steps present in every supplied curve; never interpolate missing observations. */
export function meanCurve(series: [number, number][][]): [number, number][] {
  if (!series.length) return [];
  const maps = series.map((points) => new Map(points.filter(([x]) => Number.isFinite(x))));
  const steps = [...(maps[0] as Map<number, number>).keys()]
    .filter((x) => maps.every((m) => Number.isFinite(m.get(x))))
    .sort((a, b) => a - b);
  return steps.map((x) => [
    x,
    maps.reduce((sum, m) => sum + (m.get(x) as number) / maps.length, 0),
  ]);
}
