// Dependency-free wire format. The daemon and untrusted local files in Web use the same checks.
export const SCHEDULE_SPAN_KINDS = [
  "image",
  "prepare",
  "start",
  "solve",
  "verify",
  "model",
  "tool",
  "backoff",
  "setup",
  "collect",
  "finish",
  "cleanup",
  "run",
  "unknown",
] as const;

export interface ScheduleSpan {
  kind: (typeof SCHEDULE_SPAN_KINDS)[number];
  startMs: number;
  endMs: number;
  label?: string;
  callId?: string;
  durationMs?: number;
  gatewayMs?: number;
  outcome?: "ok" | "error" | "timeout" | "cancelled";
  attempt?: number;
  endpoint?: string;
  inputTokens?: number;
  outputTokens?: number;
  running?: number;
  waiting?: number;
  kvCachePct?: number;
  gpuPct?: number;
  ttftMs?: number;
  tpotMs?: number;
}

export interface ScheduleCall extends ScheduleSpan {
  kind: "model" | "tool" | "backoff";
  callId: string;
  durationMs: number;
  outcome: "ok" | "error" | "timeout" | "cancelled";
}

export const SCHEDULE_WAIT_REASONS = [
  "starting",
  "concurrency",
  "cpu",
  "memory",
  "quota",
  "gpu",
  "other",
] as const;
export interface ScheduleWait {
  startMs: number;
  endMs: number;
  reason: (typeof SCHEDULE_WAIT_REASONS)[number];
}

export type SchedulePending = Pick<ScheduleCall, "kind" | "callId" | "startMs">;

export interface ScheduleRun {
  id: string;
  jobId?: string;
  trialIds?: string[];
  task?: string;
  chain?: string;
  batch?: string;
  benchmark?: string;
  method?: string;
  policy?: string;
  round?: number;
  result?: string;
  waits?: ScheduleWait[];
  pending?: SchedulePending[];
  timingIssue?: string;
  node?: string;
  phase: "solve" | "verify" | "run";
  state?: string;
  submittedMs: number;
  leasedMs?: number;
  /** Process launches may occupy the start gate until the first Compose environment is up. */
  startingUntilMs?: number;
  releasedMs?: number;
  /** Terminal time for an attempt that never acquired a lease. */
  cancelledMs?: number;
  spans: ScheduleSpan[];
  timing?: "complete" | "partial";
  calls?: ScheduleCall[];
}

export interface ScheduleSeries {
  name: string;
  unit: string;
  points: [number, number][];
  maxGapMs?: number;
}

export interface ScheduleTrace {
  format: "orbit.schedule";
  version: 1 | 2 | 3;
  title: string;
  startMs: number;
  endMs: number;
  capacity?: number;
  maxStarting?: number;
  runs: ScheduleRun[];
  series?: ScheduleSeries[];
}

export const SCHEDULE_TRACE_LIMITS = {
  jobs: 256,
  text: 512,
  capacity: 100_000,
  runs: 100_000,
  spans: 1_000_000,
  callsPerRun: 4096,
  calls: 1_000_000,
  series: 64,
  points: 1_000_000,
} as const;

const MAX_MS = 8_640_000_000_000_000;
const limits = SCHEDULE_TRACE_LIMITS;

function fail(path: string, problem: string): never {
  throw new Error(`Invalid schedule trace at ${path}: ${problem}`);
}

function record(value: unknown, path: string, fields: string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(path, "expected an object");
  for (const key of Object.keys(value)) {
    if (!fields.includes(key)) fail(path, "unexpected field");
  }
  return value as Record<string, unknown>;
}

function array(value: unknown, path: string, max: number): unknown[] {
  if (!Array.isArray(value)) fail(path, "expected an array");
  if (value.length > max) fail(path, "too many entries");
  return value;
}

function text(value: unknown, path: string): string {
  if (
    typeof value !== "string" ||
    value.length > limits.text ||
    !value.trim() ||
    /\p{Cc}/u.test(value)
  )
    fail(path, `expected 1–${limits.text} characters without control characters`);
  return value;
}

