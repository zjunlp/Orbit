import { fmtCi, fmtMetric, primaryMetric, resolveMetrics } from "@zjunlp/orbit/metrics";
import { useEffect, useRef } from "react";
import {
  IconAlert,
  IconBot,
  IconCheck,
  IconChevron,
  IconClock,
  IconCompare,
  IconFlask,
  IconFolder,
  IconLayers,
  IconLibrary,
  IconLoader,
  IconPlus,
  IconSearch,
  IconX,
} from "../../components/icons.tsx";
import { PageHeader } from "../../components/PageHeader.tsx";
import { ReadStatus } from "../../components/ReadStatus.tsx";
import { Empty, Link, Loading } from "../../components/ui.tsx";
import { api, type BenchJobFilter, type BenchJobSummaryList } from "../../lib/api.ts";
import { ago, dateTime, jobPath } from "../../lib/format.ts";
import { overlayOpen, useHotkeys } from "../../lib/hotkeys.ts";
import { navigate, setQuery, useLocation } from "../../lib/router.ts";
import { useRunsState } from "../../lib/runs-store.ts";
import { useScrollRestore } from "../../lib/scroll.ts";
import { useAsync } from "../../lib/use.ts";
import { jobLabel, summaryTitle } from "./common.tsx";
import { MAX_COMPARE_JOBS } from "./conditions.ts";
import "./evaluations.css";

type Job = BenchJobSummaryList["jobs"][number];
const states = {
  all: "All",
  running: "Running",
  verifying: "Verifying",
  done: "Completed",
  cancelled: "Cancelled",
} as const;
function stage(job: Job) {
  return job.state !== "running" && job.summary.some((s) => s.pending > 0)
    ? "verifying"
    : job.state;
}
function totals(job: Job) {
  return job.summary.reduce(
    (n, s) => ({
      total: n.total + s.trials,
      pending: n.pending + s.pending,
      valid: n.valid + s.valid,
      invalid: n.invalid + s.invalid,
      unknown: n.unknown + s.unknown,
    }),
    { total: 0, pending: 0, valid: 0, invalid: 0, unknown: 0 },
  );
}

function evaluationStart(registered: number | undefined, error: string | null) {
  if (error)
    return {
      hint: "Retry the registration check to see which benchmarks are available.",
      action: (
        <Link key="check" className="btn" href="/benchmarks?mode=local">
          <IconLibrary size={16} /> Check registrations
        </Link>
      ),
    };
  if (registered === undefined) return { hint: "Checking registered benchmarks…", action: null };
  if (!registered)
    return {
      hint: "Register a benchmark, then choose tasks and an agent for your first evaluation.",
      action: (
        <Link className="btn primary" href="/benchmarks?mode=add">
          <IconPlus size={16} /> Add a benchmark
        </Link>
      ),
    };
  return {
    hint: "Choose a registered benchmark and an agent, then review the tasks before starting.",
    action: (
      <Link className="btn primary" href="/bench/new">
        <IconPlus size={16} /> New evaluation
      </Link>
    ),
  };
}

