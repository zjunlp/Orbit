import type { ScheduleRun, ScheduleTrace } from "@zjunlp/orbit/contracts";
import { expect, it } from "vitest";
import { buildScheduleIndex } from "../src/lib/schedule-index.ts";

const run = (id: string, fields: Partial<ScheduleRun>): ScheduleRun => ({
  id,
  phase: "solve",
  submittedMs: 0,
  spans: [],
  ...fields,
});

function trace(runs: ScheduleRun[], limits: Partial<ScheduleTrace> = {}): ScheduleTrace {
  return {
    format: "orbit.schedule",
    version: 1,
    title: "Sample",
    startMs: 0,
    endMs: 100,
    runs,
    ...limits,
  };
}

it("assigns the lowest free lane deterministically despite shuffled input and ties", () => {
  const input = trace(
    [
      run("b", { leasedMs: 1, releasedMs: 15 }),
      run("d", { leasedMs: 20, releasedMs: 30 }),
      run("c", { leasedMs: 7, releasedMs: 24 }),
      run("a", { leasedMs: 1, releasedMs: 20 }),
      run("e", { leasedMs: 20, releasedMs: 50 }),
    ],
    { capacity: 2 },
  );
  const copy = structuredClone(input);
  const index = buildScheduleIndex(input);
  expect(index.peak).toBe(3);
  expect(index.lanes.map((row) => row.map((span) => span.run.id))).toEqual([
    ["a", "d"],
    ["b", "e"],
    ["c"],
  ]);
  expect(index.byRun.get("e")).toBe(1);
  expect(index.spanAt(0, 19)?.run.id).toBe("a");
  expect(index.spanAt(0, 20)?.run.id).toBe("d");
  expect(index.spanAt(1, 17)).toBeUndefined();
  expect(index.spanAt(2, 24)).toBeUndefined();
  expect(index.changes.filter((c) => c.timeMs === 20)).toEqual([
    { timeMs: 20, occupied: 3, queued: 0, starting: 0, cleanup: 0 },
  ]);
  expect(input).toEqual(copy);
});

it("keeps gaps as unknown lease time, and holds open runs until the cutoff", () => {
  const index = buildScheduleIndex(
    trace(
      [
        run("open", {
          leasedMs: 10,
          spans: [
            { kind: "model", startMs: 15, endMs: 22, label: "Planner" },
            { kind: "tool", startMs: 25, endMs: 40 },
            { kind: "cleanup", startMs: 40, endMs: 60 },
          ],
        }),
      ],
      { capacity: 4 },
    ),
  );
  expect(index.lanes).toHaveLength(4);
  expect(index.peak).toBe(1);
  expect(index.lanes[0]?.map((v) => [v.startMs, v.endMs, v.kind])).toEqual([
    [10, 15, "unknown"],
    [15, 22, "model"],
    [22, 25, "unknown"],
    [25, 40, "tool"],
    [40, 60, "cleanup"],
    [60, 100, "unknown"],
  ]);
  expect(index.spanAt(0, 19)?.label).toBe("Planner");
  expect(index.spanAt(0, 40)?.kind).toBe("cleanup");
  expect(index.countsAt(40)).toMatchObject({ cleanup: 1, occupied: 1 });
  expect(index.countsAt(90)).toMatchObject({ cleanup: 0, occupied: 1 });
  expect(index.spanAt(0, 100)).toBeUndefined();
  expect(index.spanAt(20, 10)).toBeUndefined();
  expect(index.countsAt(100)).toMatchObject({ occupied: 0, cleanup: 0 });
});

it("integrates only time with a backlog, clipping both limits to the selected interval", () => {
  const input = trace(
    [
      run("first", {
        leasedMs: 0,
        releasedMs: 90,
        spans: [
          { kind: "image", startMs: 0, endMs: 10 },
          { kind: "prepare", startMs: 10, endMs: 20 },
          { kind: "start", startMs: 20, endMs: 50 },
        ],
      }),
      run("second", { submittedMs: 25, leasedMs: 25, releasedMs: 42 }),
      run("cancelled", { submittedMs: 5, cancelledMs: 33 }),
      run("pending", { submittedMs: 45 }),
      run("empty", { submittedMs: 60, leasedMs: 63, releasedMs: 63 }),
    ],
    { capacity: 2, maxStarting: 1 },
  );
  const index = buildScheduleIndex(input);
  expect(index.byRun.size).toBe(2);
  expect(index.longestStartLimit).toEqual({ from: 5, to: 25 });
  expect(buildScheduleIndex({ ...input, capacity: undefined }).longestStartLimit).toBeUndefined();
  expect(index.countsAt(0)).toMatchObject({ occupied: 1, starting: 1, queued: 0 });
  expect(index.countsAt(25)).toMatchObject({ occupied: 2, starting: 1, queued: 1 });
  expect(index.countsAt(33)).toMatchObject({ queued: 0 });
  expect(index.countsAt(62)).toMatchObject({ queued: 2 });
  expect(index.countsAt(63)).toMatchObject({ queued: 1 });
  expect(index.countsAt(99)).toMatchObject({ queued: 1 });
  expect(index.countsAt(100)).toMatchObject({ queued: 0 });
  expect(index.summarize(-1, 110)).toEqual({
    averageOccupied: 1.07,
    fullMs: 8,
    startLimitedMs: 25,
  });
  expect(index.summarize(15, 30)).toEqual({
    averageOccupied: 20 / 15,
    fullMs: 5,
    startLimitedMs: 10,
  });
  expect(index.summarize(4, 4)).toEqual({ averageOccupied: 0, fullMs: 0, startLimitedMs: 0 });
  expect(buildScheduleIndex({ ...input, capacity: undefined }).summarize(0, 100)).toEqual({
    averageOccupied: 1.07,
    fullMs: 0,
    startLimitedMs: 0,
  });
});

