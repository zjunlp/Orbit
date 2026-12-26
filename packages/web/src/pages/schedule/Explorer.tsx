import type { ScheduleRun, ScheduleTrace } from "@zjunlp/orbit/contracts";
import { SCHEDULE_TRACE_LIMITS } from "@zjunlp/orbit/schedule-trace";
import { useMemo, useState } from "react";
import { buildScheduleIndex } from "../../lib/schedule-index.ts";
import { FilterBar, WindowAnalysis } from "./Analysis.tsx";
import { type Filters, matchingRuns } from "./analysis.ts";
import { Chart, pageSize, type View } from "./Chart.tsx";
import { clock, duration, localTime, stages } from "./format.ts";
import { Inspector } from "./Inspector.tsx";

const clamp = (x: number, lo: number, hi: number) => Math.max(lo, Math.min(x, hi));
function centered(t: number, length: number, { startMs, endMs }: ScheduleTrace) {
  const size = clamp(Math.round(length), 1, endMs - startMs);
  const from = clamp(t - Math.floor(size / 2), startMs, endMs - size);
  return { from, to: from + size };
}

export function Explorer({
  trace: source,
  update,
}: {
  trace: ScheduleTrace;
  update: (t: ScheduleTrace) => void;
}) {
  const [filters, setFilters] = useState<Filters>({});
  const [showFilters, setShowFilters] = useState(false);
  const [analysis, setAnalysis] = useState(false);
  const count = Object.values(filters).filter(Boolean).length;
  const trace = useMemo(() => {
    const runs = matchingRuns(source.runs, filters);
    if (runs === source.runs) return source;
    return { ...source, runs, capacity: undefined, maxStarting: undefined };
  }, [source, filters]);
  const { startMs, endMs, capacity, maxStarting } = trace;
  const index = useMemo(() => buildScheduleIndex(trace), [trace]);
  const [view, setView] = useState<View>({ from: startMs, to: endMs });
  const [cursor, setCursor] = useState(Math.floor(startMs + (endMs - startMs) / 2));
  const [selected, setSelected] = useState<ScheduleRun>();
  const [manualFirst, setFirst] = useState<number>();
  const selectedLane = selected && index.byRun.get(selected.id);
  const first = manualFirst ?? Math.floor((selectedLane ?? 0) / pageSize) * pageSize;
  const [limits, setLimits] = useState(false);
  const [compact, setCompact] = useState(index.lanes.length > 24);
  const kinds = useMemo(() => {
    const set = new Set<string>();
    for (const run of trace.runs) for (const call of run.calls ?? []) set.add(call.kind);
    for (const lane of index.lanes) for (const span of lane) set.add(span.kind);
    return set;
  }, [index, trace]);
  const longest = index.longestStartLimit;
  const at = index.countsAt(cursor);
  const length = view.to - view.from;
  const full = length === endMs - startMs;
  const stats = index.summarize(view.from, view.to);
  function zoom(v: View) {
    setView(v);
    if (cursor < v.from || cursor >= v.to) setCursor(v.from + Math.floor((v.to - v.from) / 2));
  }
  function seek(t: number, lane?: number) {
    const time = clamp(t, startMs, endMs - 1);
    setCursor(time);
    if (lane !== undefined) {
      setSelected(index.spanAt(lane, time)?.run);
      setFirst(first);
    }
    if (time < view.from || time >= view.to) setView(centered(time, length, trace));
  }
  function select(run: ScheduleRun) {
    setSelected(run);
    setFirst(index.byRun.has(run.id) ? undefined : first);
  }
  function changeFilters(next: Filters) {
    setSelected(selected && matchingRuns([selected], next)[0]);
    setFirst(undefined);
    setFilters(next);
    setLimits(false);
  }
  function focus(
    run: ScheduleRun,
    from = run.leasedMs ?? run.submittedMs,
    to = run.releasedMs ?? run.cancelledMs ?? endMs,
  ) {
    select(run);
    const t = Math.min(endMs - 1, Math.floor(from + (to - from) / 2));
    setCursor(t);
    setView(centered(t, (to - from) * 1.25, trace));
  }
  function pan(direction: number) {
    const next = clamp(
      view.from + direction * Math.max(1, Math.round(length / 2)),
      startMs,
      endMs - length,
    );
    setCursor(cursor + next - view.from);
    setView({ from: next, to: next + length });
  }
  const countItems = [
    ["Occupied", at.occupied, capacity],
    ["Idle", capacity === undefined ? "—" : Math.max(0, capacity - at.occupied)],
    ["Starting", at.starting, maxStarting],
    ["Queued", at.queued],
    ["Cleaning", at.cleanup],
  ];
  return (
    <>
      <div className="sc-stats">
        <div>
          <span>Cursor · {localTime(cursor).slice(0, 10)}</span>
          <b>{clock(cursor)}</b>
        </div>
        {countItems.map(([label, value, cap]) => (
          <div key={label}>
            <span>{label}</span>
            <b>
              {value}
              {cap && <small> / {cap}</small>}
            </b>
          </div>
        ))}
        <button
          type="button"
          className="btn sm"
          aria-expanded={limits}
          onClick={() => setLimits(!limits)}
          disabled={!!count}
          title={count ? "Clear filters to set pool limits" : undefined}
        >
          Limits
        </button>
      </div>
      {showFilters && <FilterBar trace={source} filters={filters} change={changeFilters} />}
      {!!count && (
        <div className="sc-info">
          <b>
            {trace.runs.length}/{source.runs.length} runs
          </b>
          <span>
            Filters select complete runs, including all endpoints they used. Pool limits are hidden.
            External samples and downloads cover the original snapshot.
          </span>
          <button
            type="button"
            className="sc-longest sc-unfilter"
            onClick={() => changeFilters({})}
          >
            Show all runs
          </button>
        </div>
      )}
      {limits && (
        <form
          className="sc-tools"
          onSubmit={(e) => {
            e.preventDefault();
            const form = new FormData(e.currentTarget);
            const capacity = Number(form.get("capacity")) || undefined;
            const maxStarting = Number(form.get("maxStarting")) || undefined;
            setFirst(undefined);
            update({ ...source, capacity, maxStarting });
            setLimits(false);
          }}
        >
          <label>
            Capacity C{" "}
            <input
              className="input"
              type="number"
              min="1"
              max={SCHEDULE_TRACE_LIMITS.capacity}
              name="capacity"
              defaultValue={capacity}
            />
          </label>
          <label>
            Starting S{" "}
            <input
              className="input"
              type="number"
              min="1"
              max={SCHEDULE_TRACE_LIMITS.capacity}
              name="maxStarting"
              defaultValue={maxStarting}
            />
          </label>
          <button type="submit" className="btn sm">
            Apply
          </button>
          <span>References for this view and download only. Leave blank for unknown.</span>
        </form>
      )}
      {capacity && index.peak > capacity && (
        <div className="sc-error">
          Peak occupancy ({index.peak}) exceeds the supplied capacity. All occupied slots are shown.
        </div>
      )}
      <div className="sc-layout">
        <section className="sc-chart">
          <div className="sc-tools">
            <strong className="sc-window">{duration(length)}</strong>
            <button
              type="button"
              className="btn sm"
              aria-label="Pan left"
              disabled={view.from === startMs}
              onClick={() => pan(-1)}
            >
              ←
            </button>
            <button
              type="button"
              className="btn sm"
              aria-label="Pan right"
              disabled={view.to === endMs}
              onClick={() => pan(1)}
            >
              →
            </button>
            <button
              type="button"
              className="btn sm"
              aria-label="Zoom out"
              disabled={full}
              onClick={() => zoom(centered(cursor, length * 2, trace))}
            >
              −
            </button>
            <button
              type="button"
              className="btn sm"
              aria-label="Zoom in"
              disabled={length <= 1}
              onClick={() => zoom(centered(cursor, length / 2, trace))}
            >
              +
            </button>
            <button
              type="button"
              className="btn sm"
              disabled={full}
              onClick={() => zoom({ from: startMs, to: endMs })}
            >
              Fit
            </button>
            {index.lanes.length > 0 && (
              <button type="button" className="btn sm" onClick={() => setCompact(!compact)}>
                {compact ? "Expand slots" : "Compact slots"}
              </button>
            )}
            <button
              type="button"
              className="btn sm"
              aria-expanded={showFilters}
              aria-label="Filters"
              onClick={() => setShowFilters(!showFilters)}
            >
              Filters{count ? ` · ${count}` : ""}
            </button>
            <button
              type="button"
              className="btn sm"
              aria-expanded={analysis}
              onClick={() => setAnalysis(!analysis)}
            >
              Window analysis
            </button>
            <form
              className="sc-jump"
              onSubmit={(e) => {
                e.preventDefault();
                const t = new Date(String(new FormData(e.currentTarget).get("time"))).getTime();
                if (Number.isFinite(t)) {
                  seek(t);
                  setView(centered(t, length, trace));
                }
              }}
            >
              <input
                className="input"
                type="datetime-local"
                required
                step="0.001"
                name="time"
                key={cursor}
                aria-label="Jump to time"
                defaultValue={localTime(cursor)}
                min={localTime(startMs)}
                max={localTime(endMs - 1)}
              />
              <button type="submit" className="btn sm">
                Jump
              </button>
            </form>
          </div>
          <div className="sc-info">
            <span>
              Avg. occupied <b>{stats.averageOccupied.toFixed(2)}</b>
            </span>
            {capacity && (
              <span>
                Queued at C <b>{duration(stats.fullMs)}</b>
              </span>
            )}
            {capacity && maxStarting && (
              <span>
                Queued at S below C <b>{duration(stats.startLimitedMs)}</b>
              </span>
            )}
            {longest && (
              <button
                type="button"
                className="sc-longest"
                title="Zoom to the longest continuous period with a backlog, spare capacity and S reached across this snapshot"
                onClick={() => {
                  setView(longest);
                  setCursor(longest.from + Math.floor((longest.to - longest.from) / 2));
                  setSelected(undefined);
                  setFirst(first);
                }}
              >
                Longest at S below C · {duration(longest.to - longest.from)} ↗
              </button>
            )}
          </div>
          <div className="sc-legend">
            {Object.entries(stages)
              .filter(([k]) => kinds.has(k))
              .map(([k, v]) => (
                <span key={k}>
                  <i style={{ background: v.color }} />
                  {v.label}
                </span>
              ))}
            <span>
              <i />
              Idle
            </span>
          </div>
          <Chart
            compact={compact}
            {...{ trace, index, view, cursor, first, selected, seek, zoom }}
          />
          {index.lanes.length > pageSize && (
            <div className="sc-tools">
              <button
                type="button"
                className="btn sm"
                disabled={!first}
                onClick={() => setFirst(first - pageSize)}
              >
                Previous slots
              </button>
              {first + 1} – {Math.min(first + pageSize, index.lanes.length)} of {index.lanes.length}
              <button
                type="button"
                className="btn sm"
                disabled={first + pageSize >= index.lanes.length}
                onClick={() => setFirst(first + pageSize)}
              >
                Next slots
              </button>
            </div>
          )}
          {!index.peak && <p>No occupied intervals in this snapshot.</p>}
          <div className="sc-tools">
            <input
              type="range"
              min={view.from}
              max={view.to - 1}
              value={cursor}
              aria-label="Time cursor"
              aria-valuetext={localTime(cursor)}
              onChange={(e) => seek(+e.target.value)}
            />
            <span>Click to inspect · Drag to zoom · Move the cursor with the slider</span>
          </div>
          {analysis && <WindowAnalysis trace={trace} index={index} from={view.from} to={view.to} />}
        </section>
        <Inspector
          trace={trace}
          index={index}
          cursor={cursor}
          run={selected}
          focus={focus}
          select={select}
        />
      </div>
      <p className="sc-note">
        Logical slots are reused after release. Counts include only these runs. Starting includes
        image and preparation. Window totals measure overlapping conditions, not the delay caused by
        a limit. Sample tracks show the latest reported value at the cursor.{" "}
        {!kinds.has("model") &&
          !kinds.has("tool") &&
          !kinds.has("backoff") &&
          "No per-run model or tool timing is available in this snapshot."}
      </p>
    </>
  );
}
