import type { ScheduleRun, ScheduleTrace } from "@zjunlp/orbit/contracts";
import { validateScheduleTrace } from "@zjunlp/orbit/schedule-trace";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { buildScheduleIndex } from "../src/lib/schedule-index.ts";
import { callWindow } from "../src/pages/schedule/analysis.ts";
import { measureCalls, recordedStages } from "../src/pages/schedule/calls.ts";
import { Inspector } from "../src/pages/schedule/Inspector.tsx";

const solve = { kind: "solve" as const, startMs: 0, endMs: 60_000 };
const make = (fields: Partial<ScheduleRun> = {}): ScheduleRun => ({
  id: "selected",
  phase: "solve",
  submittedMs: 0,
  leasedMs: 0,
  releasedMs: 60_000,
  spans: [solve],
  ...fields,
});
const base = { kind: "model" as const, startMs: 0, callId: "a".repeat(32), outcome: "ok" as const };

function inspect(run: ScheduleRun, cursor = 0) {
  const trace: ScheduleTrace = validateScheduleTrace({
    format: "orbit.schedule",
    version: run.calls ? 2 : 1,
    title: "Agent timings",
    startMs: 0,
    endMs: 60_000,
    runs: [run, make({ id: "other", spans: [{ kind: "model", startMs: 0, endMs: 29_000 }] })],
  });
  return renderToStaticMarkup(
    <Inspector
      trace={trace}
      run={run}
      cursor={cursor}
      index={buildScheduleIndex(trace)}
      select={() => {}}
      focus={() => {}}
    />,
  );
}

it("reports legacy inline spans for the selected run across the full snapshot", () => {
  const html = inspect(
    make({
      spans: [
        { kind: "model", startMs: 0, endMs: 24_000 },
        { kind: "tool", startMs: 24_000, endMs: 33_000 },
        { kind: "model", startMs: 33_000, endMs: 50_000 },
      ],
    }),
  );
  for (const text of [
    "Coverage unknown",
    "Model wait",
    "41 s",
    "2 calls",
    "Tool execution",
    "9 s",
    "1 call",
  ])
    expect(html).toContain(text);
  expect(html).not.toContain("29 s");
});

it("does not turn unavailable measurements into zeroes", () => {
  expect(inspect(make())).toContain("No model or tool timing");
  const partial = inspect(
    make({ timing: "partial", calls: [{ ...base, endMs: 25, durationMs: 25 }] }),
  );
  expect(partial).toContain("25 ms");
  expect(partial).toContain("Not recorded");
  expect(partial).not.toContain("0 calls");
});

it("uses monotonic elapsed time and never adds forwarded time to model wait", () => {
  const run = make({
    timing: "partial",
    calls: [
      { ...base, gatewayMs: 12250, durationMs: 23999.5, endMs: 24000, outcome: "timeout" },
      {
        ...base,
        callId: "b".repeat(32),
        attempt: 2,
        startMs: 24_000,
        durationMs: 17000.25,
        endMs: 41000,
      },
      {
        ...base,
        kind: "tool",
        callId: "c".repeat(32),
        startMs: 41_000,
        durationMs: 9000,
        endMs: 50_000,
      },
    ],
  });
  expect(measureCalls(run)).toEqual({
    model: { count: 2, ms: 40999.75 },
    tool: { count: 1, ms: 9000 },
    gateway: { count: 1, ms: 12250 },
    backoff: { count: 0, ms: 0 },
    retries: 1,
    unsuccessful: 1,
  });
  const html = inspect(run);
  for (const text of [
    "Partial timing",
    "1 retry",
    "1 unsuccessful",
    "timeout",
    "Attempt 2",
    "12.25 s",
    "1/2 calls",
    base.callId,
  ])
    expect(html).toContain(text);
});

it("shows zero if measured and preserves small calls", () => {
  const html = inspect(
    make({ timing: "complete", calls: [{ ...base, kind: "tool", endMs: 1, durationMs: 0.325 }] }),
  );
  expect(html).toContain("0 calls");
  expect(html).toContain("0 ms");
  expect(html).toContain("0.325 ms");
  expect(html).not.toContain("Not recorded");
});

it("keeps concurrent and zero-length raw calls, avoiding duplicate projected time", () => {
  const run = make({
    timing: "complete",
    calls: [
      { ...base, callId: "1".repeat(32), durationMs: 0, endMs: 0 },
      { ...base, callId: "2".repeat(32), durationMs: 2.15, endMs: 2 },
      { ...base, callId: "3".repeat(32), durationMs: 3.8, endMs: 4 },
      { ...base, callId: "4".repeat(32), kind: "tool", durationMs: 8, endMs: 8 },
    ],
  });
  const totals = measureCalls(run);
  expect(totals.model.count).toBe(3);
  expect(totals.model.ms).toBeCloseTo(5.95);
  expect(totals.tool).toEqual({ count: 1, ms: 8 });
  const rows = recordedStages(run, [
    { kind: "model", startMs: 0, endMs: 4 },
    { kind: "tool", startMs: 4, endMs: 8 },
  ]);
  expect(rows).toEqual(run.calls);
  expect(callWindow(rows).overlap).toBe(4);
  expect(callWindow(run.spans).overlap).toBe(0);
  const html = inspect(run);
  expect(html).toContain("Some calls overlap");
  expect(html).toContain("5.95 ms");
});
