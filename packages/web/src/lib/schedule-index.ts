import type { ScheduleRun, ScheduleSpan, ScheduleTrace } from "@zjunlp/orbit/contracts";

export interface LaneSpan extends ScheduleSpan {
  run: ScheduleRun;
  originalStartMs?: number;
}

export interface ScheduleCount {
  timeMs: number;
  occupied: number;
  starting: number;
  queued: number;
  cleanup: number;
}

export interface ScheduleIndex {
  lanes: LaneSpan[][];
  markers: Map<number, LaneSpan[]>;
  markerAt(lane: number, timeMs: number): LaneSpan | undefined;
  changes: ScheduleCount[];
  peak: number;
  longestStartLimit?: { from: number; to: number };
  byRun: Map<string, number>;
  countsAt(timeMs: number): ScheduleCount;
  spanAt(lane: number, timeMs: number): LaneSpan | undefined;
  summarize(
    startMs: number,
    endMs: number,
  ): {
    averageOccupied: number;
    fullMs: number;
    startLimitedMs: number;
  };
}

// Each subtree holds the earliest release in its range. Prefer the left half when
// possible to find the lowest free lane in logarithmic time, even at high fan-out.
function laneAllocator(count: number) {
  let base = 1;
  while (base < count) base *= 2;
  const firstFree = new Float64Array(2 * base).fill(-Infinity);
  return (startMs: number, endMs: number) => {
    let index = 1;
    while (index < base) {
      index *= 2;
      if ((firstFree[index] as number) > startMs) index++;
    }
    const lane = index - base;
    firstFree[index] = endMs;
    while (index > 1) {
      index >>= 1;
      firstFree[index] = Math.min(
        firstFree[2 * index] as number,
        firstFree[2 * index + 1] as number,
      );
    }
    return lane;
  };
}

export function preceding<T>(rows: T[], timeMs: number, start: (item: T) => number) {
  let low = 0;
  let high = rows.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (start(rows[mid] as T) <= timeMs) low = mid + 1;
    else high = mid;
  }
  return low - 1;
}

export function firstVisible(spans: LaneSpan[], from: number) {
  return preceding(spans, from, (s) => s.endMs) + 1;
}

export function runStages(index: ScheduleIndex, run: ScheduleRun) {
  const lane = index.byRun.get(run.id);
  if (lane === undefined || run.leasedMs === undefined) return [];
  const row = index.lanes[lane] ?? [];
  const start = firstVisible(row, run.leasedMs);
  let end = start;
  while (row[end]?.run === run) end++;
  return row.slice(start, end);
}

function empty(timeMs: number): ScheduleCount {
  return { timeMs, occupied: 0, starting: 0, queued: 0, cleanup: 0 };
}

// Keep the original calls for totals and inspection. A single slot can show only
// one activity per instant, so an earlier call covers any simultaneous portion.
function* projected(
  run: ScheduleRun,
  marker: (s: ScheduleSpan) => void,
): Iterable<ScheduleSpan & { originalStartMs?: number }> {
  const calls = run.calls;
  if (!calls?.length) {
    yield* run.spans;
    return;
  }
  let next = 0;
  for (const span of run.spans) {
    if (span.kind !== "solve" && span.kind !== "run") {
      yield span;
      continue;
    }
    let cursor = span.startMs;
    while (next < calls.length) {
      const call = calls[next] as ScheduleSpan;
      if (call.startMs >= span.endMs) break;
      next++;
      if (call.startMs === call.endMs) {
        marker(call);
        continue;
      }
      if (call.endMs <= cursor) continue;
      if (call.startMs > cursor) yield { ...span, startMs: cursor, endMs: call.startMs };
      yield call.startMs < cursor
        ? { ...call, originalStartMs: call.startMs, startMs: cursor }
        : call;
      cursor = call.endMs;
    }
    if (cursor < span.endMs) yield { ...span, startMs: cursor };
  }
}