export function BenchJobs() {
  const loc = useLocation();
  const selected = [...new Set((loc.query.get("sel") ?? "").split(",").filter(Boolean))];
  const query = loc.query.get("q") ?? "";
  const term = query.trim();
  const status = loc.query.get("state") ?? "all";
  const before = loc.query.get("before") || "";
  const key = JSON.stringify([term, status, before]);
  const search = useRef<HTMLInputElement>(null);
  const typed = useRef("");
  const submitSearch = useRef<(() => void) | null>(null);
  const list = useRef<HTMLTableSectionElement>(null);
  const jobs = useAsync(
    async (signal) => {
      // Only typing waits. The URL and resetKey already reflect the current input.
      if (term && typed.current === term) {
        typed.current = "";
        await new Promise<void>((resolve) => {
          const finish = () => {
            clearTimeout(timer);
            signal.removeEventListener("abort", finish);
            submitSearch.current = null;
            resolve();
          };
          const timer = setTimeout(finish, 220);
          submitSearch.current = finish;
          signal.addEventListener("abort", finish, { once: true });
        });
        signal.throwIfAborted();
      }
      let cursor: BenchJobFilter["before"];
      if (before) {
        try {
          cursor = JSON.parse(before);
        } catch {
          throw new Error("Invalid page link. Return to the latest evaluations.");
        }
      }
      const page = await api.benchJobSummaries(
        {
          limit: 50,
          search: term,
          state: status === "all" ? undefined : (status as BenchJobFilter["state"]),
          before: cursor,
        },
        signal,
      );
      if (before && page.next === undefined)
        throw new Error(
          "This server cannot browse older evaluations. Return to the latest evaluations and update Orbit.",
        );
      return { ...page, receivedAt: new Date().toISOString() };
    },
    [key],
    { resetKey: key, poll: true, pollMs: 4000 },
  );
  const benchmarks = useAsync(
    async (signal) => ({
      benchmarks: await api.benchmarks(signal),
      receivedAt: new Date().toISOString(),
    }),
    [],
  );
  const registered = benchmarks.data?.benchmarks.length;
  const scrollKey = `evaluations:${key}`;
  const hasRows = Boolean(jobs.data?.jobs.length);
  const scroll = useScrollRestore<HTMLDivElement>(scrollKey, hasRows, scrollKey);
  const start = evaluationStart(registered, benchmarks.error);
  const noJobs = jobs.data?.jobs.length === 0 && !query && status === "all" && !before;
  // Setup and the first evaluation can be completed in a terminal while this page stays open.
  const reloadRegistrations = benchmarks.reload;
  const waitingForFirst = useRef(false);
  useEffect(() => {
    if (noJobs) waitingForFirst.current = true;
    if (hasRows && waitingForFirst.current) {
      waitingForFirst.current = false;
      reloadRegistrations();
    }
  }, [noJobs, hasRows, reloadRegistrations]);
  const needsSetup = noJobs && registered === 0 && !benchmarks.loading && !benchmarks.error;
  useEffect(() => {
    if (!needsSetup) return;
    window.addEventListener("focus", reloadRegistrations);
    return () => window.removeEventListener("focus", reloadRegistrations);
  }, [needsSetup, reloadRegistrations]);
  const canCompare = selected.length > 0 && selected.length <= MAX_COMPARE_JOBS;
  const toggle = (id: string) => {
    const next = selected.includes(id) ? selected.filter((x) => x !== id) : [...selected, id];
    setQuery({ sel: next.join(",") || null });
  };
  const compare = () => {
    if (canCompare) navigate(`/bench/compare?jobs=${selected.map(encodeURIComponent).join(",")}`);
  };
  const clearSelection = () => setQuery({ sel: null });
  const filter = (value: string) =>
    setQuery({ state: value === "all" ? null : value, before: null });
  // Older daemons return a recent unfiltered list.
  const filtered = (jobs.data?.jobs ?? []).filter(
    (j) =>
      (status === "all" || stage(j) === status) &&
      `${jobLabel(j)} ${j.id} ${j.spec.benchmark} ${j.spec.methods.map((m) => m.name).join(" ")}`
        .toLowerCase()
        .includes(term.toLowerCase()),
  );
  const hidden = jobs.data
    ? selected.filter((id) => !filtered.some((job) => job.id === id)).length
    : 0;
  const focusRow = (delta: number) => {
    const rows = list.current?.rows;
    if (!rows?.length) return;
    const i = Array.from(rows).findIndex((r) => r.contains(document.activeElement));
    const index =
      i < 0 ? (delta > 0 ? 0 : rows.length - 1) : Math.max(0, Math.min(rows.length - 1, i + delta));
    rows[index]?.querySelector<HTMLAnchorElement>(".ev-name")?.focus();
  };
  useHotkeys({
    "/": () => {
      if (!overlayOpen()) search.current?.focus();
    },
    j: () => {
      if (!overlayOpen()) focusRow(1);
    },
    k: () => {
      if (!overlayOpen()) focusRow(-1);
    },
    x: () => {
      if (!overlayOpen())
        list.current?.querySelector<HTMLInputElement>("tr:focus-within input")?.click();
    },
    o: () => {
      if (!overlayOpen())
        list.current?.querySelector<HTMLAnchorElement>("tr:focus-within .ev-name")?.click();
    },
    c: () => {
      if (!overlayOpen()) compare();
    },
    Escape: (event) => {
      if (overlayOpen()) return;
      if (event.target === search.current) {
        if (query) setQuery({ q: null, before: null });
        else search.current?.blur();
      } else if (selected.length && !(event.target instanceof HTMLSelectElement)) clearSelection();
    },
  });
  const invalid = filtered.find((j) => j.summary.some((s) => s.invalid));
  const statusLine = (
    <div className="ev-sync">
      <ReadStatus state={jobs} label="evaluations" compact />
      <ReadStatus state={benchmarks} label="registrations" compact />
    </div>
  );
  const error = jobs.error || benchmarks.error;
  return (
    <div className="page" ref={scroll} data-scroll-key={hasRows ? scrollKey : undefined}>
      <div className="page-pad ev-home">
        <PageHeader title="Evaluations">
          <Link className="btn ghost ev-history" href="/configurations">
            <IconLayers size={15} /> Setup history
          </Link>
          {!noJobs && start.action}
        </PageHeader>
        {error && statusLine}
        <Signals invalid={invalid} />
        {!noJobs && (
          <div className="ev-tools">
            <fieldset className="ev-states" aria-label="Evaluation state">
              {Object.entries(states).map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  aria-pressed={status === value}
                  title={
                    value === "verifying"
                      ? "Includes cancelled evaluations with pending results"
                      : undefined
                  }
                  onClick={() => filter(value)}
                >
                  {label}
                </button>
              ))}
            </fieldset>
            <select
              className="input ev-compact"
              aria-label="Filter by evaluation state"
              value={status}
              onChange={(e) => filter(e.target.value)}
            >
              {Object.entries(states).map(([value, label]) => (
                <option key={value} value={value}>
                  {value === "all" ? "All states" : label}
                </option>
              ))}
            </select>
            <div className="search ev-search">
              <IconSearch size={15} />
              <input
                ref={search}
                className="input"
                type="search"
                aria-label="Search evaluations"
                aria-keyshortcuts="/"
                placeholder="Search evaluations"
                value={query}
                maxLength={500}
                onChange={(e) => {
                  const next = e.target.value.trim();
                  if (next !== term) typed.current = next;
                  setQuery({ q: e.target.value || null, ...(next !== term && { before: null }) });
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.nativeEvent.isComposing) submitSearch.current?.();
                }}
              />
              {!query && <kbd>/</kbd>}
            </div>
          </div>
        )}
        {jobs.data && jobs.data.next === undefined && (
          <p className="muted">
            This server returns recent evaluations only. Update Orbit to browse full history.
          </p>
        )}
        {!jobs.data ? (
          jobs.error ? (
            <Empty title="Could not load evaluations">Retry evaluations to load the list.</Empty>
          ) : (
            <Loading what="Loading evaluations" />
          )
        ) : noJobs ? (
          <section className="ev-welcome" aria-labelledby="first-evaluation">
            <div className="ev-first-icon">
              <IconFlask size={26} />
            </div>
            <h2 id="first-evaluation">
              {jobs.error ? "No evaluations in the last update" : "No evaluations yet"}
            </h2>
            <p>{start.hint}</p>
            {start.action}
            <nav className="ev-first-links" aria-label="Prepare your workspace">
              <Link href="/benchmarks">
                <IconLibrary /> Browse benchmarks <IconChevron size={13} />
              </Link>
              <Link href="/agents">
                <IconBot /> Explore agents <IconChevron size={13} />
              </Link>
              <Link href="/settings">
                <IconFolder /> Check local storage <IconChevron size={13} />
              </Link>
            </nav>
          </section>
        ) : !filtered.length ? (
          <Empty title="No matching evaluations">
            <p>Change the search or filters to see more results.</p>
            <button
              type="button"
              className="btn sm"
              onClick={() => setQuery({ q: null, state: null, before: null })}
            >
              Clear evaluation filters
            </button>
          </Empty>
        ) : (
          <section className="ev-table num" aria-label="Evaluation results">
            <table>
              <thead>
                <tr>
                  <th aria-label="Compare" />
                  <th>Evaluation</th>
                  <th>Status</th>
                  <th>Trials</th>
                  <th>Score</th>
                  <th>Created</th>
                  <th aria-label="Open" />
                </tr>
              </thead>
              <tbody ref={list}>
                {filtered.map((job) => (
                  <JobRow
                    key={job.id}
                    job={job}
                    selected={selected.includes(job.id)}
                    toggle={toggle}
                  />
                ))}
              </tbody>
            </table>
          </section>
        )}
        {(jobs.data || before) && !noJobs && (
          <nav className="ev-pages" aria-label="Evaluation pages">
            <span>
              {filtered.length} {filtered.length === 1 ? "evaluation" : "evaluations"}
              {before || jobs.data?.next ? " on this page" : ""}
            </span>
            <div className="row">
              {before && (
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => setQuery({ before: null }, { replace: false })}
                >
                  Latest evaluations
                </button>
              )}
              <button
                type="button"
                className="btn sm"
                disabled={!jobs.data?.next}
                onClick={() => {
                  if (jobs.data?.next)
                    setQuery({ before: JSON.stringify(jobs.data.next) }, { replace: false });
                }}
              >
                Older evaluations
              </button>
            </div>
          </nav>
        )}
        {selected.length > 0 && (
          <div className="ev-actions">
            <div role="status">
              <b>{selected.length} selected</b>
              {hidden > 0 && <span className="muted"> · {hidden} outside this page</span>}
            </div>
            <button
              type="button"
              className="btn ghost sm"
              onClick={clearSelection}
              title="Clear selection (Esc)"
            >
              Clear selection
            </button>
            <Link
              className="btn sm"
              href={`/schedule?jobs=${selected.map(encodeURIComponent).join(",")}`}
            >
              Schedule
            </Link>
            {!canCompare && <span role="alert">Choose up to {MAX_COMPARE_JOBS} evaluations.</span>}
            <button
              type="button"
              className="btn sm primary"
              disabled={!canCompare}
              onClick={compare}
              aria-keyshortcuts="c"
            >
              <IconCompare size={14} /> Compare ({selected.length})
            </button>
          </div>
        )}
        <footer className="ev-footer">
          <span className="ev-registrations">
            <Link href="/benchmarks?mode=local">
              Benchmarks{registered !== undefined ? ` (${registered} registered)` : ""}
            </Link>
            {!error && <ReadStatus state={benchmarks} label="registrations" compact />}
          </span>
          {!error && <ReadStatus state={jobs} label="evaluations" compact />}
        </footer>
      </div>
    </div>
  );
}

