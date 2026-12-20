import type { ScheduleRun, ScheduleTrace } from "@zjunlp/orbit/contracts";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { IconSearch } from "../../components/icons.tsx";
import { runStages, type ScheduleIndex } from "../../lib/schedule-index.ts";
import { callWindow, isInterrupted } from "./analysis.ts";
import { type CallKind, callNotes, elapsedMs, measureCalls, recordedStages } from "./calls.ts";
import { clock, duration, elapsedText, stages } from "./format.ts";
import "./Inspector.css";

interface Props {
  trace: ScheduleTrace;
  index: ScheduleIndex;
  cursor: number;
  run: ScheduleRun | undefined;
  select: (run: ScheduleRun) => void;
  focus: (run: ScheduleRun, from?: number, to?: number) => void;
}

function Page<T>({
  title,
  rows,
  size,
  initial = 0,
  children,
}: {
  title: string;
  rows: T[];
  size: number;
  initial?: number;
  children: (row: T) => ReactNode;
}) {
  const [page, setPage] = useState(initial);
  const last = Math.max(0, Math.ceil(rows.length / size) - 1);
  const offset = Math.min(page, last) * size;
  return (
    <>
      <div className="si-caption">
        <strong>
          {title} · {rows.length.toLocaleString()}
        </strong>
        {last > 0 && (
          <div className="si-pager">
            <button
              type="button"
              disabled={!offset}
              aria-label={`Previous ${title.toLowerCase()}`}
              onClick={() => setPage(offset / size - 1)}
            >
              ‹
            </button>
            {offset / size + 1}/{last + 1}
            <button
              type="button"
              disabled={offset / size >= last}
              aria-label={`Next ${title.toLowerCase()}`}
              onClick={() => setPage(offset / size + 1)}
            >
              ›
            </button>
          </div>
        )}
      </div>
      {rows.slice(offset, offset + size).map(children)}
    </>
  );
}

const callNames = { model: "Model wait", tool: "Tool execution", backoff: "Retry backoff" };

function CallTotals({
  run,
  filter,
  change,
}: {
  run: ScheduleRun;
  filter?: CallKind;
  change: (value?: CallKind) => void;
}) {
  const totals = useMemo(() => measureCalls(run), [run]);
  if (
    !run.timing &&
    !totals.model.count &&
    !totals.tool.count &&
    !totals.backoff.count &&
    !run.timingIssue &&
    !run.pending?.length
  )
    return run.leasedMs !== undefined && run.phase !== "verify" ? (
      <p>No model or tool timing recorded for this run.</p>
    ) : null;
  const { model, gateway, retries, unsuccessful } = totals;
  return (
    <div className="si-calls">
      <div className="si-caption">
        <strong>Run totals</strong>
        <span>
          {run.timing === "complete"
            ? "Agent complete"
            : run.timing === "partial"
              ? "Partial timing"
              : "Coverage unknown"}
        </span>
      </div>
      {run.timingIssue && <p className="si-flags">{run.timingIssue}</p>}
      {!!run.pending?.length && (
        <div className="si-pending">
          <p>
            {isInterrupted(run) ? "Interrupted" : "Open at last observation"} · {run.pending.length}{" "}
            {run.pending.length === 1 ? "call" : "calls"} excluded from totals
          </p>
          <Page title="Unfinished" rows={run.pending} size={3}>
            {(call) => (
              <p key={call.callId} title={call.callId}>
                {callNames[call.kind]} · started {clock(call.startMs)}
              </p>
            )}
          </Page>
        </div>
      )}
      {(["model", "tool", "backoff"] as const).map((kind) => {
        if (kind === "backoff" && !totals.backoff.count) return null;
        const { count, ms } = totals[kind];
        const measured = count > 0 || run.timing === "complete";
        return (
          <button
            key={kind}
            type="button"
            aria-pressed={filter === kind}
            disabled={!count}
            onClick={() => change(filter === kind ? undefined : kind)}
            title={
              measured
                ? `${callNames[kind]} · ${ms} ms${count ? " · Toggle stage filter" : ""}`
                : undefined
            }
          >
            <i style={{ background: stages[kind].color }} />
            <span>{callNames[kind]}</span>
            {measured ? (
              <>
                <span>
                  {count} {count === 1 ? "call" : "calls"}
                </span>
                <strong>{elapsedText(ms)}</strong>
              </>
            ) : (
              <span className="si-missing">Not recorded</span>
            )}
          </button>
        );
      })}
      {model.count > 0 && (
        <p>
          Model wait includes network time.
          {gateway.count === 0 && <> Gateway unavailable · 0/{model.count} calls.</>}
          {gateway.count > 0 && (
            <>
              {" "}
              Gateway forwarding accounted for{" "}
              <strong title={`${gateway.ms} ms`}>{elapsedText(gateway.ms)}</strong> across{" "}
              {gateway.count}/{model.count} calls.
            </>
          )}
        </p>
      )}
      {(retries > 0 || unsuccessful > 0) && (
        <p className="si-flags">
          {[
            retries ? `${retries} ${retries === 1 ? "retry" : "retries"}` : "",
            unsuccessful ? `${unsuccessful} unsuccessful` : "",
          ]
            .filter(Boolean)
            .join(" · ")}
        </p>
      )}
    </div>
  );
}

