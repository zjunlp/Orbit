import { useState } from "react";
import type { Metrics } from "../lib/api.ts";
import { dateTime } from "../lib/format.ts";
import type { Async } from "../lib/use.ts";
import { IconSearch } from "./icons.tsx";

export interface MetricSnapshot {
  metrics: Metrics;
  receivedAt: string;
}

export function MetricsFeedback({ read }: { read: Async<MetricSnapshot> }) {
  return (
    <section
      className="col"
      aria-label="Metrics read status"
      style={{ gap: 8, minWidth: 0, overflowWrap: "anywhere" }}
    >
      <div className="row" style={{ gap: 10, flexWrap: "wrap", justifyContent: "space-between" }}>
        <span className="muted" role="status">
          {read.loading
            ? "Loading metrics…"
            : read.error
              ? read.data
                ? "Metrics refresh failed"
                : "Could not load metrics"
              : read.data
                ? `Last read ${dateTime(read.data.receivedAt)}`
                : "Metrics not loaded"}
        </span>
        <button
          type="button"
          className="btn sm"
          onClick={read.reload}
          disabled={read.loading}
          aria-busy={read.loading}
        >
          {read.loading ? "Refreshing metrics…" : read.error ? "Retry metrics" : "Refresh metrics"}
        </button>
      </div>
      {read.error && (
        <div className="callout col" role="alert">
          <span>{read.error}</span>
          <span className="muted">
            {read.data
              ? `Showing the last successful read from ${dateTime(read.data.receivedAt)}. Values may be out of date.`
              : "No metrics have been read successfully yet."}
          </span>
        </div>
      )}
      {read.data && <MetricDiagnostics metrics={read.data.metrics} />}
    </section>
  );
}

const metricReadReasons = {
  json: "invalid JSON",
  object: "expected a JSON object",
  step: "step must be finite",
  size: "line exceeds 1 MiB",
};

export function MetricDiagnostics({
  metrics,
  label,
}: {
  metrics: Metrics;
  label?: React.ReactNode;
}) {
  const sampled = metrics.series.filter((s) => s.totalPoints !== undefined).length;
  if (!metrics.invalidLines && !metrics.omittedValues && !metrics.pendingLine && !sampled)
    return null;
  return (
    <section
      className="col"
      aria-label="Metric file diagnostics"
      style={{ gap: 8, minWidth: 0, overflowWrap: "anywhere" }}
    >
      {label && <strong>{label}</strong>}
      {(metrics.invalidLines > 0 || Boolean(metrics.omittedValues)) && (
        <div className="callout col" role="alert">
          {metrics.invalidLines > 0 && (
            <span>
              Skipped {metrics.invalidLines} invalid line(s) in metrics.jsonl.
              {metrics.oversizedLines
                ? ` ${metrics.oversizedLines} exceed the 1 MiB line limit.`
                : ""}
            </span>
          )}
          {Boolean(metrics.invalidSamples?.length) && (
            <ul style={{ margin: 0, paddingLeft: 20 }}>
              {metrics.invalidSamples?.map((s) => (
                <li key={s.line}>
                  Line {s.line}: {metricReadReasons[s.reason]}
                </li>
              ))}
            </ul>
          )}
          {Boolean(metrics.omittedValues) && (
            <span>
              Omitted {metrics.omittedValues} numeric value(s). Use finite numbers and at most 1,000
              metric names, each up to 1,024 characters; __proto__ is reserved.
            </span>
          )}
        </div>
      )}
      {metrics.pendingLine && (
        <div className="callout" role="status">
          Waiting for the last metrics line to finish. End each JSON object with a newline.
        </div>
      )}
      {sampled > 0 && (
        <div className="muted">
          Curves sampled for display ({sampled} series). Latest values, extrema and point counts
          cover all accepted data; narrow spikes may be absent from curves.
        </div>
      )}
    </section>
  );
}

const METRICS_PER_PAGE = 12;