function integer(value: unknown, path: string, min: number, max = MAX_MS): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max)
    fail(path, `expected an integer in [${min}, ${max}]`);
  return value;
}

function unique(ids: Set<string>, value: unknown, path: string) {
  const id = text(value, path);
  if (ids.has(id)) fail(path, "duplicate identifier");
  ids.add(id);
}

function elapsed(value: unknown, path: string, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > max)
    fail(path, "expected a finite elapsed time within the call");
  return value;
}

const metrics = [
  "endpoint",
  "inputTokens",
  "outputTokens",
  "running",
  "waiting",
  "kvCachePct",
  "gpuPct",
  "ttftMs",
  "tpotMs",
];
export function validateSchedulePending(value: unknown, path = "pending"): SchedulePending {
  const item = record(value, path, ["kind", "callId", "startMs"]);
  if (!["model", "tool", "backoff"].some((k) => k === item.kind)) fail(path, "invalid activity");
  if (typeof item.callId !== "string" || !/^[a-f0-9]{32}$/.test(item.callId))
    fail(path, "invalid call ID");
  integer(item.startMs, path, 0);
  return value as SchedulePending;
}

/** Compact, payload-free record shared with the workspace solver. */
export function validateScheduleCall(value: unknown, path = "call", extended = true): ScheduleCall {
  const item = record(value, path, [
    "kind",
    "callId",
    "startMs",
    "endMs",
    "durationMs",
    "outcome",
    "gatewayMs",
    "attempt",
    ...(extended ? metrics : []),
  ]);
  if (item.kind !== "model" && item.kind !== "tool" && !(extended && item.kind === "backoff"))
    fail(`${path}.kind`, "expected a model, tool or backoff call");
  if (typeof item.callId !== "string" || !/^[a-f0-9]{32}$/.test(item.callId))
    fail(`${path}.callId`, "expected a lowercase 128-bit ID");
  if (!["ok", "error", "timeout", "cancelled"].some((v) => v === item.outcome))
    fail(`${path}.outcome`, "invalid outcome");
  const start = integer(item.startMs, `${path}.startMs`, 0);
  const end = integer(item.endMs, `${path}.endMs`, start);
  const duration = elapsed(item.durationMs, `${path}.durationMs`, end - start + 2);
  if (Math.abs(duration - (end - start)) > 2) fail(`${path}.durationMs`, "inconsistent clocks");
  if (item.gatewayMs !== undefined) {
    if (item.kind !== "model") fail(`${path}.gatewayMs`, "only model calls have a gateway");
    elapsed(item.gatewayMs, `${path}.gatewayMs`, duration + 1);
  }
  if (item.attempt !== undefined) integer(item.attempt, `${path}.attempt`, 1, limits.callsPerRun);
  if (extended)
    for (const key of metrics) {
      const metric = item[key];
      if (metric === undefined) continue;
      const field = `${path}.${key}`;
      if (item.kind !== "model") fail(field, "only model calls have inference measurements");
      if (key === "endpoint") {
        if (typeof metric !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,31}$/.test(metric))
          fail(field, "invalid endpoint label");
      } else if (key === "gpuPct" || key === "kvCachePct") elapsed(metric, field, 100);
      else if (key === "ttftMs" || key === "tpotMs") elapsed(metric, field, duration + 1);
      else integer(metric, field, 0, 2147483647);
    }
  return value as ScheduleCall;
}