function CallSummary({ run }: { run: ScheduleRun }) {
  const { model, tool } = useMemo(() => measureCalls(run), [run]);
  if (!run.timing && !model.count && !tool.count) return null;
  const format = (row: typeof model) =>
    row.count || run.timing === "complete" ? elapsedText(row.ms) : "—";
  return (
    <span className="si-summary">
      Model {format(model)} · Tool {format(tool)}
      {run.timing === "partial" ? " · Partial" : ""}
    </span>
  );
}

const stagePageSize = 6;

function Details({ trace, index, run, cursor, focus }: Props & { run: ScheduleRun }) {
  const lane = index.byRun.get(run.id);
  const spans = useMemo(() => recordedStages(run, runStages(index, run)), [index, run]);
  const active =
    lane === undefined ? undefined : (index.markerAt(lane, cursor) ?? index.spanAt(lane, cursor));
  const [filter, setFilter] = useState<CallKind>();
  const [picked, setPicked] = useState<{ callId: string; at: number }>();
  const selectedId =
    picked && picked.at === cursor
      ? picked.callId
      : active?.run === run
        ? active.callId
        : undefined;
  const rows = useMemo(
    () => (filter ? (run.calls ?? run.spans).filter((s) => s.kind === filter) : spans),
    [spans, run, filter],
  );
  const callTime = useMemo(() => callWindow(rows), [rows]);
  const selectedIndex = useMemo(() => {
    if (selectedId) return rows.findIndex((s) => s.callId === selectedId);
    return active?.run === run
      ? rows.findIndex((s) => s.startMs === active.startMs && s.kind === active.kind)
      : -1;
  }, [rows, selectedId, active, run]);
  const activePage = Math.max(0, Math.floor(selectedIndex / stagePageSize));
  const related = useMemo(() => {
    const trials = new Set(run.trialIds);
    return trials.size
      ? trace.runs.filter(
          (other) => other.id !== run.id && other.trialIds?.some((id) => trials.has(id)),
        )
      : [];
  }, [trace, run]);
  const queueEnd = run.leasedMs ?? run.cancelledMs ?? trace.endMs;
  const fields = [
    ["Run", run.id],
    ["Task", run.task],
    ["Job", run.jobId],
    ["Benchmark", run.benchmark],
    ["Method", run.method],
    ["Policy", run.policy],
    ["Round", run.round?.toString()],
    ["Result", run.result],
    ["Chain", run.chain],
    ["Batch", run.batch],
    ["Node", run.node],
    ["Submitted", clock(run.submittedMs)],
    ["Leased", run.leasedMs !== undefined ? clock(run.leasedMs) : undefined],
    [
      "First environment up",
      run.startingUntilMs !== undefined && run.startingUntilMs < trace.endMs
        ? clock(run.startingUntilMs)
        : undefined,
    ],
    ["Released", run.releasedMs !== undefined ? clock(run.releasedMs) : undefined],
    ["Cancelled", run.cancelledMs !== undefined ? clock(run.cancelledMs) : undefined],
  ];
  return (
    <section>
      <div className="si-heading">
        <h3 title={run.state}>
          {[lane !== undefined ? `Slot ${lane + 1}` : undefined, run.phase, run.state]
            .filter(Boolean)
            .join(" · ")}
        </h3>
        <button type="button" onClick={() => focus(run)}>
          Fit run
        </button>
      </div>
      <dl className="si-meta">
        {fields.map(
          ([name, value]) =>
            value && (
              <div key={name}>
                <dt>{name}</dt>
                <dd title={value}>{value}</dd>
              </div>
            ),
        )}
      </dl>
      <div className="si-timing">
        <span>
          {cursor >= run.submittedMs && cursor < queueEnd ? "Wait so far" : "Queue wait"}{" "}
          <strong>
            {duration(
              (cursor >= run.submittedMs ? Math.min(cursor, queueEnd) : queueEnd) - run.submittedMs,
            )}
          </strong>
        </span>
        {run.leasedMs !== undefined && (
          <span>
            Held <strong>{duration((run.releasedMs ?? trace.endMs) - run.leasedMs)}</strong>
          </span>
        )}
      </div>
      {run.releasedMs === undefined && run.cancelledMs === undefined && (
        <p>Measured through the trace cutoff.</p>
      )}
      {!!run.waits?.length && (
        <details className="si-waits">
          <summary>Queue reasons · {run.waits.length}</summary>
          <Page title="Intervals" rows={run.waits} size={4}>
            {(wait) => (
              <p key={`${wait.startMs}-${wait.reason}`}>
                {clock(wait.startMs)} · {wait.reason} · {duration(wait.endMs - wait.startMs)}
              </p>
            )}
          </Page>
        </details>
      )}
      <CallTotals run={run} filter={filter} change={setFilter} />
      {callTime.overlap > 0 && (
        <p>
          Some calls overlap. Totals sum each call separately.{" "}
          {filter ? callNames[filter] : "All calls"} · union {elapsedText(callTime.union)} · overlap{" "}
          {elapsedText(callTime.overlap)}.
        </p>
      )}
      {rows.length > 0 && (
        <Page
          key={`${filter ?? "all"}-${activePage}`}
          initial={activePage}
          title={filter ? callNames[filter] : "Stages"}
          rows={rows}
          size={stagePageSize}
        >
          {(span) => {
            const { label, color } = stages[span.kind];
            const name = span.label ? `${label} · ${span.label}` : label;
            const notes = callNotes(span);
            const tooltip = [
              name,
              `${clock(span.startMs)} – ${clock(span.endMs)}`,
              `${elapsedMs(span)} ms`,
              notes,
              span.callId,
            ]
              .filter(Boolean)
              .join(" · ");
            return (
              <button
                type="button"
                key={span.callId ?? span.startMs}
                className="si-stage"
                aria-current={span === rows[selectedIndex]}
                title={tooltip}
                onClick={() => {
                  const at = Math.min(
                    trace.endMs - 1,
                    Math.floor(span.startMs + (span.endMs - span.startMs) / 2),
                  );
                  setPicked(span.callId ? { callId: span.callId, at } : undefined);
                  focus(run, span.startMs, span.endMs);
                }}
              >
                <i style={{ background: color }} />
                <span>
                  {span.label &&
                  (span.kind === "model" || span.kind === "tool" || span.kind === "backoff")
                    ? span.label
                    : name}
                </span>
                <time>{clock(span.startMs)}</time>
                <strong>{elapsedText(elapsedMs(span))}</strong>
                {notes && (
                  <small className={span.outcome && span.outcome !== "ok" ? "si-flags" : undefined}>
                    {notes}
                  </small>
                )}
              </button>
            );
          }}
        </Page>
      )}
      {related.length > 0 && (
        <Page title="Same trial" rows={related} size={3}>
          {(other) => (
            <button
              type="button"
              key={other.id}
              className="si-related"
              onClick={() => focus(other)}
            >
              <strong>{other.phase}</strong>
              <span title={other.id}>{other.id}</span>
            </button>
          )}
        </Page>
      )}
    </section>
  );
}

