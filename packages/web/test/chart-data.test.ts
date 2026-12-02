import { expect, it } from "vitest";
import {
  type ChartSeries,
  exactStepIndex,
  meanCurve,
  nearestChartStep,
  prepareChartData,
  visibleChartRange,
} from "../src/lib/chart-data.ts";

const series = (points: [number, number][], patch: Partial<ChartSeries> = {}): ChartSeries => ({
  label: "fixture",
  color: "#58a6ff",
  points,
  ...patch,
});

it("keeps independent step arrays, sorted steps and the last value for duplicate steps", () => {
  const input = [
    series([
      [2, 20],
      [0, 0],
      [2, 21],
      [NaN, 99],
    ]),
    series([
      [1, 10],
      [3, Infinity],
    ]),
  ];
  const before = structuredClone(input);
  const result = prepareChartData(input, 0);
  expect(result.steps).toEqual([0, 1, 2, 3]);
  expect(result.data).toEqual([
    null,
    [
      [0, 2],
      [0, 21],
    ],
    [
      [1, 3],
      [10, null],
    ],
  ]);
  expect(input).toEqual(before);
});

it("smooths original observation order before sorting/deduplication and identifies raw curves explicitly", () => {
  const result = prepareChartData(
    [
      series(
        [
          [2, 2],
          [1, 4],
          [2, 8],
        ],
        { label: "loss (raw)" },
      ),
    ],
    0.5,
  );
  expect(result.curves).toHaveLength(2);
  expect(result.curves[0]).toMatchObject({ raw: true, xs: [1, 2], ys: [4, 8] });
  expect(result.curves[1]?.raw).toBe(false);
  expect(result.curves[1]?.ys[0]).toBeCloseTo(10 / 3);
  expect(result.curves[1]?.ys[1]).toBeCloseTo(6);
  expect(result.curves[0]?.xs).toBe(result.curves[1]?.xs);
});

it("keeps faint individual runs unsmoothed while preparing a group's displayed mean", () => {
  const points: [number, number][] = [
    [0, 2],
    [1, 4],
  ];
  const result = prepareChartData(
    [series(points, { faint: true }), series(points, { emphasis: true })],
    0.5,
  );
  expect(result.curves).toHaveLength(3);
  expect(result.curves[0]).toMatchObject({ raw: false, ys: [2, 4] });
  expect(result.curves[1]?.raw).toBe(true);
  expect(result.curves[2]?.ys[1]).toBeCloseTo(10 / 3);
});

it("bounds prepared storage by actual observations even with forty disjoint grids", () => {
  const input = Array.from({ length: 40 }, (_, run) =>
    series(Array.from({ length: 5000 }, (_, step) => [step * 40 + run, step])),
  );
  const result = prepareChartData(input, 0.6);
  expect(result.curves).toHaveLength(80);
  expect(result.steps).toHaveLength(200000);
  expect(result.curves.reduce((sum, c) => sum + c.xs.length + c.ys.length, 0)).toBe(800000);
  expect(result.curves.every((c) => c.xs.length === 5000 && c.ys.length === 5000)).toBe(true);
  expect(result.curves[0]?.xs.at(-1)).toBe(199960);
  expect(result.curves[0]?.ys.at(-1)).toBe(4999);
});

it("snaps hover to a real visible step without inventing values for other runs", () => {
  const xs = [0, 2, 4, 6];
  expect(nearestChartStep(xs, 3, 0, 6)).toBe(2);
  expect(nearestChartStep(xs, 3, 3, 6)).toBe(4);
  expect(nearestChartStep(xs, 4.9, 2, 4)).toBe(4);
  expect(nearestChartStep(xs, 1, 0.5, 1.5)).toBeNull();
  expect(nearestChartStep([], 1, 0, 2)).toBeNull();
  expect(nearestChartStep(xs, NaN, 0, 6)).toBeNull();
  expect(exactStepIndex([1, 3, 5], 2)).toBeNull();
  expect(exactStepIndex(xs, 2)).toBe(1);
});

it("fits visible Y data, including raw curves, and excludes nonpositive log values", () => {
  const { curves } = prepareChartData(
    [
      series([
        [0, 1000],
        [1, -2],
        [2, 3],
        [3, 4],
        [4, 1000],
      ]),
    ],
    0,
  );
  expect(visibleChartRange(curves, 1, 3, false)).toEqual([-2, 4]);
  expect(visibleChartRange(curves, 1, 3, true)).toEqual([3, 4]);
  expect(visibleChartRange(curves, 1, 1, true)).toBeNull();
  expect(visibleChartRange(curves, 10, 20, false)).toBeNull();
  expect(visibleChartRange([], 0, 1, false)).toBeNull();
});

it("averages only common displayed steps, sorts them and retains the last duplicate", () => {
  expect(
    meanCurve([
      [
        [2, 4],
        [0, 2],
        [2, 6],
        [1, 100],
      ],
      [
        [0, 4],
        [2, 8],
        [3, 200],
      ],
    ]),
  ).toEqual([
    [0, 3],
    [2, 7],
  ]);
});

it("never invents overlap for missing or differently sampled curves", () => {
  expect(meanCurve([])).toEqual([]);
  expect(meanCurve([[[0, 1]], []])).toEqual([]);
  expect(
    meanCurve([
      [
        [0, 1],
        [2, 3],
      ],
      [
        [1, 2],
        [3, 4],
      ],
    ]),
  ).toEqual([]);
  expect(
    meanCurve([
      [
        [2, 3],
        [0, 1],
      ],
    ]),
  ).toEqual([
    [0, 1],
    [2, 3],
  ]);
});

it("excludes invalid final observations and avoids overflow when averaging finite values", () => {
  expect(
    meanCurve([
      [
        [0, 1],
        [0, Infinity],
        [1, 1e308],
        [NaN, 9],
      ],
      [
        [0, 3],
        [1, 1e308],
      ],
    ]),
  ).toEqual([[1, 1e308]]);
});

it("keeps original series identity across raw, smooth and faint curve expansion", () => {
  const result = prepareChartData(
    [
      series([[0, 1]], { label: "network #1" }),
      series([[1, 2]], { label: "network #1", faint: true }),
    ],
    0.6,
  );
  expect(result.curves.map((c) => [c.seriesIndex, c.raw])).toEqual([
    [0, true],
    [0, false],
    [1, false],
  ]);
});
