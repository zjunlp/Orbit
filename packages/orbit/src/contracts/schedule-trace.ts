// Dependency-free wire format. The daemon and untrusted local files in Web use the same checks.
export const SCHEDULE_SPAN_KINDS = [
  "image",
  "prepare",
  "start",
  "solve",
  "verify",
  "model",
  "tool",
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
}

export interface ScheduleRun {
  id: string;
  jobId?: string;
  trialIds?: string[];
  task?: string;
  chain?: string;
  batch?: string;
  node?: string;
  phase: "solve" | "verify" | "run";
  state?: string;
  submittedMs: number;
  leasedMs?: number;
  releasedMs?: number;
  /** Terminal time for an attempt that never acquired a lease. */
  cancelledMs?: number;
  spans: ScheduleSpan[];
}

export interface ScheduleSeries {
  name: string;
  unit: string;
  points: [number, number][];
  maxGapMs?: number;
}

export interface ScheduleTrace {
  format: "orbit.schedule";
  version: 1;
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
  if (trace.version !== 1) fail("version", "only version 1 is supported");
  text(trace.title, "title");
  const start = integer(trace.startMs, "startMs", 0);
  const end = integer(trace.endMs, "endMs", start + 1);
  for (const key of ["capacity", "maxStarting"]) {
    if (trace[key] !== undefined) integer(trace[key], key, 1, limits.capacity);
  }

  const ids = new Set<string>();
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
    ]);
    unique(ids, run.id, `${path}.id`);
    for (const key of ["jobId", "task", "chain", "batch", "node", "state"]) {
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
    if (run.leasedMs === undefined) {
      if (run.releasedMs !== undefined || spans.length)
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
    for (const [j, raw] of spans.entries()) {
      const key = `${path}.spans[${j}]`;
      const span = record(raw, key, ["kind", "startMs", "endMs", "label"]);
      if (!SCHEDULE_SPAN_KINDS.some((kind) => span.kind === kind))
        fail(`${key}.kind`, "unsupported span kind");
      if (span.label !== undefined) text(span.label, `${key}.label`);
      const from = integer(span.startMs, `${key}.startMs`, cursor, stop);
      cursor = integer(span.endMs, `${key}.endMs`, from + 1, stop);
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
