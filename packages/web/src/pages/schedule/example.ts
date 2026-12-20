import type { ScheduleRun, ScheduleSpan, ScheduleTrace } from "@zjunlp/orbit/contracts";

export function example(): ScheduleTrace {
  const at = (s: number) => Date.UTC(2026, 0, 1, 10) + 1000 * s;
  const runs: ScheduleRun[] = [];
  function add(id: string, submit: number, start: number, steps: [ScheduleSpan["kind"], number][]) {
    const spans: ScheduleSpan[] = [];
    let t = start;
    for (const [kind, length] of steps) {
      spans.push({ kind, startMs: at(t), endMs: at(t + length) });
      t += length;
    }
    const phase = id.endsWith("v") ? "verify" : "solve";
    runs.push({
      id,
      phase,
      task: `Task ${id[0]}`,
      trialIds: [`trial-${id[0]}`],
      chain: phase === "solve" ? "Search" : "Scoring",
      submittedMs: at(submit),
      leasedMs: at(start),
      releasedMs: at(t),
      spans,
    });
  }
  add("A", 0, 2, [
    ["image", 3],
    ["start", 8],
    ["solve", 12],
    ["model", 24],
    ["tool", 9],
    ["model", 17],
    ["cleanup", 6],
  ]);
  add("B", 0, 2, [
    ["prepare", 6],
    ["start", 11],
    ["model", 18],
    ["tool", 6],
    ["model", 11],
    ["finish", 8],
    ["cleanup", 4],
  ]);
  add("C", 3, 13, [
    ["start", 11],
    ["solve", 39],
    ["finish", 9],
    ["cleanup", 11],
  ]);
  add("D", 4, 19, [
    ["image", 3],
    ["start", 7],
    ["solve", 56],
    ["cleanup", 7],
  ]);
  add("E", 4, 24, [
    ["start", 15],
    ["solve", 41],
    ["cleanup", 6],
  ]);
  add("B-v", 66, 66, [
    ["prepare", 4],
    ["start", 23],
    ["verify", 27],
    ["cleanup", 4],
  ]);
  add("A-v", 79, 79, [
    ["prepare", 5],
    ["start", 19],
    ["verify", 24],
    ["cleanup", 4],
  ]);
  add("C-v", 83, 93, [
    ["start", 12],
    ["verify", 23],
    ["cleanup", 5],
  ]);
  add("E-v", 86, 103, [
    ["start", 17],
    ["verify", 12],
    ["cleanup", 3],
  ]);
  add("D-v", 92, 105, [
    ["start", 8],
    ["verify", 31],
    ["cleanup", 7],
  ]);
  return {
    format: "orbit.schedule",
    version: 1,
    title: "Example · Five slots and two starters",
    startMs: at(0),
    endMs: at(156),
    capacity: 5,
    maxStarting: 2,
    runs,
    series: [
      {
        name: "Disk busy",
        unit: "%",
        points: [9, 39, 64, 38, 20, 14, 10, 38, 88, 96, 99, 58, 39, 41, 19, 3].map((v, i) => [
          at(i * 10),
          v,
        ]),
      },
    ],
  };
}
