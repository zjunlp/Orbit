import {
  jobDeletionScope,
  matchesJobDeletion,
  resolveMetrics,
  trialRunIds,
} from "@zjunlp/orbit/metrics";
import { useCallback, useMemo, useState } from "react";
import { useMetric } from "../../components/BenchMetrics.tsx";
import { reportDeletion } from "../../components/CleanupNotice.tsx";
import { ExportMenu } from "../../components/ExportMenu.tsx";
import { MoreMenu } from "../../components/MoreMenu.tsx";
import { ReadStatus } from "../../components/ReadStatus.tsx";
import { TopBar } from "../../components/TopBar.tsx";
import { ConfirmDialog, Empty, Link, Loading, toast } from "../../components/ui.tsx";
import { api, type CalibrationReport, HttpError } from "../../lib/api.ts";
import { dateTime, duration } from "../../lib/format.ts";
import { navigate, setQuery, useLocation } from "../../lib/router.ts";
import { removeRuns } from "../../lib/runs-store.ts";
import { useScrollRestore } from "../../lib/scroll.ts";
import { ConsolidateDialog } from "./ConsolidateDialog.tsx";
import { JobState, jobLabel } from "./common.tsx";
import { useEvaluationDetail } from "./evaluation-detail.ts";
import { reviewHref } from "./inspection.ts";
import { JobSetup, JobTiming } from "./JobEvidence.tsx";
import { JobResults } from "./JobResults.tsx";
import { ResourceUsage } from "./ResourceUsage.tsx";
import { useReports } from "./reports.tsx";
import { useRescore } from "./rescore.tsx";
import "./workflow.css";
import "./inspection.css";

function CalibrationState({ report, active }: { report: CalibrationReport; active: number }) {
  const label = report.mode === "policy" ? "Policy integration" : "Sample calibration";
  if (report.phase !== "done")
    return (
      <span>
        {label} {!active && report.budget?.executionEndedAt ? "waiting for cleanup" : report.phase}
      </span>
    );
  if (report.calibrated) return <strong>{label} passed</strong>;
  return <strong className="inspection-alert">{label} not passed</strong>;
}

