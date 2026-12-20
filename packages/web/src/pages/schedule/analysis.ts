import type { ScheduleRun, ScheduleSpan, ScheduleTrace } from "@zjunlp/orbit/contracts";
import { firstVisible, type ScheduleIndex } from "../../lib/schedule-index.ts";
import { type CallKind, elapsedMs, isCall } from "./calls.ts";

export const dimensions = [
  "benchmark",
  "method",
  "chain",
  "batch",
  "policy",
  "round",
  "endpoint",
  "result",
] as const;
export type Dimension = (typeof dimensions)[number];
export type Filters = Partial<Record<Dimension, string>>;

function field(row: ScheduleRun, key: Exclude<Dimension, "endpoint">) {
  if (key === "result") return row.result ?? row.state;
  return row[key]?.toString();
}

export function filterOptions(runs: ScheduleRun[]) {
  const collator = new Intl.Collator(undefined, { numeric: true });
  return dimensions.flatMap((key) => {
    const values = new Set<string>();
    for (const run of runs) {
      if (key === "endpoint") {
        for (const call of run.calls ?? []) if (call.endpoint) values.add(call.endpoint);
      } else {
        const value = field(run, key);
        if (value !== undefined) values.add(value);
      }
    }
    return values.size ? [{ key, options: [...values].sort(collator.compare) }] : [];
  });
}

export function matchingRuns(rows: ScheduleRun[], filters: Filters) {
  const active = dimensions.filter((key) => filters[key]);
  if (!active.length) return rows;
  return rows.filter((run) =>
    active.every((key) =>
      key === "endpoint"
        ? run.calls?.some((c) => c.endpoint === filters.endpoint)
        : field(run, key) === filters[key],
    ),
  );
}

export interface Elapsed {
  total: number;
  union: number;
  overlap: number;
  count: number;
}

// A sweep over sorted edges measures concurrent wall time once, even at depth > 2.
function intervals() {
  const starts: number[] = [],
    ends: number[] = [];
  let total = 0;
  return {
    add(start: number, end: number, elapsed = end - start) {
      starts.push(start);
      ends.push(end);
      total += elapsed;
    },
    finish(): Elapsed {
      const sortedStarts = Float64Array.from(starts).sort();
      const sortedEnds = Float64Array.from(ends).sort();
      let i = 0,
        j = 0,
        last = 0,
        union = 0,
        overlap = 0;
      while (j < ends.length) {
        const start = sortedStarts[i] ?? Infinity,
          end = sortedEnds[j] as number;
        const time = Math.min(start, end);
        if (i > j) union += time - last;
        if (i - j >= 2) overlap += time - last;
        last = time;
        if (start <= end) i++;
        else j++;
      }
      return { total, union, overlap, count: starts.length };
    },
  };
}

export function callWindow(records: ScheduleSpan[]) {
  const measured = intervals();
  for (const call of records)
    if (isCall(call)) measured.add(call.startMs, call.endMs, elapsedMs(call));
  return measured.finish();
}

function bucketMap<K>() {
  const groups = new Map<K, ReturnType<typeof intervals>>();
  return {
    add(key: K, from: number, to: number, elapsed?: number) {
      const row = groups.get(key) ?? intervals();
      row.add(from, to, elapsed);
      groups.set(key, row);
    },
    finish() {
      return new Map([...groups].map(([key, row]) => [key, row.finish()] as const));
    },
  };
}

export const endpointMetrics = [
  "gatewayMs",
  "inputTokens",
  "outputTokens",
  "waiting",
  "running",
  "gpuPct",
  "kvCachePct",
  "ttftMs",
  "tpotMs",
] as const;
type Metric = (typeof endpointMetrics)[number];
type Samples = Partial<Record<Metric, { total: number; count: number }>>;
interface Endpoint {
  count: number;
  modelMs: number;
  samples: Samples;
}

