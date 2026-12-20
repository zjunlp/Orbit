import {
  SCHEDULE_TRACE_LIMITS as limits,
  validateScheduleTrace,
} from "@zjunlp/orbit/schedule-trace";
import { describe, expect, it } from "vitest";
import { type ScheduleRun, ScheduleTrace, ScheduleTraceRequest } from "../src/contracts/index.ts";

const leased: ScheduleRun = {
  id: "solve",
  phase: "solve",
  jobId: "a",
  trialIds: ["x", "y"],
  submittedMs: 10,
  leasedMs: 12,
  releasedMs: 20,
  spans: [
    { kind: "image", startMs: 12, endMs: 13 },
    { kind: "start", startMs: 13, endMs: 14 },
    { kind: "model", label: "inference", startMs: 17, endMs: 20 },
  ],
};
const queued: ScheduleRun = { id: "queued", phase: "run", submittedMs: 10, spans: [] };
const series = {
  name: "GPU",
  unit: "%",
  maxGapMs: 2,
  points: [
    [10, 0],
    [22, 87.5],
  ],
};
const base: ScheduleTrace = {
  format: "orbit.schedule",
  version: 1,
  title: "Test",
  startMs: 10,
  endMs: 22,
  runs: [],
};

function reject(patch: object, path: string) {
  const value = { ...base, ...patch };
  expect(() => validateScheduleTrace(value)).toThrow(path);
  const result = ScheduleTrace.safeParse(value);
  expect(result.success).toBe(false);
  expect(result.error?.issues[0]?.message).toContain(path);
}

it("validates v2 timing and rejects misleading or extraneous data", () => {
  const a = {
    kind: "model",
    startMs: 11,
    endMs: 15,
    callId: "a".repeat(32),
    durationMs: 4,
    gatewayMs: 3,
    attempt: 1,
    outcome: "ok",
  };
  const r = {
    id: "test",
    phase: "solve",
    submittedMs: 10,
    leasedMs: 10,
    spans: [{ kind: "solve", startMs: 11, endMs: 15 }],
    timing: "complete",
    calls: [a],
  };
  const value = { ...base, version: 2, runs: [r] };
  expect(ScheduleTrace.parse(value)).toEqual(value);
  reject({ runs: [r] }, "runs[0]");
  for (const invalid of [
    { gatewayMs: 30 },
    { durationMs: -5 },
    { kind: "tool" },
    { callId: "content" },
    { outcome: "?" },
    { attempt: 0 },
    { endMs: 16 },
    { startMs: 10 },
    { secret: "text" },
  ]) {
    reject({ version: 2, runs: [{ ...r, calls: [{ ...a, ...invalid }] }] }, "runs[0].calls[0]");
  }
  reject({ version: 2, runs: [{ ...r, calls: [a, a] }] }, "duplicate");
  reject({ version: 2, runs: [{ ...r, timing: "unknown" }] }, "timing");
  reject({ version: 2, runs: [{ ...r, calls: undefined }] }, "calls");
  reject(
    { version: 2, runs: [{ ...r, spans: [{ kind: "cleanup", startMs: 11, endMs: 15 }] }] },
    "calls",
  );
});
describe("schedule trace v1", () => {
  it("preserves sparse observations, unfinished leases, and queues across a JSON round trip", () => {
    const value = JSON.parse(
      JSON.stringify({
        ...base,
        capacity: 1,
        maxStarting: 2,
        runs: [
          queued,
          leased,
          { ...queued, id: "cancel", cancelledMs: 10 },
          { ...queued, id: "open", phase: "verify", leasedMs: 13 },
          { ...queued, id: "last", leasedMs: 22, releasedMs: 22 },
        ],
        series: [series, { name: "count", unit: "", points: [] }],
      }),
    );
    expect(validateScheduleTrace(value)).toBe(value);
    expect(ScheduleTrace.parse(value)).toEqual(value);
    expect(ScheduleTrace.parse(base)).toEqual(base);
  });

  it("checks the envelope and limits without reflecting untrusted data", () => {
    for (const [key, value] of Object.entries({
      format: "x",
      version: 4,
      title: "x\n",
      startMs: -1,
      endMs: 10,
      capacity: 0,
      maxStarting: limits.capacity + 1,
      runs: new Array(limits.runs + 1),
      series: new Array(limits.series + 1),
    }))
      reject({ [key]: value }, key);
    reject({ endMs: 8_640_000_000_000_001 }, "endMs");
    reject({ runs: [{ ...leased, spans: new Array(limits.spans + 1) }] }, "runs[0].spans");
    reject({ series: [{ ...series, points: new Array(limits.points + 1) }] }, "series[0].points");
    expect(() => validateScheduleTrace({ ...base, "private key": "private value" })).toThrow(
      /^Invalid schedule trace at \$: unexpected field$/,
    );
  });

  it("rejects inconsistent queue and lease lifecycles", () => {
    reject({ runs: [queued, queued] }, "runs[1].id");
    reject({ runs: [{ ...queued, trialIds: ["a", "a"] }] }, "runs[0].trialIds[1]");
    for (const run of [
      { ...queued, phase: "other" },
      { ...queued, submittedMs: 23 },
      { ...queued, cancelledMs: 9 },
      { ...queued, releasedMs: 15 },
      { ...queued, spans: leased.spans },
      { ...leased, leasedMs: 9 },
      { ...leased, releasedMs: 23 },
      { ...leased, cancelledMs: 20 },
      { ...leased, releasedMs: 11 },
      { ...leased, task: 0 },
      { ...leased, extra: "x" },
    ])
      reject({ runs: [run] }, "runs[0]");
  });

  it("requires ordered positive spans inside each lease", () => {
    const span = { kind: "solve", startMs: 14, endMs: 15 };
    for (const patch of [
      { startMs: 11 },
      { startMs: 14.5 },
      { endMs: 14 },
      { endMs: 21 },
      { kind: "other" },
      { label: null },
    ])
      reject({ runs: [{ ...leased, spans: [{ ...span, ...patch }] }] }, "runs[0].spans[0]");
    reject({ runs: [{ ...leased, spans: [span, span] }] }, "runs[0].spans[1].startMs");
  });

  it("rejects ambiguous series and invalid samples", () => {
    reject({ series: [series, series] }, "series[1].name");
    reject({ series: [{ ...series, maxGapMs: 0 }] }, "series[0].maxGapMs");
    for (const point of [
      [9, 0],
      [10, 0],
      [23, 0],
      [11, Infinity],
      [11, null],
      [11, 0, 1],
    ]) {
      reject({ series: [{ ...series, points: [[10, 0], point] }] }, "series[0].points[1]");
    }
  });

  it("bounds export requests and rejects duplicate jobs and unexpected fields", () => {
    const request = { jobIds: ["a", "b"], title: "Example", capacity: 36, maxStarting: 8 };
    expect(ScheduleTraceRequest.parse(request)).toEqual(request);
    for (const patch of [
      { jobIds: [] },
      { jobIds: ["a", "a"] },
      { jobIds: [" "] },
      { jobIds: Array.from({ length: limits.jobs + 1 }, (_, i) => String(i)) },
      { title: "a".repeat(limits.text + 1) },
      { title: "a\n" },
      { capacity: 0 },
      { maxStarting: 1.2 },
      { path: "." },
    ])
      expect(ScheduleTraceRequest.safeParse({ ...request, ...patch }).success).toBe(false);
  });
});

