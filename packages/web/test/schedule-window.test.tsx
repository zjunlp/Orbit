import type { ScheduleRun, ScheduleTrace } from "@zjunlp/orbit/contracts";
import { validateScheduleTrace } from "@zjunlp/orbit/schedule-trace";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { buildScheduleIndex, firstVisible, runStages } from "../src/lib/schedule-index.ts";
import { FilterBar, WindowAnalysis } from "../src/pages/schedule/Analysis.tsx";
import {
  callWindow,
  filterOptions,
  matchingRuns,
  summarizeWindow,
} from "../src/pages/schedule/analysis.ts";
import { Inspector } from "../src/pages/schedule/Inspector.tsx";

it("keeps short schedule filters native and long dimensions out of the initial DOM", () => {
  const runs = Array.from(
    { length: 5000 },
    (_, i): ScheduleRun => ({
      id: `run-${i}`,
      phase: "solve",
      submittedMs: 0,
      spans: [],
      batch: `批次-${i}`,
      method: "one",
    }),
  );
  const trace: ScheduleTrace = {
    format: "orbit.schedule",
    version: 3,
    title: "batches",
    startMs: 0,
    endMs: 1,
    runs,
  };
  const html = renderToStaticMarkup(
    <FilterBar trace={trace} filters={{ batch: "批次-4999" }} change={() => {}} />,
  );
  expect(html).toContain('role="combobox"');
  expect(html).toContain('value="批次-4999"');
  expect(html).not.toContain("批次-1234");
  expect(html.match(/<option /g)).toHaveLength(2);
  expect(matchingRuns(runs, { batch: "批次-4999" })).toEqual([runs.at(-1)]);
});

const a: ScheduleRun = {
  id: "a",
  state: "succeeded",
  result: "invalid",
  phase: "solve",
  submittedMs: 0,
  leasedMs: 30,
  releasedMs: 100,
  method: "DGM",
  benchmark: "SWE",
  policy: "FIFO",
  round: 0,
  chain: "one",
  batch: "g",
  waits: [{ reason: "starting", startMs: 10, endMs: 30 }],
  spans: [
    { kind: "setup", startMs: 30, endMs: 35 },
    { kind: "solve", startMs: 35, endMs: 95 },
    { kind: "collect", startMs: 95, endMs: 100 },
  ],
  timing: "partial",
  timingIssue: "Interrupted",
  pending: [{ kind: "tool", callId: "f".repeat(32), startMs: 90 }],
  calls: [
    {
      kind: "model",
      callId: "a".repeat(32),
      startMs: 36,
      endMs: 60,
      durationMs: 24,
      outcome: "ok",
      gatewayMs: 23,
      endpoint: "GPU0",
      inputTokens: 3,
      outputTokens: 2,
      waiting: 0,
      running: 2,
      gpuPct: 54,
      kvCachePct: 33,
      ttftMs: 5,
      tpotMs: 3,
    },
    { kind: "tool", callId: "b".repeat(32), startMs: 50, endMs: 70, durationMs: 20, outcome: "ok" },
    {
      kind: "tool",
      callId: "c".repeat(32),
      startMs: 69,
      endMs: 69,
      durationMs: 0.125,
      outcome: "ok",
    },
    {
      kind: "backoff",
      callId: "d".repeat(32),
      startMs: 71,
      endMs: 74,
      durationMs: 3,
      outcome: "ok",
    },
    {
      kind: "model",
      callId: "e".repeat(32),
      startMs: 74,
      endMs: 90,
      durationMs: 16,
      outcome: "timeout",
      attempt: 2,
      endpoint: "GPU2",
    },
  ],
};
const b: ScheduleRun = {
  id: "b",
  state: "running",
  phase: "solve",
  submittedMs: 5,
  leasedMs: 35,
  method: "GEPA",
  benchmark: "TB",
  round: 10,
  waits: [
    { reason: "starting", startMs: 15, endMs: 30 },
    { reason: "cpu", startMs: 30, endMs: 35 },
  ],
  spans: [{ kind: "solve", startMs: 35, endMs: 100 }],
  timing: "partial",
  pending: [{ kind: "model", callId: "d".repeat(32), startMs: 85 }],
  calls: [
    {
      kind: "model",
      callId: "a".repeat(32),
      startMs: 40,
      endMs: 70,
      durationMs: 30,
      outcome: "ok",
      endpoint: "GPU0",
      inputTokens: 4,
    },
  ],
};
const c: ScheduleRun = {
  id: "c",
  phase: "solve",
  submittedMs: 14,
  cancelledMs: 25,
  waits: [{ reason: "starting", startMs: 14, endMs: 25 }],
  spans: [],
};
const trace: ScheduleTrace = validateScheduleTrace({
  format: "orbit.schedule",
  version: 3,
  title: "Timing",
  startMs: 0,
  endMs: 100,
  runs: [a, b, c],
});
const index = buildScheduleIndex(trace);

