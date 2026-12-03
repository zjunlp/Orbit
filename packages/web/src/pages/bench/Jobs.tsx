import { fmtCi, fmtMetric, primaryMetric, resolveMetrics } from "@zjunlp/orbit/metrics";
import { IconCompare, IconFlask } from "../../components/icons.tsx";
import { PageHeader } from "../../components/PageHeader.tsx";
import { ReadStatus } from "../../components/ReadStatus.tsx";
import { TopBar } from "../../components/TopBar.tsx";
import { Empty, Link, Loading } from "../../components/ui.tsx";
import { api, type BenchJobFilter, type BenchJobList } from "../../lib/api.ts";
import { ago, jobPath } from "../../lib/format.ts";
import { navigate, onLinkClick, setQuery, useLocation } from "../../lib/router.ts";
import { useAsync } from "../../lib/use.ts";

import { JobState, jobLabel, summaryTitle } from "./common.tsx";
import "./launch.css";

export function BenchJobs() {
  const loc = useLocation();
  const selected = (loc.query.get("sel") ?? "").split(",").filter(Boolean);
  const query = loc.query.get("q") ?? "";
  const status = loc.query.get("state") ?? "all";
  const before = loc.query.get("before") || "";
  const key = JSON.stringify([query, status, before]);
  const jobs = useAsync(
    async (signal) => {
      let cursor: BenchJobFilter["before"];
      if (before) {
        try {
          cursor = JSON.parse(before);
        } catch {
          throw new Error("Invalid page link. Return to the latest evaluations.");
        }
      }
      const page = await api.benchJobsPage(
        {
          limit: 50,
          search: query,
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
  const toggle = (id: string) => {
    const next = selected.includes(id) ? selected.filter((x) => x !== id) : [...selected, id];
    setQuery({ sel: next.join(",") || null });
  };
  const filtered = (jobs.data?.jobs ?? []).filter((j) => {
    const verifying = j.state !== "running" && j.summary.some((s) => s.pending > 0);
    const state = verifying ? "verifying" : j.state;
    return (
      (status === "all" || state === status) &&
      `${jobLabel(j)} ${j.id} ${j.spec.benchmark} ${j.spec.methods.map((m) => m.name).join(" ")}`
        .toLowerCase()
        .includes(query.toLowerCase())
    );
  });

  return (
    <>
      <TopBar crumbs={[{ label: "Evaluations" }]}>
        <button
          type="button"
          className="btn sm"
          disabled={selected.length === 0}
          onClick={() =>
            navigate(`/bench/compare?jobs=${selected.map(encodeURIComponent).join(",")}`)
          }
        >
          <IconCompare size={14} /> Compare{selected.length ? ` (${selected.length})` : ""}
        </button>
        <Link className="btn primary sm" href="/bench/new">
          New evaluation
        </Link>
      </TopBar>
      <div className="page">
        <div className="page-pad col" style={{ gap: 16 }}>
          <PageHeader
            title="Evaluations"
            description={
              <>
                Every evaluation of a benchmark: configurations × tasks × seeds, each trial solved
                and then verified. Browse what can be evaluated under{" "}
                <Link href="/benchmarks">
                  Benchmarks
                  {benchmarks.data ? ` (${benchmarks.data.benchmarks.length} registered)` : ""}
                </Link>
                .
              </>
            }
          />
          {jobs.data && jobs.data.jobs.length > 0 && (
            <section className="eval-summary-strip" aria-label="Evaluation summary">
              <div className="eval-stat tone-indigo">
                <span>Shown evaluations</span>
                <b className="num">{filtered.length}</b>
                <small className="faint">
                  {filtered.length === jobs.data.jobs.length
                    ? "in current page"
                    : `of ${jobs.data.jobs.length} loaded`}
                </small>
              </div>
              <div className="eval-stat tone-cyan">
                <span>Active / verifying</span>
                <b className="num">
                  {
                    filtered.filter(
                      (j) => j.state === "running" || j.summary.some((s) => s.pending > 0),
                    ).length
                  }
                </b>
                <small className="faint">live jobs or pending verification</small>
              </div>
              <div className="eval-stat tone-emerald">
                <span>Completed</span>
                <b className="num">
                  {
                    filtered.filter(
                      (j) => j.state === "done" && !j.summary.some((s) => s.pending > 0),
                    ).length
                  }
                </b>
                <small className="faint">all trials verified</small>
              </div>
              <div className="eval-stat tone-violet">
                <span>Benchmarks covered</span>
                <b className="num">{new Set(filtered.map((j) => j.spec.benchmark)).size}</b>
                <small className="faint">distinct environments in view</small>
              </div>
            </section>
          )}
          <div className="evaluation-read-status">
            <ReadStatus state={jobs} label="evaluations" />
            <ReadStatus state={benchmarks} label="registrations" />
          </div>
          <div className="bench-home-toolbar">
            <input
              className="input"
              type="search"
              aria-label="Search evaluations"
              placeholder="Search evaluations, environments or configurations"
              value={query}
              maxLength={500}
              onChange={(e) => setQuery({ q: e.target.value || null, before: null })}
            />
            <select
              className="input"
              aria-label="Filter by evaluation state"
              value={status}
              onChange={(e) =>
                setQuery({ state: e.target.value === "all" ? null : e.target.value, before: null })
              }
            >
              <option value="all">All states</option>
              <option value="running">Running</option>
              <option value="verifying">Verification in progress</option>
              <option value="done">Ended</option>
              <option value="cancelled">Cancelled</option>
            </select>
          </div>
          {(jobs.data || before) && (
            <nav className="evaluation-pages" aria-label="Evaluation pages">
              <span className="muted">
                {before ? "Older evaluations" : "Latest evaluations"} · up to 50 per page
              </span>
              <div className="row">
                <button
                  type="button"
                  className="btn sm"
                  disabled={!before}
                  onClick={() => setQuery({ before: null }, { replace: false })}
                >
                  Latest evaluations
                </button>
                <button
                  type="button"
                  className="btn sm"
                  disabled={jobs.loading || !jobs.data?.next}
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
          ) : jobs.data.jobs.length === 0 && !query && status === "all" && !before ? (
            <Empty title="No evaluations yet" icon={<IconFlask size={36} />}>
              <p>
                Select a registered environment and configurations to start your first evaluation.
              </p>
              <p>
                <Link className="btn primary" href="/bench/new">
                  New evaluation
                </Link>
              </p>
            </Empty>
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
            <section className="card">
              <div className="card-h">
                Evaluations <span className="sub">{filtered.length} shown</span>
              </div>
              <section
                className="bench-home-table"
                aria-label="Evaluation results"
                // biome-ignore lint/a11y/noNoninteractiveTabindex: Keyboard users scroll the bounded results table.
                tabIndex={0}
              >
                <JobTable jobs={filtered} selected={selected} toggle={toggle} />
              </section>
            </section>
          )}
        </div>
      </div>
    </>
  );
}

function JobTable({
  jobs,
  selected,
  toggle,
}: {
  jobs: BenchJobList["jobs"];
  selected: string[];
  toggle: (id: string) => void;
}) {
  return (
    <table className="table">
      <thead>
        <tr>
          <th style={{ width: 28 }} />
          <th>Job</th>
          <th>Benchmark</th>
          <th>Execution</th>
          <th title="Primary metric ± 95% CI over valid trials · valid/total trials">
            Results by configuration
          </th>
          <th className="r">Created</th>
        </tr>
      </thead>
      <tbody>
        {jobs.map((j) => {
          const m = primaryMetric(resolveMetrics(j.metrics));
          const pending = j.summary.reduce((n, s) => n + s.pending, 0);
          const total = j.summary.reduce((n, s) => n + s.trials, 0);
          return (
            <tr
              key={j.id}
              className={`click${selected.includes(j.id) ? " sel" : ""}`}
              onClick={() => navigate(jobPath(j.id))}
            >
              <td onClick={(e) => e.stopPropagation()}>
                <input
                  type="checkbox"
                  aria-label={`Select ${jobLabel(j)} for comparison`}
                  checked={selected.includes(j.id)}
                  onChange={() => toggle(j.id)}
                />
              </td>
              <td>
                <Link
                  href={jobPath(j.id)}
                  style={{ color: "var(--text)", fontWeight: 600 }}
                  onClick={(e) => {
                    e.stopPropagation();
                    onLinkClick(e);
                  }}
                >
                  {jobLabel(j)}
                </Link>
                {j.spec.name && <div className="mono faint">{j.id}</div>}
                {j.folder && <div className="mono faint">{j.folder}/</div>}
              </td>
              <td>
                {j.spec.benchmark}
                {j.capabilities?.identity && j.capabilities.identity.id !== j.spec.benchmark && (
                  <div className="faint">{j.capabilities.identity.name}</div>
                )}
              </td>
              <td>
                <JobState state={j.state} />
                {j.state !== "running" && pending > 0 && (
                  <div className="muted">Verifying saved output</div>
                )}
                <div className="faint">
                  {total - pending}/{total} finished
                </div>
                <progress
                  className="bench-job-progress"
                  value={total - pending}
                  max={Math.max(total, 1)}
                  aria-label={`${total - pending} of ${total} trials finished`}
                />
              </td>
              <td className="wrap">
                <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
                  <span className="faint">{m.label}</span>
                  {j.summary.map((s) => {
                    const mean = s.metrics[m.name]?.mean;
                    const range = m.range;
                    const pct =
                      mean === undefined || mean === null
                        ? null
                        : range && range[1] > range[0]
                          ? ((mean - range[0]) / (range[1] - range[0])) * 100
                          : mean;
                    const oriented = pct === null ? null : m.higherIsBetter ? pct : 100 - pct;
                    const tone =
                      s.invalid > 0
                        ? "bad"
                        : oriented === null
                          ? ""
                          : oriented >= 80
                            ? "score-hi"
                            : oriented >= 40
                              ? "score-mid"
                              : "score-lo";
                    return (
                      <span
                        key={s.method}
                        className={`chip${tone ? ` ${tone}` : ""}`}
                        title={summaryTitle(s)}
                      >
                        {s.method} <b>{fmtMetric(mean, m)}</b>
                        {fmtCi(s.metrics[m.name], m) && (
                          <span className="faint">{fmtCi(s.metrics[m.name], m)}</span>
                        )}
                        <span className="faint">
                          {s.valid}/{s.trials}
                        </span>
                      </span>
                    );
                  })}
                </div>
              </td>
              <td className="r faint">{ago(j.createdAt)}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
