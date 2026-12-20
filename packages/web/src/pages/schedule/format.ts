import type { ScheduleSeries, ScheduleSpan } from "@zjunlp/orbit/contracts";

export const stages: Record<ScheduleSpan["kind"], { label: string; color: string }> = {
  image: { label: "Image", color: "#ca8a04" },
  prepare: { label: "Prepare", color: "#f6b660" },
  start: { label: "Start", color: "#e67532" },
  setup: { label: "Runner setup", color: "#b96729" },
  collect: { label: "Collect", color: "#879cb5" },
  backoff: { label: "Retry backoff", color: "#ae74ae" },
  solve: { label: "Agent", color: "#477ddd" },
  model: { label: "Model request", color: "#8056cc" },
  tool: { label: "Tool", color: "#169dbb" },
  verify: { label: "Verify", color: "#cd5488" },
  finish: { label: "Finish", color: "#9caac5" },
  cleanup: { label: "Cleanup", color: "#677081" },
  run: { label: "Run", color: "#417b99" },
  unknown: { label: "Unknown", color: "#aaa7b2" },
};

export function duration(ms: number) {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60000) return `${+(ms / 1000).toFixed(2)} s`;
  const s = Math.floor(ms / 1000);
  return s >= 3600
    ? `${Math.floor(s / 3600)}h ${Math.floor(s / 60) % 60}m ${s % 60}s`
    : `${Math.floor(s / 60)}m ${s % 60}s`;
}

export function elapsedText(ms: number) {
  if (ms > 0 && ms < 0.001) return "<0.001 ms";
  return ms < 1000 ? `${+ms.toFixed(3)} ms` : duration(ms);
}

export function clock(ms: number) {
  const d = new Date(ms);
  return `${d.toTimeString().slice(0, 8)}.${String(d.getMilliseconds()).padStart(3, "0")}`;
}
export function localTime(ms: number) {
  const d = new Date(ms);
  return (
    [
      String(d.getFullYear()).padStart(4, "0"),
      String(d.getMonth() + 1).padStart(2, "0"),
      String(d.getDate()).padStart(2, "0"),
    ].join("-") +
    "T" +
    clock(ms)
  );
}

export function sampleAt(series: ScheduleSeries, time: number) {
  const { points, maxGapMs } = series;
  let lo = 0,
    hi = points.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((points[mid]?.[0] ?? Infinity) <= time) lo = mid + 1;
    else hi = mid;
  }
  const point = points[lo - 1];
  return point && (maxGapMs === undefined || time - point[0] <= maxGapMs) ? point : undefined;
}
