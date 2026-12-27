import type { AdaptiveWindow, RunTokens, TokenUsage } from "@zjunlp/orbit/contracts";
import { resourceReadings } from "@zjunlp/orbit/metrics";
import { runDisplayName, shellQuote } from "@zjunlp/orbit/naming";
import type { NodeResources, Run, RunState } from "./api.ts";

export { shellQuote };

export const amount = (count: number, singular: string, plural = `${singular}s`) =>
  `${count} ${count === 1 ? singular : plural}`;

export const STATE_LABEL: Record<RunState, string> = {
  queued: "Queued",
  starting: "Starting",
  running: "Running",
  succeeded: "Succeeded",
  failed: "Failed",
  cancelled: "Cancelled",
  lost: "Lost",
};

export const STATES: RunState[] = [
  "running",
  "starting",
  "queued",
  "succeeded",
  "failed",
  "cancelled",
  "lost",
];

/** In-app paths; ids are encoded so any id survives the URL. */
export const runPath = (id: string) => `/runs/${encodeURIComponent(id)}`;
export const jobPath = (id: string) => `/bench/${encodeURIComponent(id)}`;
export const trialPath = (jobId: string, trialId: string) =>
  `${jobPath(jobId)}/trials/${encodeURIComponent(trialId)}`;

export const isActive = (s: RunState) => s === "queued" || s === "starting" || s === "running";

export function diskReading(disk: NodeResources["disk"] | null | undefined) {
  return {
    capacity: disk && disk.totalGB > 0 && disk.freeGB >= 0 ? disk : null,
    warning: disk?.freeInodes === 0 ? "No free inodes. Cannot create new files." : undefined,
  };
}

/** 3.2s, 4m 05s, 2h 13m, 3d 4h */
export function duration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return "—";
  const s = Math.floor(ms / 1000);
  if (ms < 10_000) return `${(ms / 1000).toFixed(1)}s`;
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${String(m % 60).padStart(2, "0")}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

export function adaptiveDiagnostics(last: AdaptiveWindow) {
  const q = last.inference;
  const parts = [];
  if (last.floorWindows !== undefined) parts.push(`Single-slot windows ${last.floorWindows}`);
  if (last.floorProbe) parts.push("Single-slot probe");
  if (q?.queueState) parts.push(`Queue state ${q.queueState}`);
  if (q?.queueScope) parts.push(`Queue ownership ${q.queueScope}`);
  if (last.localWaiting !== undefined) parts.push(`Local waiting ${last.localWaiting}`);
  if (last.queuedMs !== undefined) {
    const coverage =
      last.queueCoverageMs === undefined ? "" : ` of ${last.queueCoverageMs / 1000} s observed`;
    parts.push(`Queue nonempty ${last.queuedMs / 1000} s${coverage}`);
  }
  if (last.localQueuedMs !== undefined)
    parts.push(`Local queue nonempty ${last.localQueuedMs / 1000} s`);
  if (last.localRequests !== undefined) parts.push(`Local requests ${last.localRequests}`);
  return parts.join(" · ");
}

export function runDuration(r: Run, now = Date.now()): number | null {
  if (!r.startedAt) return null;
  return (r.endedAt ? Date.parse(r.endedAt) : now) - Date.parse(r.startedAt);
}

export function queuedFor(r: Run, now = Date.now()): number {
  return (
    (r.startedAt ? Date.parse(r.startedAt) : r.endedAt ? Date.parse(r.endedAt) : now) -
    Date.parse(r.createdAt)
  );
}

const rtf = new Intl.RelativeTimeFormat("en", { numeric: "auto", style: "narrow" });
export function ago(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return "—";
  const d = (Date.parse(iso) - now) / 1000;
  const a = Math.abs(d);
  if (a < 45) return "just now";
  if (a < 3600) return rtf.format(Math.round(d / 60), "minute");
  if (a < 86400) return rtf.format(Math.round(d / 3600), "hour");
  if (a < 86400 * 30) return rtf.format(Math.round(d / 86400), "day");
  return new Date(iso).toLocaleDateString();
}

export function dateTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  return `${d.toLocaleDateString(undefined, { month: "short", day: "numeric" })} ${d.toLocaleTimeString(undefined, { hour12: false })}`;
}