function Signals({ invalid }: { invalid?: Job }) {
  const snapshot = useRunsState();
  let manual = 0;
  let waiting = 0;
  for (const run of snapshot.runs.values()) {
    if (run.state !== "queued" || run.remote || run.stopRequested) continue;
    if (run.placement?.mode === "manual") manual++;
    else waiting++;
  }
  const count = invalid ? totals(invalid).invalid : 0;
  const showQueue = (manual > 0 || waiting > 0) && !snapshot.error;
  if (!invalid && !showQueue) return null;
  return (
    <div className="ev-signals">
      {invalid && (
        <Link href={`${jobPath(invalid.id)}?result=invalid`}>
          <IconAlert size={15} />
          <span title={jobLabel(invalid)}>
            {count} invalid {count === 1 ? "trial" : "trials"} in {jobLabel(invalid)}
          </span>
          <IconChevron size={13} />
        </Link>
      )}
      {showQueue && (
        <Link href="/resources">
          <IconClock size={15} />
          {[
            manual && `${manual} ${manual === 1 ? "run needs" : "runs need"} manual assignment`,
            waiting && `${waiting} ${waiting === 1 ? "run" : "runs"} waiting for resources`,
            !snapshot.connected && "last seen",
          ]
            .filter(Boolean)
            .join(" · ")}
          <IconChevron size={13} />
        </Link>
      )}
    </div>
  );
}