/** Read-only projection of a validated snapshot. All intervals are half-open. */
export function buildScheduleIndex(trace: ScheduleTrace): ScheduleIndex {
  const { startMs, endMs, capacity, maxStarting } = trace;
  const lanes: LaneSpan[][] = [];
  const markers = new Map<number, LaneSpan[]>();
  const byRun = new Map<string, number>();
  const allocate = laneAllocator(trace.runs.length);
  const deltas = new Map<number, ScheduleCount>();
  function at(timeMs: number) {
    let value = deltas.get(timeMs);
    if (!value) {
      value = empty(timeMs);
      deltas.set(timeMs, value);
    }
    return value;
  }
  at(startMs);
  at(endMs);
  const ordered = trace.runs.toSorted(
    (a, b) =>
      (a.leasedMs ?? endMs) - (b.leasedMs ?? endMs) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  for (const run of ordered) {
    const { leasedMs, releasedMs = endMs } = run;
    at(run.submittedMs).queued++;
    at(leasedMs ?? run.cancelledMs ?? endMs).queued--;
    if (leasedMs === undefined || leasedMs >= releasedMs) continue;

    at(leasedMs).occupied++;
    at(releasedMs).occupied--;
    if (run.startingUntilMs !== undefined) {
      at(leasedMs).starting++;
      at(run.startingUntilMs).starting--;
    }
    const lane = allocate(leasedMs, releasedMs);
    byRun.set(run.id, lane);
    lanes[lane] ??= [];
    const spans = lanes[lane];
    let cursor = leasedMs;
    for (const span of projected(run, (s) => {
      const row = markers.get(lane) ?? [];
      row.push({ ...s, run });
      markers.set(lane, row);
    })) {
      if (cursor < span.startMs) {
        spans.push({ run, startMs: cursor, endMs: span.startMs, kind: "unknown" });
      }
      const { kind } = span;
      if (
        run.startingUntilMs === undefined &&
        (kind === "image" || kind === "prepare" || kind === "start")
      ) {
        at(span.startMs).starting++;
        at(span.endMs).starting--;
      } else if (kind === "cleanup") {
        at(span.startMs).cleanup++;
        at(span.endMs).cleanup--;
      }
      spans.push({ ...span, run });
      cursor = span.endMs;
    }
    if (cursor < releasedMs)
      spans.push({ run, startMs: cursor, endMs: releasedMs, kind: "unknown" });
  }

  const peak = lanes.length;
  while (lanes.length < (capacity ?? 0)) lanes.push([]);
  const changes = [...deltas.values()].sort((a, b) => a.timeMs - b.timeMs);
  // Integrate the step function once. Dragging the viewport needs only two lookups.
  const area = new Float64Array(changes.length);
  const full = new Float64Array(changes.length);
  const limited = new Float64Array(changes.length);
  const isFull = (c: ScheduleCount) =>
    capacity !== undefined && c.occupied >= capacity && c.queued > 0;
  const isStartLimited = (c: ScheduleCount) =>
    capacity !== undefined &&
    c.occupied < capacity &&
    c.queued > 0 &&
    maxStarting !== undefined &&
    c.starting >= maxStarting;

  let longestStartLimit: ScheduleIndex["longestStartLimit"];
  let limitStart: number | undefined;
  for (let i = 1; i < changes.length; i++) {
    const prev = changes[i - 1] as ScheduleCount;
    const change = changes[i] as ScheduleCount;
    const elapsed = change.timeMs - prev.timeMs;
    if (isStartLimited(prev)) {
      limitStart ??= prev.timeMs;
      if (
        !longestStartLimit ||
        change.timeMs - limitStart > longestStartLimit.to - longestStartLimit.from
      )
        longestStartLimit = { from: limitStart, to: change.timeMs };
    } else limitStart = undefined;
    area[i] = (area[i - 1] as number) + elapsed * prev.occupied;
    full[i] = (full[i - 1] as number) + (isFull(prev) ? elapsed : 0);
    limited[i] = (limited[i - 1] as number) + (isStartLimited(prev) ? elapsed : 0);
    change.occupied += prev.occupied;
    change.starting += prev.starting;
    change.queued += prev.queued;
    change.cleanup += prev.cleanup;
  }
  const locate = (ms: number) => preceding(changes, ms, (c) => c.timeMs);
  function cumulative(ms: number) {
    const i = locate(ms);
    const c = changes[i] as ScheduleCount;
    const elapsed = ms - c.timeMs;
    return {
      area: (area[i] as number) + elapsed * c.occupied,
      full: (full[i] as number) + (isFull(c) ? elapsed : 0),
      limited: (limited[i] as number) + (isStartLimited(c) ? elapsed : 0),
    };
  }
  return {
    lanes,
    markers,
    markerAt(lane, ms) {
      const row = markers.get(lane);
      if (!row) return;
      const marker = row[preceding(row, ms, (s) => s.startMs)];
      return marker?.startMs === ms ? marker : undefined;
    },
    byRun,
    changes,
    peak,
    longestStartLimit,
    countsAt(ms) {
      return ms >= startMs && ms < endMs ? (changes[locate(ms)] as ScheduleCount) : empty(ms);
    },
    spanAt(lane, ms) {
      const spans = lanes[lane];
      if (!spans) return;
      const span = spans[preceding(spans, ms, (s) => s.startMs)];
      return span && ms < span.endMs ? span : undefined;
    },
    summarize(from, to) {
      const lo = Math.max(from, startMs);
      const hi = Math.min(to, endMs);
      if (!(lo < hi)) return { averageOccupied: 0, fullMs: 0, startLimitedMs: 0 };
      const a = cumulative(lo);
      const b = cumulative(hi);
      return {
        averageOccupied: (b.area - a.area) / (hi - lo),
        fullMs: b.full - a.full,
        startLimitedMs: b.limited - a.limited,
      };
    },
  };
}