export function useMetricPage(total: number, identity: string) {
  const [selection, setSelection] = useState({ identity, page: 0 });
  if (selection.identity !== identity) setSelection({ identity, page: 0 });
  const pages = Math.max(1, Math.ceil(total / METRICS_PER_PAGE));
  const page = Math.min(selection.identity === identity ? selection.page : 0, pages - 1);
  return {
    page,
    pages,
    total,
    start: page * METRICS_PER_PAGE,
    end: Math.min(total, (page + 1) * METRICS_PER_PAGE),
    setPage: (page: number) =>
      setSelection({ identity, page: Math.max(0, Math.min(pages - 1, page)) }),
  };
}

export function MetricPager({ page }: { page: ReturnType<typeof useMetricPage> }) {
  if (page.pages <= 1) return null;
  return (
    <section
      className="row"
      aria-label="Metric pages"
      style={{
        gap: 8,
        flexWrap: "wrap",
        padding: "8px 28px",
        borderBottom: "1px solid var(--border)",
        minWidth: 0,
      }}
    >
      <span className="muted" role="status" style={{ flex: "1 1 200px" }}>
        Metrics {page.start + 1}–{page.end} of {page.total}{" "}
        <span style={{ display: "inline-block", whiteSpace: "nowrap" }}>
          · page {page.page + 1} of {page.pages}
        </span>
      </span>
      <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
        <button
          type="button"
          className="btn sm"
          aria-label="First metrics"
          disabled={page.page === 0}
          onClick={() => page.setPage(0)}
        >
          First
        </button>
        <button
          type="button"
          className="btn sm"
          aria-label="Previous metrics"
          disabled={page.page === 0}
          onClick={() => page.setPage(page.page - 1)}
        >
          Previous
        </button>
        <button
          type="button"
          className="btn sm"
          aria-label="Next metrics"
          disabled={page.page === page.pages - 1}
          onClick={() => page.setPage(page.page + 1)}
        >
          Next
        </button>
        <button
          type="button"
          className="btn sm"
          aria-label="Last metrics"
          disabled={page.page === page.pages - 1}
          onClick={() => page.setPage(page.pages - 1)}
        >
          Last
        </button>
      </div>
    </section>
  );
}

export interface MetricView {
  filter: string;
  smoothing: number;
  logY: boolean;
}

export function MetricControls({
  view,
  set,
  children,
}: {
  view: MetricView;
  set: (v: Partial<MetricView>) => void;
  children?: React.ReactNode;
}) {
  return (
    <div className="toolbar">
      <div className="search" style={{ width: 240 }}>
        <IconSearch size={14} />
        <input
          className="input"
          placeholder="Filter metrics (regex)…"
          value={view.filter}
          onChange={(e) => set({ filter: e.target.value })}
        />
      </div>
      <label
        className="row muted"
        style={{ gap: 8, fontSize: 12 }}
        title="Exponential moving average; the raw curve stays visible, faint"
      >
        Smoothing
        <input
          type="range"
          min={0}
          max={0.99}
          step={0.01}
          value={view.smoothing}
          onChange={(e) => set({ smoothing: Number(e.target.value) })}
          style={{ width: 120 }}
        />
        <span className="mono num" style={{ width: 30 }}>
          {view.smoothing.toFixed(2)}
        </span>
      </label>
      <button
        type="button"
        className={`btn sm${view.logY ? " on" : ""}`}
        onClick={() => set({ logY: !view.logY })}
      >
        log y
      </button>
      {children}
      <div className="spacer" />
      <span className="faint" style={{ fontSize: 12 }}>
        drag to zoom · double-click to reset · cursor is synced across charts
      </span>
    </div>
  );
}

export function keyMatcher(filter: string): (k: string) => boolean {
  if (!filter) return () => true;
  try {
    const re = new RegExp(filter, "i");
    return (k) => re.test(k);
  } catch {
    const f = filter.toLowerCase();
    return (k) => k.toLowerCase().includes(f);
  }
}

/** Group keys by their prefix before the first "/" (e.g. train/loss → train). */
export function sections(keys: string[]): [string, string[]][] {
  const m = new Map<string, string[]>();
  for (const k of keys) {
    const s = k.includes("/") ? (k.split("/")[0] as string) : "";
    m.set(s, [...(m.get(s) ?? []), k]);
  }
  return [...m.entries()].sort(([a], [b]) => (a === "" ? -1 : b === "" ? 1 : a.localeCompare(b)));
}