type Mode = "Queued" | "Occupied" | "All";

function RunList({ trace, index, cursor, run, focus, select }: Props) {
  const [mode, setMode] = useState<Mode>("Queued");
  const [query, setQuery] = useState("");
  const ordered = useMemo(
    () => trace.runs.toSorted((a, b) => a.submittedMs - b.submittedMs),
    [trace],
  );
  const term = query.trim().toLowerCase();
  const matches = useMemo(
    () =>
      !term
        ? ordered
        : ordered.filter(
            (row) =>
              [
                row.id,
                row.task,
                row.jobId,
                row.benchmark,
                row.method,
                row.policy,
                row.result,
                row.round?.toString(),
                row.chain,
                row.batch,
                row.node,
                row.phase,
                row.state,
              ].some((value) => value?.toLowerCase().includes(term)) ||
              row.trialIds?.some((id) => id.toLowerCase().includes(term)),
          ),
    [ordered, term],
  );
  const now = index.countsAt(cursor).timeMs;
  const rows = useMemo(
    () =>
      mode === "All"
        ? matches
        : matches.filter((row) =>
            mode === "Queued"
              ? row.submittedMs <= now && now < (row.leasedMs ?? row.cancelledMs ?? trace.endMs)
              : row.leasedMs !== undefined &&
                row.leasedMs <= now &&
                now < (row.releasedMs ?? trace.endMs),
          ),
    [mode, matches, now, trace],
  );
  return (
    <section>
      <div className="si-heading">
        <h3>Runs at cursor</h3>
        <time>{clock(cursor)}</time>
      </div>
      <div className="si-modes">
        {(["Queued", "Occupied", "All"] as const).map((label) => (
          <button
            type="button"
            key={label}
            aria-pressed={mode === label}
            onClick={() => setMode(label)}
          >
            {label}
          </button>
        ))}
      </div>
      <label className="si-search">
        <IconSearch size={14} />
        <input
          type="search"
          aria-label="Search runs"
          placeholder="Search tasks, runs, chains…"
          value={query}
          onChange={(event) => setQuery(event.currentTarget.value)}
        />
      </label>
      <Page
        key={mode + term}
        title={
          mode === "Queued" ? "Longest wait" : mode === "Occupied" ? "Active runs" : "All runs"
        }
        rows={rows}
        size={15}
      >
        {(row) => {
          const lane = index.byRun.get(row.id);
          const span =
            mode === "Occupied" && lane !== undefined ? index.spanAt(lane, cursor) : undefined;
          const text = span ? stages[span.kind].label : row.phase;
          return (
            <button
              type="button"
              key={row.id}
              className="si-result"
              aria-current={row.id === run?.id}
              title={`${row.task ?? row.phase} · ${row.id}`}
              onClick={() => (mode === "All" ? focus(row) : select(row))}
            >
              <strong>{row.task ?? row.id}</strong>
              <span>{[text, row.chain ?? (row.task && row.id)].filter(Boolean).join(" · ")}</span>
              <time>
                {mode === "Queued"
                  ? duration(cursor - row.submittedMs)
                  : mode === "Occupied"
                    ? `Slot ${(lane ?? 0) + 1}`
                    : clock(row.submittedMs)}
              </time>
              {mode !== "Queued" && <CallSummary run={row} />}
            </button>
          );
        }}
      </Page>
      {!rows.length && (
        <p>
          {term
            ? "No matches in this view."
            : mode === "All"
              ? "No runs in this trace."
              : `No ${mode.toLowerCase()} runs here.`}
        </p>
      )}
    </section>
  );
}

export function Inspector(props: Props) {
  const ref = useRef<HTMLElement>(null);
  const { run } = props;
  useEffect(() => {
    if (run && ref.current) ref.current.scrollTop = 0;
  }, [run]);
  return (
    <aside className="si-inspector" aria-label="Run inspector" ref={ref}>
      {run ? (
        <Details key={run.id} {...props} run={run} />
      ) : (
        <section>
          <h3>Run details</h3>
          <p>Select a stage or run to see its timing and related trials.</p>
        </section>
      )}
      <RunList {...props} />
    </aside>
  );
}
