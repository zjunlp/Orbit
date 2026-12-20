import { expect, it } from "vitest";
import { sampleAt } from "../src/pages/schedule/format.ts";

it("shows only the latest known sample through its inclusive freshness boundary", () => {
  const series = {
    name: "Busy",
    unit: "%",
    points: [
      [100, 0],
      [200, 10],
    ] as [number, number][],
  };
  expect(sampleAt(series, 99)).toBeUndefined();
  expect(sampleAt(series, 199)).toEqual([100, 0]);
  expect(sampleAt({ ...series, maxGapMs: 10 }, 110)).toEqual([100, 0]);
  expect(sampleAt({ ...series, maxGapMs: 10 }, 111)).toBeUndefined();
  expect(sampleAt(series, 200)).toEqual([200, 10]);
  expect(sampleAt({ ...series, points: [] }, 200)).toBeUndefined();
});