function JobRow({
  job,
  selected,
  toggle,
}: {
  job: Job;
  selected: boolean;
  toggle: (id: string) => void;
}) {
  const { total, valid, pending, invalid, unknown } = totals(job);
  const state = stage(job);
  const live = state === "running" || state === "verifying";
  const metric = primaryMetric(resolveMetrics(job.metrics));
  const path = jobPath(job.id);
  const name = jobLabel(job);
  const configs = job.spec.methods;
  const description = [
    job.spec.benchmark,
    configs.length === 1 ? configs[0]?.name : `${configs.length} setups`,
    job.folder && `${job.folder}/`,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <tr
      className={selected ? "ev-picked" : undefined}
      onClick={(event) => {
        if (event.target instanceof Element && event.target.closest("a, input, label")) return;
        if (!getSelection()?.toString()) navigate(path);
      }}
    >
      <td>
        <label>
          <input
            type="checkbox"
            checked={selected}
            onChange={() => toggle(job.id)}
            aria-label={`Select ${name} for comparison`}
          />
        </label>
      </td>
      <td>
        <Link
          href={path}
          className="ev-name"
          title={name === job.id ? name : `${name} · ${job.id}`}
        >
          {name}
        </Link>
        <div className="ev-detail" title={description}>
          {description}
        </div>
      </td>
      <td className="ev-stage">
        <span>
          {state === "running" ? (
            <IconLoader size={14} className="spin" />
          ) : state === "verifying" ? (
            <IconClock size={14} />
          ) : state === "cancelled" ? (
            <IconX size={14} />
          ) : (
            <IconCheck size={14} />
          )}{" "}
          {state === "verifying" && job.state === "cancelled"
            ? "Cancelled · pending"
            : states[state]}
        </span>
      </td>
      <td className="ev-progress">
        {live ? (
          <>
            {total - pending} / {total} finished
            {total > 0 && (
              <progress
                value={total - pending}
                max={total}
                aria-label={`${total - pending} of ${total} trials finished`}
              />
            )}
          </>
        ) : (
          <>
            {" "}
            {valid} / {total} valid
          </>
        )}
        {invalid > 0 && (
          <Link className="ev-invalid" href={`${path}?result=invalid`}>
            {invalid} invalid
          </Link>
        )}
        {unknown > 0 && (
          <Link className="ev-unknown" href={`${path}?result=unknown`}>
            {unknown} unknown
          </Link>
        )}
      </td>
      <td className="ev-scores">
        {job.summary.length === 0
          ? "—"
          : job.summary.map((s) => {
              const stat = s.metrics[metric.name];
              const ci = fmtCi(stat, metric);
              return (
                <div
                  className="ev-score"
                  key={s.method}
                  title={`${s.method} · ${metric.label} · ${summaryTitle(s)} ${ci}`}
                >
                  {job.summary.length > 1 && <span className="ellipsis">{s.method}</span>}
                  <b>{fmtMetric(stat?.mean, metric)}</b>
                  {ci && <span>{ci}</span>}
                </div>
              );
            })}
        {(metric.label !== "Score" || pending > 0) &&
          job.summary.some((s) => s.metrics[metric.name]?.mean != null) && (
            <span>
              {metric.label === "Score"
                ? "Partial"
                : metric.label + (pending > 0 ? " · partial" : "")}
            </span>
          )}
      </td>
      <td className="ev-time">
        <time dateTime={job.createdAt} title={dateTime(job.createdAt)}>
          {ago(job.createdAt)}
        </time>
      </td>
      <td>
        <IconChevron size={15} />
      </td>
    </tr>
  );
}