it("projects overlapping calls once, excludes zero-length markers and preserves cleanup", () => {
  const row = run("measured", {
    leasedMs: 1,
    releasedMs: 90,
    spans: [
      { kind: "start", startMs: 1, endMs: 10 },
      { kind: "solve", startMs: 10, endMs: 80 },
      { kind: "cleanup", startMs: 80, endMs: 90 },
    ],
    timing: "complete",
    calls: [
      {
        kind: "model",
        callId: "a".repeat(32),
        startMs: 20,
        endMs: 50,
        durationMs: 30,
        outcome: "ok",
      },
      {
        kind: "tool",
        callId: "b".repeat(32),
        startMs: 30,
        endMs: 60,
        durationMs: 30,
        outcome: "ok",
      },
      {
        kind: "tool",
        callId: "c".repeat(32),
        startMs: 61,
        endMs: 61,
        durationMs: 0.01,
        outcome: "ok",
      },
    ],
  });
  const index = buildScheduleIndex(trace([row], { version: 2 }));
  expect(index.lanes[0]?.map((s) => [s.kind, s.startMs, s.endMs])).toEqual([
    ["start", 1, 10],
    ["solve", 10, 20],
    ["model", 20, 50],
    ["tool", 50, 60],
    ["solve", 60, 80],
    ["cleanup", 80, 90],
  ]);
  expect(row.calls?.[1]?.startMs).toBe(30);
  expect(index.countsAt(40)).toMatchObject({ occupied: 1, queued: 0, starting: 0 });
  expect(index.countsAt(81).cleanup).toBe(1);
});
it("retains window endpoints for empty traces", () => {
  const index = buildScheduleIndex(trace([]));
  expect(index.lanes).toEqual([]);
  expect(index.changes.map((c) => c.timeMs)).toEqual([0, 100]);
  expect(index.countsAt(-1).occupied).toBe(0);
  expect(index.summarize(0, 100)).toEqual({ averageOccupied: 0, fullMs: 0, startLimitedMs: 0 });
});

it("conserves occupied slot time across many simultaneous releases and admissions", () => {
  const rows = Array.from({ length: 2000 }, (_, i) => {
    const t = i % 70;
    return run(String(i), { submittedMs: t, leasedMs: t, releasedMs: t + 1 + (i % 13) });
  });
  const index = buildScheduleIndex(trace(rows));
  let slotMs = 0;
  for (let t = 0; t < 100; t++) {
    const count = rows.filter(
      (r) => (r.leasedMs as number) <= t && (r.releasedMs as number) > t,
    ).length;
    slotMs += count;
    expect(index.countsAt(t).occupied).toBe(count);
    expect(index.lanes.filter((_, lane) => index.spanAt(lane, t)).length).toBe(count);
  }
  expect(index.summarize(0, 100).averageOccupied).toBe(slotMs / 100);
  expect(index.peak).toBe(Math.max(...index.changes.map((c) => c.occupied)));
});

it("accounts for the first compose environment once, including the runner setup interval", () => {
  const i = buildScheduleIndex(
    trace(
      [
        run("r", {
          leasedMs: 2,
          releasedMs: 40,
          startingUntilMs: 19,
          spans: [
            { kind: "start", startMs: 2, endMs: 5 },
            { kind: "setup", startMs: 5, endMs: 24 },
            { kind: "solve", startMs: 24, endMs: 40 },
          ],
        }),
        run("q", {}),
      ],
      { version: 3, capacity: 2, maxStarting: 1 },
    ),
  );
  expect(i.countsAt(3).starting).toBe(1);
  expect(i.countsAt(14).starting).toBe(1);
  expect(i.countsAt(19).starting).toBe(0);
  expect(i.summarize(0, 100).startLimitedMs).toBe(17);
});