function observe(endpoints: Map<string, Endpoint>, call: ScheduleSpan) {
  const key = call.endpoint ?? "(unknown)";
  const row: Endpoint = endpoints.get(key) ?? { count: 0, modelMs: 0, samples: {} };
  row.count++;
  row.modelMs += elapsedMs(call);
  for (const field of endpointMetrics) {
    const value = call[field];
    if (value === undefined) continue;
    const sample = row.samples[field] ?? { total: 0, count: 0 };
    sample.total += value;
    sample.count++;
    row.samples[field] = sample;
  }
  endpoints.set(key, row);
}

export function summarizeWindow(
  trace: ScheduleTrace,
  index: ScheduleIndex,
  from: number,
  to: number,
) {
  const queued = intervals(),
    waits = bucketMap<string>(),
    stages = bucketMap<ScheduleSpan["kind"]>();
  const calls = bucketMap<CallKind>(),
    endpoints = new Map<string, Endpoint>();
  let held = 0,
    runs = 0,
    eligible = 0,
    complete = 0,
    partial = 0,
    legacy = 0,
    pending = 0,
    interrupted = 0,
    recordedWait = 0;
  let models = 0,
    gateway = 0,
    clipped = 0,
    errors = 0,
    outcomes = 0,
    retries = 0;
  for (const lane of index.lanes) {
    for (let j = firstVisible(lane, from); j < lane.length; j++) {
      const span = lane[j];
      if (!span || span.startMs >= to) break;
      const start = Math.max(from, span.startMs),
        end = Math.min(to, span.endMs);
      held += end - start;
      stages.add(span.kind, start, end);
    }
  }
  for (const run of trace.runs) {
    if (run.submittedMs >= to || (run.releasedMs ?? run.cancelledMs ?? trace.endMs) <= from)
      continue;
    runs++;
    const start = Math.max(run.submittedMs, from);
    const end = Math.min(run.leasedMs ?? run.cancelledMs ?? trace.endMs, to);
    if (start < end) {
      queued.add(start, end);
      for (const wait of run.waits ?? []) {
        const a = Math.max(wait.startMs, start),
          b = Math.min(wait.endMs, end);
        if (b > a) {
          waits.add(wait.reason, a, b);
          recordedWait += b - a;
        }
      }
    }
    if (run.leasedMs === undefined || run.leasedMs >= to) continue;
    const records = run.calls ?? run.spans;
    if (
      run.phase !== "verify" &&
      run.spans.some(
        (s) =>
          (s.kind === "solve" || s.kind === "run" || isCall(s)) && s.startMs < to && s.endMs > from,
      )
    ) {
      eligible++;
      if (run.timing === "complete") complete++;
      else if (run.timing === "partial") partial++;
      else if (records.some(isCall)) legacy++;
    }
    for (const event of run.pending ?? []) {
      if (event.startMs < from || event.startMs >= to) continue;
      if (isInterrupted(run)) interrupted++;
      else pending++;
    }
    for (const call of records) {
      if (call.startMs >= to) break;
      if (!isCall(call) || (call.endMs <= from && call.startMs < from)) continue;
      const a = Math.max(from, call.startMs),
        b = Math.min(to, call.endMs);
      const whole = a === call.startMs && b === call.endMs;
      calls.add(call.kind, a, b, whole ? elapsedMs(call) : b - a);
      if (!whole) {
        clipped++;
        continue;
      }
      if (call.outcome) {
        outcomes++;
        if (call.outcome !== "ok") errors++;
      }
      if (call.kind === "model") {
        models++;
        if ((call.attempt ?? 1) > 1) retries++;
        if (call.gatewayMs !== undefined) gateway++;
        observe(endpoints, call);
      }
    }
  }
  const queue = queued.finish();
  return {
    held,
    runs,
    eligible,
    complete,
    partial,
    legacy,
    pending,
    interrupted,
    models,
    gateway,
    clipped,
    errors,
    outcomes,
    retries,
    queue,
    unreported: queue.total - recordedWait,
    waits: waits.finish(),
    stages: stages.finish(),
    calls: calls.finish(),
    endpoints,
  };
}

export function isInterrupted(run: ScheduleRun) {
  return (
    run.releasedMs !== undefined ||
    ["failed", "cancelled", "succeeded", "timeout", "invalid", "mixed"].includes(
      run.result ?? run.state ?? "",
    )
  );
}
