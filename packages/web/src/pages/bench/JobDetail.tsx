import { resolveMetrics } from "@zjunlp/orbit/metrics";
import { useMemo, useState } from "react";
import { useMetric } from "../../components/BenchMetrics.tsx";
import { ExportMenu } from "../../components/ExportMenu.tsx";
import { ReadStatus } from "../../components/ReadStatus.tsx";
import { TopBar } from "../../components/TopBar.tsx";
import { ConfirmDialog, Empty, Link, Loading, toast } from "../../components/ui.tsx";
import { api } from "../../lib/api.ts";
import { dateTime, duration } from "../../lib/format.ts";
import { navigate, setQuery, useLocation } from "../../lib/router.ts";
import { useAsync } from "../../lib/use.ts";
import { ConsolidateDialog } from "./ConsolidateDialog.tsx";
import { JobState, jobLabel } from "./common.tsx";
import { JobSetup, JobTiming } from "./JobEvidence.tsx";
import { JobResults } from "./JobResults.tsx";
import { ResourceUsage } from "./ResourceUsage.tsx";
import { useReports } from "./reports.tsx";
import "./workflow.css";
import "./inspection.css";

export function BenchJobDetail({ id }: { id: string }) {
  const [deleting, setDeleting] = useState(false);
  const [merging, setMerging] = useState(false);
  const { query } = useLocation();
  const tab = query.get("section") ?? "trials";
  const d = useAsync(
    async (signal) => ({
      ...(await api.benchJob(id, signal)),
      receivedAt: new Date().toISOString(),
    }),
    [id],
    { resetKey: id, poll: true, pollMs: 5000 },
  );
  const job = d.data?.job;
  const trials = d.data?.trials ?? [];
  const active = trials.filter((t) => t.state !== "done").length;
  const finished = trials.length - active;
  const generation = job?.reportDue
    ? -1
    : trials.reduce(
        (count, t) => count + (t.priorAttempts?.length ?? 0) + t.history.length,
        finished,
      );
  const saved = useReports(id, query, !!job && job.state !== "running", generation);
  const { report, requested, versions } = saved;
  const live = requested === null;
  const displayed = live && job?.state !== "running" ? versions[0] : report;
  const metrics = useMemo(() => resolveMetrics(job?.metrics ?? []), [job]);
  const [selectedMetric, setMetric] = useMetric(metrics);
  const metric = report ? metrics.find((m) => m.name === report.metric) : selectedMetric;
  const crumbs = [{ label: "Evaluations", href: "/bench" }, { label: job?.spec.benchmark ?? id }];
  if (!job || !d.data)
    return (
      <>
        <TopBar crumbs={crumbs} />
        {d.error ? (
          <Empty title="Could not load evaluation">
            <ReadStatus state={d} label="evaluation" />
          </Empty>
        ) : (
          <Loading />
        )}
      </>
    );
  const evidence = job.capabilities?.rescore === "evidence";
  const cancel = async () => {
    try {
      await api.benchCancel(job.id);
      toast("Job cancelled");
      d.reload();
    } catch (e) {
      toast((e as Error).message);
    }
  };
  const rescore = async () => {
    const n = trials.filter((t) => t.state === "done").length;
    if (
      !confirm(
        `${evidence ? "Recheck saved evidence for" : "Rescore"} ${n} finished trial(s)? Each gets a new verify run from saved solve output. The Agent is not rerun; earlier results remain in history.`,
      )
    )
      return;
    try {
      const r = await api.benchRescore(job.id);
      toast(
        `Verifying ${r.trials.length} trial(s)${r.skipped.length ? `; ${r.skipped.length} skipped` : ""}`,
      );
      d.reload();
    } catch (e) {
      toast((e as Error).message);
    }
  };
  const end = job.endedAt ? Date.parse(job.endedAt) : Date.now();

  return (
    <>
      <TopBar crumbs={crumbs} className="inspection-bar">
        <Link className="btn sm ghost" href={`/runs?q=${encodeURIComponent(`bench-${job.id}`)}`}>
          Runs
        </Link>
        <details
          className="bench-more"
          key={id}
          onBlur={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget)) e.currentTarget.open = false;
          }}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.currentTarget.open = false;
              e.currentTarget.querySelector("summary")?.focus();
            }
          }}
        >
          <summary className="btn sm">More</summary>
          <div
            className="bench-more-actions"
            onClickCapture={(e) => {
              if (e.target instanceof HTMLElement && e.target.closest("button,a"))
                e.currentTarget.closest("details")?.removeAttribute("open");
            }}
          >
            <Link className="btn sm" href={`/bench/compare?jobs=${encodeURIComponent(job.id)}`}>
              Compare current results
            </Link>
            <button
              type="button"
              className="btn sm"
              onClick={() => {
                saved.state.reload();
                d.reload();
              }}
            >
              Refresh results
            </button>
            {live &&
              (job.state === "running" ? (
                <button type="button" className="btn sm danger" onClick={cancel}>
                  Cancel job
                </button>
              ) : (
                <>
                  {job.capabilities?.rescore !== "none" && (
                    <button
                      type="button"
                      className="btn sm"
                      disabled={active > 0}
                      onClick={rescore}
                    >
                      {evidence ? "Recheck evidence" : "Rescore"}
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn sm"
                    disabled={active > 0}
                    onClick={() => setMerging(true)}
                  >
                    Merge retries
                  </button>
                  <button
                    type="button"
                    className="btn sm danger"
                    disabled={active > 0}
                    onClick={() => setDeleting(true)}
                  >
                    Delete job
                  </button>
                </>
              ))}
          </div>
        </details>
      </TopBar>
      {merging && (
        <ConsolidateDialog
          key={id}
          id={id}
          onClose={() => setMerging(false)}
          onMerged={() => {
            d.reload();
            saved.state.reload();
          }}
        />
      )}
      {deleting && (
        <ConfirmDialog
          title={`Delete bench job ${jobLabel(job)}`}
          expected={job.id}
          action="Delete this job"
          onClose={() => setDeleting(false)}
          onConfirm={async () => {
            const r = await api.benchDeleteJob(job.id);
            toast(
              `Deleted job and ${r.deleted.length} run(s)${r.leftovers.length ? `; ${r.leftovers.length} folder(s) left on disk` : ""}`,
            );
            navigate("/bench");
          }}
        >
          <p>
            This deletes the job <b>{jobLabel(job)}</b>, its {trials.length} trials and all of their
            solve and verify runs: logs, outputs, reports, Agent sessions and scores.
          </p>
        </ConfirmDialog>
      )}

      <div className="page">
        <div className="page-pad evaluation-detail">
          <header className="inspection-head">
            <div>
              <h1 className="page-title" title={jobLabel(job)}>
                {jobLabel(job)}
              </h1>
              <div className="inspection-meta">
                {live ? (
                  <>
                    <JobState state={job.state} />{" "}
                    {job.spec.methods.length === 1
                      ? job.spec.methods[0]?.name
                      : `${job.spec.methods.length} configurations`}{" "}
                    · {duration(end - Date.parse(job.createdAt))}
                  </>
                ) : (
                  report && (
                    <>
                      Saved report r{report.revision} · {report.reason} ·{" "}
                      {dateTime(report.createdAt)}
                    </>
                  )
                )}
                {live && job.reportDue ? (
                  <span role="status">Report pending · {job.reportDue.reason}</span>
                ) : displayed?.deliverable === false ? (
                  <span className="inspection-alert">
                    Cleanup unconfirmed · SDK delivery blocked
                  </span>
                ) : null}
                {job.folder && (
                  <Link href={`/runs?folder=${encodeURIComponent(job.folder)}`}>{job.folder}/</Link>
                )}
              </div>
            </div>
            <div className="inspection-actions">
              {(versions.length > 0 || !live) && (
                <select
                  aria-label="Report version"
                  className="input"
                  value={requested ?? ""}
                  onChange={(e) =>
                    setQuery(
                      { report: e.target.value, metric: null, page: null },
                      { replace: false },
                    )
                  }
                >
                  <option value="">Current results</option>
                  {!live && !report && <option value={requested}>Report r{requested}</option>}
                  {versions.map((r) => (
                    <option key={r.revision} value={r.revision}>
                      Report r{r.revision} · {r.reason}
                    </option>
                  ))}
                </select>
              )}
              <Link
                className="btn"
                href={`/bench/new?from=${encodeURIComponent(job.id)}`}
                title="Create a new evaluation using the current job setup"
              >
                Reuse setup
              </Link>
              {(live || report) && (
                <ExportMenu
                  source={{
                    kind: "job",
                    id: job.id,
                    report,
                    methods: job.spec.methods.map((m) => m.name),
                  }}
                />
              )}
            </div>
          </header>
          {d.error && <ReadStatus state={d} label="evaluation" />}
          {saved.notice}
          {!!job.policyWarnings?.length && (
            <ul className="warnbox" aria-label="Checkpoint scope">
              {job.policyWarnings.map((warning) => (
                <li key={warning}>{warning}</li>
              ))}
            </ul>
          )}
          {(live || report) && (
            <>
              <nav aria-label="Evaluation views" className="inspection-tabs">
                {["Trials", "Setup", "Timing"].map((label) => (
                  <button
                    type="button"
                    key={label}
                    aria-pressed={tab === label.toLowerCase()}
                    onClick={() =>
                      setQuery(
                        { section: label === "Trials" ? null : label.toLowerCase() },
                        { replace: false },
                      )
                    }
                  >
                    {label}
                  </button>
                ))}
              </nav>
              {tab === "setup" ? (
                <JobSetup key={id} job={job} report={report} />
              ) : tab === "timing" ? (
                <JobTiming key={id} id={id} active={active > 0} />
              ) : metric ? (
                <JobResults
                  job={job}
                  trials={trials}
                  summary={d.data.summary}
                  report={report}
                  metric={metric}
                  metrics={metrics}
                  setMetric={setMetric}
                />
              ) : (
                <div className="callout" role="alert">
                  The saved metric {report?.metric} is unavailable in this job. Download the report
                  to review its original values.
                </div>
              )}
              {(tab === "timing" || (live && tab === "trials")) && (
                <ResourceUsage key={`usage:${id}`} id={id} finished={finished} />
              )}
            </>
          )}
        </div>
      </div>
    </>
  );
}