function checkCalls(
  raw: unknown[],
  spans: unknown[],
  path: string,
  extended: boolean,
  calls: Set<string>,
  pending = false,
) {
  let previous = 0;
  let index = 0;
  for (const [i, value] of raw.entries()) {
    const field = `${path}.${pending ? "pending" : "calls"}[${i}]`;
    const call = pending
      ? validateSchedulePending(value, field)
      : validateScheduleCall(value, field, extended);
    unique(calls, call.callId, `${field}.callId`);
    if (call.startMs < previous) fail(field, "calls must be ordered by start time");
    previous = call.startMs;
    while (index < spans.length) {
      const span = spans[index] as ScheduleSpan;
      if ((span.kind === "solve" || span.kind === "run") && span.endMs > call.startMs) break;
      index++;
    }
    const span = spans[index] as ScheduleSpan | undefined;
    if (
      !span ||
      span.startMs > call.startMs ||
      (!pending && (call as ScheduleCall).endMs > span.endMs)
    )
      fail(field, "call must be inside a solve or run interval");
  }
}

/** Epoch milliseconds, half-open intervals. Unknown periods between observed spans are allowed. */
export function validateScheduleTrace(value: unknown): ScheduleTrace {
  const trace = record(value, "$", [
    "format",
    "version",
    "title",
    "startMs",
    "endMs",
    "capacity",
    "maxStarting",
    "runs",
    "series",
  ]);
  if (trace.format !== "orbit.schedule") fail("format", "expected orbit.schedule");
  if (trace.version !== 1 && trace.version !== 2 && trace.version !== 3)
    fail("version", "only versions 1 to 3 are supported");
  const extended = trace.version === 3;
  text(trace.title, "title");
  const start = integer(trace.startMs, "startMs", 0);
  const end = integer(trace.endMs, "endMs", start + 1);
  for (const key of ["capacity", "maxStarting"]) {
    if (trace[key] !== undefined) integer(trace[key], key, 1, limits.capacity);
  }

  const ids = new Set<string>();
  let remainingCalls: number = limits.calls;
  let remainingSpans: number = limits.spans;
  for (const [i, item] of array(trace.runs, "runs", limits.runs).entries()) {
    const path = `runs[${i}]`;
    const run = record(item, path, [
      "id",
      "jobId",
      "trialIds",
      "task",
      "chain",
      "batch",
      "node",
      "phase",
      "state",
      "submittedMs",
      "leasedMs",
      "releasedMs",
      "cancelledMs",
      "spans",
      ...(trace.version !== 1 ? ["timing", "calls"] : []),
      ...(extended
        ? [
            "benchmark",
            "method",
            "policy",
            "result",
            "round",
            "timingIssue",
            "waits",
            "pending",
            "startingUntilMs",
          ]
        : []),
    ]);
    unique(ids, run.id, `${path}.id`);
    for (const key of [
      "jobId",
      "task",
      "chain",
      "batch",
      "node",
      "state",
      "benchmark",
      "method",
      "policy",
      "result",
      "timingIssue",
    ]) {
      if (run[key] !== undefined) text(run[key], `${path}.${key}`);
    }
    if (run.trialIds !== undefined) {
      const trials = new Set<string>();
      const list = array(run.trialIds, `${path}.trialIds`, limits.runs);
      for (const [j, trial] of list.entries()) unique(trials, trial, `${path}.trialIds[${j}]`);
    }
    if (run.phase !== "solve" && run.phase !== "verify" && run.phase !== "run")
      fail(`${path}.phase`, "expected solve, verify or run");
    const submitted = integer(run.submittedMs, `${path}.submittedMs`, start, end);
    const spans = array(run.spans, `${path}.spans`, remainingSpans);
    remainingSpans -= spans.length;
    if (run.round !== undefined) integer(run.round, `${path}.round`, 0);
    if (run.waits !== undefined) {
      const waits = array(run.waits, `${path}.waits`, remainingSpans);
      remainingSpans -= waits.length;
      let previous = submitted;
      const stop = integer(
        run.leasedMs !== undefined
          ? run.leasedMs
          : run.cancelledMs === undefined
            ? end
            : run.cancelledMs,
        path,
        submitted,
        end,
      );
      for (const [j, w] of waits.entries()) {
        const k = `${path}.waits[${j}]`;
        const wait = record(w, k, ["startMs", "endMs", "reason"]);
        if (!SCHEDULE_WAIT_REASONS.some((r) => r === wait.reason)) fail(k, "unknown wait reason");
        const from = integer(wait.startMs, k, previous, stop);
        previous = integer(wait.endMs, k, from + 1, stop);
      }
    }
    if (run.leasedMs === undefined) {
      if (
        run.releasedMs !== undefined ||
        spans.length ||
        run.calls !== undefined ||
        run.timing !== undefined ||
        run.timingIssue !== undefined ||
        run.pending !== undefined ||
        run.startingUntilMs !== undefined
      )
        fail(path, "spans and release require a lease");
      if (run.cancelledMs !== undefined)
        integer(run.cancelledMs, `${path}.cancelledMs`, submitted, end);
      continue;
    }
    if (run.cancelledMs !== undefined) fail(path, "a leased run cannot have cancelledMs");
    let cursor = integer(run.leasedMs, `${path}.leasedMs`, submitted, end);
    const stop =
      run.releasedMs === undefined
        ? end
        : integer(run.releasedMs, `${path}.releasedMs`, cursor, end);
    if (run.startingUntilMs !== undefined)
      integer(run.startingUntilMs, `${path}.startingUntilMs`, cursor, stop);
    for (const [j, raw] of spans.entries()) {
      const key = `${path}.spans[${j}]`;
      const span = record(raw, key, ["kind", "startMs", "endMs", "label"]);
      if (
        !SCHEDULE_SPAN_KINDS.some((kind) => span.kind === kind) ||
        (!extended && ["setup", "collect", "backoff"].some((k) => k === span.kind))
      )
        fail(`${key}.kind`, "unsupported span kind");
      if (span.label !== undefined) text(span.label, `${key}.label`);
      const from = integer(span.startMs, `${key}.startMs`, cursor, stop);
      cursor = integer(span.endMs, `${key}.endMs`, from + 1, stop);
    }
    if (run.pending !== undefined && run.timing !== "partial")
      fail(path, "pending calls require partial timing");
    if (run.timingIssue !== undefined && run.timing === "complete")
      fail(path, "complete timing cannot have an issue");
    if (run.calls !== undefined || run.timing !== undefined) {
      if (run.timing !== "partial" && run.timing !== "complete")
        fail(`${path}.timing`, "expected partial or complete");
      if (spans.some((v) => ["model", "tool", "backoff"].includes((v as ScheduleSpan).kind)))
        fail(path, "use either calls or inline model/tool spans");
      const calls = array(run.calls, `${path}.calls`, Math.min(remainingCalls, limits.callsPerRun));
      remainingCalls -= calls.length;
      const pending =
        run.pending === undefined
          ? []
          : array(
              run.pending,
              `${path}.pending`,
              Math.min(remainingCalls, limits.callsPerRun - calls.length),
            );
      remainingCalls -= pending.length;
      const callIds = new Set<string>();
      checkCalls(calls, spans, path, extended, callIds);
      checkCalls(pending, spans, path, extended, callIds, true);
    }
  }

  const names = new Set<string>();
  let remainingPoints: number = limits.points;
  const series = trace.series === undefined ? [] : array(trace.series, "series", limits.series);
  for (const [i, item] of series.entries()) {
    const path = `series[${i}]`;
    const row = record(item, path, ["name", "unit", "maxGapMs", "points"]);
    unique(names, row.name, `${path}.name`);
    if (row.unit !== "") text(row.unit, `${path}.unit`);
    if (row.maxGapMs !== undefined) integer(row.maxGapMs, `${path}.maxGapMs`, 1);
    const points = array(row.points, `${path}.points`, remainingPoints);
    remainingPoints -= points.length;
    let prev = start - 1;
    for (const [j, p] of points.entries()) {
      const key = `${path}.points[${j}]`;
      if (!Array.isArray(p) || p.length !== 2 || !Number.isFinite(p[1]))
        fail(key, "expected [timeMs, finite value]");
      prev = integer(p[0], `${key}[0]`, prev + 1, end);
    }
  }
  return value as ScheduleTrace;
}