it("checks extended metrics, queue records and pending calls in v3 only", () => {
  const call = {
    kind: "model",
    callId: "a".repeat(32),
    startMs: 14,
    endMs: 17,
    durationMs: 3,
    outcome: "ok",
    endpoint: "gpu-1",
    gatewayMs: 2,
    running: 2,
    waiting: 0,
    inputTokens: 12,
    outputTokens: 1,
    kvCachePct: 0,
    gpuPct: 100,
    ttftMs: 1,
    tpotMs: 1.25,
  };
  const pending = { kind: "tool", callId: "b".repeat(32), startMs: 18 };
  const wait = { startMs: 10, endMs: 12, reason: "starting" };
  const r = {
    ...leased,
    benchmark: "test",
    policy: "fifo",
    round: 0,
    result: "timeout",
    startingUntilMs: 13,
    spans: [
      { kind: "setup", startMs: 12, endMs: 14 },
      { kind: "solve", startMs: 14, endMs: 20 },
    ],
    waits: [wait],
    timing: "partial",
    calls: [call],
    pending: [pending],
  };
  const v3 = { ...base, version: 3, runs: [r] };
  expect(ScheduleTrace.parse(v3)).toEqual(v3);
  reject({ version: 2, runs: [r] }, "runs[0]");
  for (const patch of [
    { gpuPct: 101 },
    { waiting: -1 },
    { ttftMs: 7 },
    { endpoint: "agent/private" },
    { endpoint: "a\nb" },
    { inputTokens: 1.2 },
    { kind: "tool" },
    { endpoint: null },
  ]) {
    reject({ version: 3, runs: [{ ...r, calls: [{ ...call, ...patch }] }] }, "calls[0]");
  }
  for (const patch of [
    { pending: [{ ...pending, callId: call.callId }] },
    { pending: [{ ...pending, startMs: 20 }] },
    { pending: [{ ...pending, command: "sensitive" }] },
    { pending: [{ ...pending, kind: "run" }] },
    { timing: "complete" },
    { round: -1 },
    { startingUntilMs: 21 },
    { waits: [wait, wait] },
    { waits: [{ ...wait, endMs: 13 }] },
    { waits: [{ ...wait, reason: "raw diagnostic" }] },
  ])
    reject({ version: 3, runs: [{ ...r, ...patch }] }, "runs[0]");
  expect(ScheduleTraceRequest.safeParse({ jobIds: ["test"], fromMs: 2, toMs: 2 }).success).toBe(
    false,
  );
});