it("filters whole runs consistently by candidate, model endpoint, task and result", () => {
  const options = filterOptions(trace.runs);
  expect(options.find((o) => o.key === "round")?.options).toEqual(["0", "10"]);
  expect(options.find((o) => o.key === "endpoint")?.options).toEqual(["GPU0", "GPU2"]);
  expect(matchingRuns(trace.runs, { result: "succeeded" })).toEqual([]);
  expect(matchingRuns(trace.runs, { result: "running" })).toEqual([b]);
  const runs = matchingRuns(trace.runs, {
    round: "0",
    method: "DGM",
    chain: "one",
    batch: "g",
    benchmark: "SWE",
    policy: "FIFO",
    endpoint: "GPU2",
    result: "invalid",
  });
  expect(runs).toEqual([a]);
  const filtered = { ...trace, runs };
  const view = buildScheduleIndex(filtered);
  expect(view.peak).toBe(1);
  expect(summarizeWindow(filtered, view, 0, 100)).toMatchObject({ runs: 1, held: 70, models: 2 });
});
it("clips queue, observed wait reasons and slot activity and measures three-way overlap once", () => {
  const s = summarizeWindow(trace, index, 12, 50);
  expect(s.queue).toEqual({ count: 3, total: 52, union: 23, overlap: 18 });
  expect(s.waits.get("starting")).toEqual({ count: 3, total: 44, union: 18, overlap: 16 });
  expect(s.unreported).toBe(3);
  expect(s.held).toBe(35);
  expect(s.stages.get("setup")?.total).toBe(5);
  expect(index.countsAt(32).starting).toBe(0);
  expect(s.calls.get("model")).toMatchObject({ count: 2, total: 24, union: 14, overlap: 10 });
  expect(s).toMatchObject({ clipped: 2, gateway: 0, models: 0, pending: 0, interrupted: 0 });
  expect(s.endpoints.size).toBe(0);
});
it("preserves raw calls and endpoint denominators including zero measurements", () => {
  const s = summarizeWindow(trace, index, 0, 100);
  expect(s).toMatchObject({
    held: 135,
    models: 3,
    gateway: 1,
    partial: 2,
    pending: 1,
    interrupted: 1,
    retries: 1,
    errors: 1,
  });
  expect([...s.stages.values()].reduce((sum, row) => sum + row.total, 0)).toBe(135);
  expect(s.calls.get("tool")).toEqual({ count: 2, total: 20.125, union: 20, overlap: 0 });
  expect(s.calls.get("backoff")?.total).toBe(3);
  expect(s.endpoints.get("GPU0")).toMatchObject({
    count: 2,
    modelMs: 54,
    samples: { inputTokens: { total: 7, count: 2 }, waiting: { total: 0, count: 1 } },
  });
  const html = renderToStaticMarkup(
    <WindowAnalysis trace={trace} index={index} from={0} to={100} />,
  );
  for (const text of ["1/3 requests", "GPU0", "GPU2", "Forwarded", "Retry backoff", "TTFT", "TPOT"])
    expect(html).toContain(text);
  const run = renderToStaticMarkup(
    <Inspector
      trace={trace}
      index={index}
      cursor={70}
      run={b}
      select={() => {}}
      focus={() => {}}
    />,
  );
  expect(run).toContain("Gateway unavailable");
  expect(run).toContain("Open at last observation");
});
it("looks up visible fragments, original start times and sub-millisecond call markers", () => {
  expect(callWindow(a.calls ?? [])).toMatchObject({
    count: 5,
    union: 53,
    overlap: 10,
    total: 63.125,
  });
  const clipped = index.spanAt(0, 66);
  expect(clipped).toMatchObject({
    kind: "tool",
    originalStartMs: 50,
    startMs: 60,
    endMs: 70,
    durationMs: 20,
  });
  expect(index.markerAt(0, 69)).toMatchObject({ callId: "c".repeat(32), durationMs: 0.125 });
  expect(index.markerAt(0, 70)).toBeUndefined();
  expect(index.spanAt(0, 69)).toBe(clipped);
  const stages = runStages(index, a);
  expect(stages[firstVisible(stages, 70)]?.startMs).toBe(70);
  expect(stages.every((s) => s.run === a)).toBe(true);
  expect(summarizeWindow(trace, index, 69, 70).calls.get("tool")).toMatchObject({
    count: 2,
    total: 1.125,
  });
  expect(summarizeWindow(trace, index, 70, 71).calls.size).toBe(0);
});
