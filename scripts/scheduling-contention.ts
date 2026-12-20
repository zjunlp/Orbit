// Work is measured in milliseconds at concurrency one. Each active phase
// shares a service rate with other Runs currently in that same phase.
import type { Work } from "./scheduling-timeline.ts";

export type Phase = "startup" | "solve" | "verify";
export type Contention = Record<Phase, number>;
export const fixed: Contention = { startup: 0, solve: 0, verify: 0 };

export function rate(count: number, exponent: number) {
  return Math.max(1, count) ** -exponent;
}

function intervals(work: Work[], phase: Phase) {
  return work.flatMap((run) => {
    if (phase !== "startup" && run.verify !== (phase === "verify")) return [];
    const [start, end] = phase === "startup" ? [run.leased, run.started] : [run.started, run.ended];
    return end > start ? [{ run, start, end }] : [];
  });
}

// Integrate the observed concurrency over each interval, including other jobs.
// Prefix sums allow overlapping intervals without sampling or expanding ticks.
function exposures(work: Work[], phase: Phase, weight: (n: number) => number) {
  const rows = intervals(work, phase);
  const events = new Map<number, number>();
  for (const { start, end } of rows) {
    events.set(start, (events.get(start) ?? 0) + 1);
    events.set(end, (events.get(end) ?? 0) - 1);
  }
  let count = 0,
    sum = 0,
    prev = 0;
  for (const at of [...events.keys()].sort((a, b) => a - b)) {
    if (count > 0) sum += (at - prev) * weight(count);
    count += events.get(at) ?? 0;
    events.set(at, sum);
    prev = at;
  }
  return rows.map(({ run, start, end }) => ({
    run,
    duration: end - start,
    integral: (events.get(end) ?? 0) - (events.get(start) ?? 0),
  }));
}

function estimate(work: Work[], phase: Phase) {
  const groups = new Map<string, { x: number; y: number }[]>();
  for (const { run, duration, integral } of exposures(work, phase, Math.log)) {
    if (run.failed || run.timedOut) continue;
    const rows = groups.get(run.cohort) ?? [];
    rows.push({ x: integral / duration, y: Math.log(duration) });
    groups.set(run.cohort, rows);
  }
  const slopes: number[] = [];
  for (const rows of groups.values()) {
    rows.sort((a, b) => a.x - b.x || a.y - b.y);
    const low = rows[0],
      high = rows.at(-1);
    if (low && high && high.x - low.x >= Math.log(1.5)) {
      const meanAt = (x: number) => {
        const ties = rows.filter((r) => r.x === x);
        return ties.reduce((sum, r) => sum + r.y, 0) / ties.length;
      };
      slopes.push((meanAt(high.x) - meanAt(low.x)) / (high.x - low.x));
    }
  }
  slopes.sort((a, b) => a - b);
  const middle = Math.floor(slopes.length / 2);
  const median = ((slopes[middle] ?? 0) + (slopes[Math.floor((slopes.length - 1) / 2)] ?? 0)) / 2;
  return {
    groups: slopes.length,
    exponent: slopes.length < 3 ? 0 : Math.min(2, Math.max(0, median)),
  };
}

export function fitContention(history: Work[]) {
  return {
    startup: estimate(history, "startup"),
    solve: estimate(history, "solve"),
    verify: estimate(history, "verify"),
  };
}

export function serviceWork(work: Work[], model: Contention) {
  const service = new Map(
    work.map((r) => [r.id, { startup: r.started - r.leased, execution: r.ended - r.started }]),
  );
  for (const phase of ["startup", "solve", "verify"] as const) {
    if (model[phase] === 0) continue;
    for (const { run, integral } of exposures(work, phase, (n) => rate(n, model[phase]))) {
      const values = service.get(run.id);
      if (!values) throw new Error("missing service demand");
      if (phase === "startup") values.startup = integral;
      else if (!run.timedOut) values.execution = integral;
    }
  }
  return service;
}