export function BenchJobDetail({ id }: { id: string }) {
  const [deleting, setDeleting] = useState<ReturnType<typeof jobDeletionScope> | null>(null);
  const [merging, setMerging] = useState(false);
  const [cancellation, setCancellation] = useState<"pending" | "accepted" | null>(null);
  const { path, query } = useLocation();
  const tab = query.get("section") ?? "trials";
  const d = useEvaluationDetail(id, query.has("report"));
  const job = d.data?.job;
  const trials = d.data?.trials;
  const changed = useMemo(() => {
    if (!deleting || !trials) return false;
    return !matchesJobDeletion(deleting, new Set(trials.flatMap(trialRunIds)), trials.length);
  }, [deleting, trials]);
  const active = d.data?.progress.active ?? 0;
  const finished = d.data?.progress.counts.done ?? 0;
  const generation = d.data?.progress.generation ?? 0;
  const saved = useReports(id, query, !!job && job.state !== "running", generation);
  const rescore = useRescore(id, d.reload);
  const { report, requested, versions } = saved;
  const live = requested === null;
  const [timingReady, setTimingReady] = useState(false);
  const timingTable = useCallback((table: HTMLTableElement | null) => setTimingReady(!!table), []);
  const timing = tab === "timing";
  const ready = !!job && (live || !!report) && (timing ? timingReady : tab === "trials");
  const timingScope = `timing:${id}:${requested ?? "live"}`;
  const scrollKey = timing ? `${timingScope}:${query.get("runPage") ?? 1}` : reviewHref(id, query);
  const scroll = useScrollRestore<HTMLDivElement>(
    scrollKey,
    ready,
    timing ? timingScope : query.get("view") === "matrix" ? "matrix" : "list",
  );
  const calibration = live ? d.data?.calibration : undefined;
  const failedChecks =
    calibration?.phase === "done" ? calibration.checks.filter((c) => c.result === "failed") : [];
  const displayed = live && !active && job?.state !== "running" ? versions[0] : report;
  const metrics = useMemo(() => resolveMetrics(job?.metrics ?? []), [job]);
  const [selectedMetric, setMetric] = useMetric(metrics);
  const metric = report ? metrics.find((m) => m.name === report.metric) : selectedMetric;
  const crumbs = [{ label: "Evaluations", href: "/bench" }, { label: job?.spec.benchmark ?? id }];
  if (!job || !trials || !d.data)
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
    if (cancellation) return;
    setCancellation("pending");
    try {
      const response = await api.benchCancel(job.id);
      setCancellation("accepted");
      toast(response.state === "cancelled" ? "Cancellation requested" : "Job already ended");
    } catch (e) {
      setCancellation(null);
      toast(`Could not confirm cancellation: ${(e as Error).message}`);
    } finally {
      d.reload();
    }
  };
  const locked =
    active > 0 || cancellation === "pending" || rescore.pending || d.loading || !!d.error;
  const end = job.endedAt ? Date.parse(job.endedAt) : Date.now();

  return (
    <>
      <TopBar crumbs={crumbs} className="inspection-bar">
        <Link className="btn sm ghost" href={`/schedule?jobs=${encodeURIComponent(job.id)}`}>
          Schedule
        </Link>
        <Link className="btn sm ghost" href={`/runs?q=${encodeURIComponent(`bench-${job.id}`)}`}>
          Runs
        </Link>
      </TopBar>
      {merging && (
        <ConsolidateDialog
          key={id}
          id={id}
          onClose={() => setMerging(false)}
          onMerged={() => {
            d.reload();
            saved.reload();
          }}
        />
      )}
      {deleting && (
        <ConfirmDialog
          title={`Delete bench job ${jobLabel(job)}`}
          expected={job.id}
          action="Delete this job"
          blocked={
            changed
              ? "The trials or runs changed. Close this dialog and review the job again."
              : locked || job.state === "running"
                ? "Wait for the job to finish and refresh its details before deleting."
                : undefined
          }
          onClose={() => setDeleting(null)}
          onConfirm={async () => {
            const r = await api.benchDeleteJob(job.id, deleting).catch((error) => {
              if (error instanceof HttpError && error.status === 409) d.reload();
              throw error;
            });
            removeRuns(r.deleted);
            reportDeletion(r, job.id);
            if (location.pathname === path) navigate("/bench");
          }}
        >
          <p>
            This deletes <b>{jobLabel(job)}</b>, {deleting.expectedTrials}{" "}
            {deleting.expectedTrials === 1 ? "trial" : "trials"} and {deleting.expectedRuns.length}{" "}
            {deleting.expectedRuns.length === 1 ? "run" : "runs"}, including previous attempts,
            logs, outputs, reports, Agent sessions and scores.
          </p>
        </ConfirmDialog>
      )}

      <div className="page" ref={scroll} data-scroll-key={ready ? scrollKey : undefined}>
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
                    {calibration && <CalibrationState report={calibration} active={active} />}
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
                  value={saved.invalid ? "invalid" : (requested ?? "")}
                  onChange={(e) =>
                    setQuery(
                      { report: e.target.value, metric: null, page: null },
                      { replace: false },
                    )
                  }
                >
                  <option value="">Current results</option>
                  {saved.invalid ? (
                    <option value="invalid">Invalid report version</option>
                  ) : !live && !saved.listed ? (
                    <option value={requested}>Report r{requested}</option>
                  ) : null}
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
              <MoreMenu>
                <Link
                  className="btn sm"
                  href={`/bench/compare?${new URLSearchParams({ jobs: job.id, metric: (metric ?? selectedMetric).name })}`}
                >
                  Compare current results
                </Link>
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => {
                    saved.reload();
                    d.reload();
                  }}
                >
                  Refresh results
                </button>
                {live &&
                  (job.state === "running" ? (
                    <button
                      type="button"
                      className="btn sm danger"
                      disabled={!!cancellation}
                      onClick={cancel}
                    >
                      Cancel job
                    </button>
                  ) : (
                    <>
                      {job.capabilities?.rescore !== "none" && (
                        <button
                          type="button"
                          className="btn sm"
                          disabled={locked}
                          onClick={() => void rescore.submit(evidence, finished)}
                        >
                          {evidence ? "Recheck evidence" : "Rescore"}
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn sm"
                        disabled={locked}
                        onClick={() => setMerging(true)}
                      >
                        Merge retries
                      </button>
                      <button
                        type="button"
                        className="btn sm danger"
                        disabled={locked}
                        onClick={() => setDeleting(jobDeletionScope(trials))}
                      >
                        Delete job
                      </button>
                    </>
                  ))}
              </MoreMenu>
            </div>
          </header>
          {d.error && <ReadStatus state={d} label="evaluation" />}
          {live && cancellation && job.state === "running" && !d.error && (
            <div className="callout" role="status">
              {cancellation === "pending" ? "Requesting cancellation…" : "Refreshing job status…"}
            </div>
          )}
          {live && rescore.notice}
          {saved.notice}
          {failedChecks.length > 0 && (
            <section className="warnbox col" aria-label="Failed checks">
              {failedChecks.map((check) => (
                <div key={check.name}>
                  <strong>Failed · {check.name}</strong> · {check.detail}{" "}
                  {check.trials.slice(0, 4).map((id) => (
                    <Link key={id} className="chip link" href={reviewHref(job.id, query, { id })}>
                      Trial {id.split(".").pop()}
                    </Link>
                  ))}
                  {check.trials.length > 4 && <span> +{check.trials.length - 4}</span>}
                </div>
              ))}
            </section>
          )}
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
              ) : timing ? (
                <JobTiming
                  key={id}
                  id={id}
                  active={active > 0}
                  generation={generation}
                  tableRef={timingTable}
                />
              ) : metric ? (
                <JobResults
                  job={job}
                  trials={trials}
                  progress={d.data.progress}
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
              {(timing || (live && tab === "trials")) && (
                <ResourceUsage key={`usage:${id}`} id={id} finished={finished} />
              )}
            </>
          )}
        </div>
      </div>
    </>
  );
}