/** The viewer's UTC offset, so a local timestamp stays unambiguous next to UTC log times. */
export function utcOffset(iso: string | null | undefined): string {
  if (!iso) return "—";
  // getTimezoneOffset counts minutes west of UTC, the opposite sign of the usual label.
  const minutes = -new Date(iso).getTimezoneOffset();
  const sign = minutes < 0 ? "-" : "+";
  const abs = Math.abs(minutes);
  const hours = Math.floor(abs / 60);
  const rest = abs % 60;
  return `UTC${sign}${hours}${rest ? `:${String(rest).padStart(2, "0")}` : ""}`;
}

export function bytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const u = ["KB", "MB", "GB", "TB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < u.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${u[i]}`;
}

/** Compact numbers for metric tables: 4 significant digits, scientific for tiny/huge. */
export function num(v: number | null | undefined): string {
  if (v === null || v === undefined || Number.isNaN(v)) return "—";
  if (!Number.isFinite(v)) return v > 0 ? "∞" : "-∞";
  const a = Math.abs(v);
  if (a !== 0 && (a < 1e-3 || a >= 1e6)) return v.toExponential(2);
  if (Number.isInteger(v)) return v.toLocaleString("en-US");
  return Number(v.toPrecision(4)).toString();
}

/** The run's name, else a short name derived from its command (same rule as the CLI). */
export function runTitle(r: Run): string {
  return runDisplayName(r.spec);
}

export function shortId(id: string): string {
  return id.length > 20 ? `${id.slice(0, 8)}…${id.slice(-6)}` : id;
}

/** The complete saved request, without the Run's identity, receipt or execution state. */
export function launchJson(run: Run): string {
  return JSON.stringify(run.spec, null, 2);
}

/** Quoted stdin preserves fields without CLI flags and never expands embedded shell text. */
export function cliCommand(run: Run, check = false): string {
  const args = ["orbit", "submit", "-"];
  if (run.folder) args.push("--folder", run.folder);
  if (check) args.push("--check");
  return `${shellQuote(args)} <<'ORBIT_RUN_SPEC'\n${launchJson(run)}\nORBIT_RUN_SPEC`;
}

export function harnessLabel(h: string): string {
  return h === "claude-code" ? "Claude Code" : h === "codex" ? "Codex" : h;
}

/** A score for display: at most two decimals, trailing zeros dropped. */
export function fmtScore(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—";
  return String(Math.round(v * 100) / 100);
}

export function formatTokens(tokens: RunTokens | null | undefined, compact = false): string {
  if (!tokens) return "Not recorded";
  const n = (value: number | null) => (value === null ? "not recorded" : String(value));
  const parts = [
    `input ${n(tokens.input)}`,
    `output ${n(tokens.output)}`,
    `${n(tokens.calls)} calls`,
  ];
  if (!compact)
    parts.push(
      `cached input ${n(tokens.cachedInput)}`,
      `cache write ${n(tokens.cacheWrite)}`,
      `reasoning ${n(tokens.reasoning)}`,
    );
  if (tokens.costUsd !== undefined) parts.push(`$${tokens.costUsd.toFixed(6)} reported`);
  return parts.join(" · ");
}

export function formatTokenUsage(usage: TokenUsage | undefined): string {
  return usage
    ? `${formatTokens(usage.tokens, true)} · ${usage.recordedRuns}/${usage.runs} runs recorded`
    : "Not recorded";
}

export function formatResourceUsage(run: Run): string {
  const usage = run.usage;
  if (!usage) return "Resource use not measured";
  const known = resourceReadings(usage);
  const parts = [
    known.memory ? `${usage.peakMemGB} GiB RAM peak` : "RAM not measured",
    known.cpu ? `CPU ${usage.peakCpus} peak / ${usage.meanCpus} mean` : "CPU not measured",
  ];
  if (known.gpu && usage.peakGpuMemGB !== null)
    parts.push(`${usage.peakGpuMemGB} GiB GPU total peak`);
  if (known.gpu && usage.peakGpuMemPerCardGB != null)
    parts.push(`${usage.peakGpuMemPerCardGB} GiB busiest card`);
  if (
    !known.gpu &&
    (run.spec.resources.gpus || run.spec.services.some((service) => service.gpus || service.gpusOf))
  )
    parts.push("GPU memory not measured");
  return parts.join(" · ");
}
