// One bench trial (task × method × seed) on one page: what it concluded and anything abnormal, the
// solve → verify timeline with measured use, then tabs. The adapter's `review` decides the content
// tabs: the views a trial is read through first (replays, test reports, documents; one per file,
// rendered by kind through `FILE_VIEWS`), Rubric from its items, the remaining files together under
// Evidence, and Details for its facts and any fields this UI does not know. Without a review (older
// trials and adapters) the page guesses: the solve's Markdown report and the verifier's JSON
// (trial/Legacy.tsx). The configuration, the Agent session and all outputs are always there.
import {
  fmtMetric,
  type MetricDef,
  metricValue,
  resolveMetrics,
  SCORE,
} from "@zjunlp/orbit/metrics";
import { sampleLabel } from "@zjunlp/orbit/naming";
import { Fragment, useMemo, useState } from "react";
import { ExportMenu } from "../components/ExportMenu.tsx";
import { ReadStatus } from "../components/ReadStatus.tsx";
import { useEvaluationDetail } from "./bench/evaluation-detail.ts";
import {
  binaryResult,
  evidenceHref,
  filterRows,
  pageSize,
  type ReviewRow,
  reviewHref,
  reviewRows,
  reviewRunHref,
  reviewRunQuery,
  sortSamples,
} from "./bench/inspection.ts";
import { useReports } from "./bench/reports.tsx";
import { useRescore } from "./bench/rescore.tsx";
import "./bench/inspection.css";
import { IconAlert, IconRefresh } from "../components/icons.tsx";
import { TopBar } from "../components/TopBar.tsx";
import { Empty, Link, Loading, StateBadge, toast, useNow } from "../components/ui.tsx";
import { api, type BenchJob, type Outcome, type Review, type Run, type Trial } from "../lib/api.ts";
import {
  dateTime,
  duration,
  fmtScore,
  formatResourceUsage,
  isActive,
  runDuration,
  shortId,
} from "../lib/format.ts";
import { useHotkeys } from "../lib/hotkeys.ts";
import {
  extraFields,
  fileLabel,
  isBlank,
  isReplay,
  REVIEW_FIELDS,
  resolveKind,
  reviewTabs,
} from "../lib/review.ts";
import { navigate, setQuery, useLocation } from "../lib/router.ts";
import { loadRun, useRun } from "../lib/runs-store.ts";
import { useAsync } from "../lib/use.ts";
import { ArtifactsTab } from "./run/Artifacts.tsx";
import { RunReportQuery } from "./run/ReportLink.tsx";
import { TrajectoryTab } from "./run/Trajectory.tsx";
import { GraderView, ReportView } from "./trial/Legacy.tsx";
import { Value } from "./trial/parts.tsx";
import { DetailsView, EvidenceView, FILE_VIEWS } from "./trial/Review.tsx";
import { RubricView } from "./trial/Rubric.tsx";

interface TabDef {
  key: string;
  label: string;
  count?: number;
}

/** A run from the live store, else fetched once. */
function useRunOnce(id: string | null) {
  const live = useRun(id ?? "");
  const status = useAsync(
    async (signal) => {
      if (id && !live && !(await loadRun(id, signal))) throw new Error("Run no longer available.");
    },
    [id, !!live],
    { resetKey: id },
  );
  return {
    run: id ? live : undefined,
    error: status.error,
    loading: status.loading,
    reload: status.reload,
  };
}

/** The trial's other metrics; the score itself is the headline of the page. */
function TrialMetrics({ o, metrics }: { o: Outcome | null; metrics: MetricDef[] }) {
  // Next to the score, a metric without a value or a percentage equal to it says nothing new.
  const score = metricValue(o, SCORE);
  const rest = resolveMetrics(metrics).filter((m) => {
    const v = metricValue(o, m.name);
    return m.name !== SCORE && v !== null && !(m.unit === "%" && v === score);
  });
  if (!o || rest.length === 0) return null;
  return (
    <div className="trial-metrics">
      {[...rest.filter((m) => m.primary), ...rest.filter((m) => !m.primary)].map((m) => (
        <span key={m.name} className={m.primary ? "primary" : ""} title={m.description}>
          <span className="faint">{m.label}</span> <b>{fmtMetric(metricValue(o, m.name), m)}</b>
        </span>
      ))}
    </div>
  );
}

function useTrialReview(jobId: string) {
  const loc = useLocation();
  const d = useEvaluationDetail(jobId, loc.query.has("report"));
  const { requested, report, notice } = useReports(jobId, loc.query);
  const job = d.data?.job;
  const trials = d.data?.trials;
  const rows = useMemo(
    () =>
      job && trials && (requested === null || report)
        ? reviewRows(job, trials, report?.metric ?? SCORE, report)
        : [],
    [job, trials, requested, report],
  );
  return { jobId, loc, d, requested, report, notice, rows };
}

export function TrialPage({ jobId, trialId }: { jobId: string; trialId: string }) {
  // Keep the job poll and selected revision across adjacent trials. Only evidence and actions reset.
  const review = useTrialReview(jobId);
  return <TrialView key={trialId} trialId={trialId} {...review} />;
}

function TrialView({
  jobId,
  trialId,
  loc,
  d,
  requested,
  report,
  notice,
  rows,
}: ReturnType<typeof useTrialReview> & { trialId: string }) {
  const rescore = useRescore(jobId, d.reload, trialId);
  const job = d.data?.job;
  const search = loc.query.toString();
  const position = useMemo(
    () => job && trialPosition(job, rows, trialId, new URLSearchParams(search)),
    [job, rows, trialId, search],
  );
  const row = position?.row;
  const trial = row?.trial;
  const [deriving, setDeriving] = useState(false);
  const solveRead = useRunOnce(trial?.solveRunId ?? null);
  const verifyRead = useRunOnce(trial?.verifyRunId ?? null);
  const solve = solveRead.run,
    verify = verifyRead.run;
  const back = reviewHref(jobId, loc.query, undefined, position?.page);
  const review = trial?.outcome?.review ?? null;
  const rechecking = !trial?.outcome && !!trial?.history.at(-1)?.outcome.review;
  const plan = useMemo(() => reviewTabs(review?.files ?? []), [review]);
  const tabs: TabDef[] = useMemo(() => {
    if (rechecking) return [{ key: "verification", label: "Verification" }, ...ALWAYS_TABS];
    if (!review) return LEGACY_TABS;
    const own = (i: number): TabDef => ({
      key: `f${i}`,
      label: review.files[i] ? fileLabel(review.files[i]) : `File ${i + 1}`,
    });
    const out = [...plan.main, ...plan.documents].map(own);
    if (review.items.length)
      out.push({ key: "rubric", label: "Rubric", count: review.items.length });
    if (plan.rest.length > 1)
      out.push({ key: "evidence", label: "Evidence", count: plan.rest.length });
    else out.push(...plan.rest.map(own));
    if (Object.keys(review.details).length || extraFields(review, REVIEW_FIELDS).length)
      out.push({ key: "details", label: "Details" });
    return [...out, ...ALWAYS_TABS];
  }, [review, plan, rechecking]);
  // A saved file link follows the file between Evidence and its own tab.
  const requestedTab = loc.query.get("tab");
  const requestedFile = Number(loc.query.get("file") ?? Number.NaN);
  const asked =
    requestedTab === "evidence" && plan.documents.includes(requestedFile)
      ? `f${requestedFile}`
      : requestedTab;
  const linked = /^f(\d+)$/.exec(asked ?? "");
  const grouped = linked && plan.rest.length > 1 && plan.rest.includes(Number(linked[1]));
  const tab = grouped
    ? "evidence"
    : tabs.some((t) => t.key === asked)
      ? (asked as string)
      : (tabs[0]?.key as string);
  const evidenceFile = grouped ? Number(linked[1]) : requestedFile;
  const now = useNow(
    1000,
    Boolean((solve && isActive(solve.state)) || (verify && isActive(verify.state))),
  );
  const crumbs = [
    { label: "Evaluations", href: "/bench" },
    { label: job?.spec.name ?? jobId, href: back },
    { label: row ? `${row.task} · ${row.method}` : trialId },
  ];

  if (!d.data || !job)
    return (
      <>
        <TopBar crumbs={crumbs} />
        {d.error ? <ReadStatus state={d} label="evaluation" /> : <Loading />}
      </>
    );
  if (requested !== null && !report)
    return (
      <>
        <TopBar crumbs={crumbs} />
        {notice}
        <Link href={back}>Back to the report</Link>
      </>
    );
  const navigation = (
    <>
      <button
        type="button"
        className="btn sm"
        aria-label="Refresh trial"
        title="Refresh trial"
        onClick={d.reload}
        disabled={d.loading}
      >
        <IconRefresh size={14} className={d.loading ? "spin" : ""} />
      </button>
      {position && <TrialNavigation {...position} />}
    </>
  );
  if (!trial)
    return (
      <>
        <TopBar crumbs={crumbs} className="trial-workspace-bar">
          {navigation}
        </TopBar>
        <div className="page">
          <div className="page-pad col">
            {d.error && <ReadStatus state={d} label="evaluation" />}
            <h1 className="page-title">{row?.task ?? "Trial not found"}</h1>
            {report && (
              <strong>
                Report r{report.revision} · {row?.method ?? trialId}
              </strong>
            )}
            {row && (
              <>
                <span>
                  {row.evaluation} · {report?.metric} {row.value ?? "—"}
                </span>
                <div className="mono">
                  Solve {row.solveRunId ?? "—"} · Verify {row.verifyRunId ?? "—"}
                </div>
              </>
            )}
            <div role="alert" className="callout">
              {row?.unavailable ?? "This trial is not in the selected result set."}
            </div>
            <Link href={back}>Back to {report ? `report r${report.revision}` : "evaluation"}</Link>
          </div>
        </div>
      </>
    );
  const deriveLegacy = async () => {
    if (deriving) return;
    setDeriving(true);
    try {
      const { methods: lines } = await api.methods();
      const revision = lines
        .flatMap((line) => line.revisions)
        .find((r) => r.results.some((x) => x.job === job.id && x.method === trial.method));
      if (!revision) throw new Error("No configuration version is available for this trial.");
      navigate(deriveHref(job.id, revision.revision, trial.id, trial.method));
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setDeriving(false);
    }
  };
  const o = trial.outcome;
  const method = job.spec.methods.find((m) => m.name === trial.method);
  const evidence = job.capabilities?.rescore === "evidence";
  const replay = review?.files.some(isReplay) ?? false;
  const binary = binaryResult(row, job);
  const rescoreLabel = evidence ? "Recheck evidence" : "Rescore";
  const active = d.data.progress.active > 0;
  const showRescore =
    !report &&
    job.state !== "running" &&
    trial.state === "done" &&
    job.capabilities?.rescore !== "none";
  // A missing Run read does not prove the solve never started. Batches may have episode evidence.
  const noSolveOutput =
    showRescore &&
    !active &&
    job.capabilities?.rescore === "score" &&
    !trial.batch &&
    trial.verifyRunId === null &&
    trial.history.length === 0 &&
    o?.evaluation === "invalid" &&
    !o.review &&
    !o.episode &&
    ((trial.solveRunId === null && o.execution === "skipped") ||
      (solve?.state === "failed" && solve.startedAt === null));

  return (
    <>
      <TopBar crumbs={crumbs} className="trial-workspace-bar">
        {!report &&
          job.revisions[trial.method] &&
          !["empty", "oracle"].includes(
            job.spec.methods.find((m) => m.name === trial.method)?.agent ?? "",
          ) && (
            <Link
              className="btn sm"
              href={deriveHref(
                job.id,
                job.revisions[trial.method]?.revision ?? "",
                trial.id,
                trial.method,
              )}
              title="Copy this configuration to adjust its model, reasoning effort or optional files in a new evaluation"
            >
              Adjust configuration
            </Link>
          )}
        {!report &&
          !job.revisions[trial.method] &&
          method &&
          !["empty", "oracle"].includes(method.agent) && (
            <button
              type="button"
              className="btn sm"
              disabled={deriving}
              aria-busy={deriving}
              onClick={() => void deriveLegacy()}
              title="Adjust the configuration reconstructed from this older evaluation"
            >
              {deriving ? "Loading configuration…" : "Adjust configuration"}
            </button>
          )}
        {noSolveOutput && (
          <Link
            className="btn sm"
            href={`/bench/new?from=${encodeURIComponent(job.id)}`}
            title="Review the full evaluation in a new draft"
          >
            Reuse setup
          </Link>
        )}
        {showRescore && !noSolveOutput && (
          <button
            type="button"
            className="btn sm"
            disabled={active || rescore.pending || d.loading || !!d.error}
            onClick={() => void rescore.submit(evidence, 1)}
            title={
              active
                ? "Wait until all trials finish"
                : evidence
                  ? "Check saved evidence without rerunning the environment"
                  : "Verify and score again from the saved solve output"
            }
          >
            {rescoreLabel}
          </button>
        )}
        {report ? (
          <Link
            className="btn sm"
            href={back}
            title="Export the complete report revision from its evaluation"
          >
            Back to report r{report.revision}
          </Link>
        ) : (
          trial.solveRunId && (
            <ExportMenu source={{ kind: "trial", id: trial.id }} primary={false} />
          )
        )}
        {navigation}
      </TopBar>
      {d.error && <ReadStatus state={d} label="evaluation" />}
      {!report && rescore.notice}
      {notice}
      {[solveRead, verifyRead].map((s, i) =>
        s.error ? (
          <div key={String(i)} role="alert" className="callout">
            {i ? "Verify" : "Solve"} run unavailable · {s.error}{" "}
            <button
              type="button"
              className="btn sm"
              disabled={s.loading}
              aria-busy={s.loading}
              onClick={s.reload}
            >
              {s.loading ? "Retrying…" : "Retry"}
            </button>
          </div>
        ) : null,
      )}
      <div className="run-head trial-head">
        <div className="row" style={{ gap: 12, flexWrap: "wrap" }}>
          {report && <strong>Report r{report.revision}</strong>}
          <TrialResult t={trial} binary={binary} evidence={evidence} />
          <h1 className="ellipsis">
            {trial.task} <span className="faint">·</span> {trial.method}
            {(trial.sampleRef || (job.spec.seeds ?? 1) > 1) && (
              <span className="faint"> #{sampleLabel(trial)}</span>
            )}
          </h1>
          <div className="spacer" />
          {o && o.evaluation === "valid" && o.score !== null && binary === null && (
            <span className="trial-score num">
              {fmtScore(o.score)}
              <span className="faint"> / {fmtScore(o.maxScore)}</span>
            </span>
          )}
        </div>
        <div className="meta">
          <span className="chip mono">{job.spec.benchmark}</span>
          {report && replay && !o?.environmentDigests && (
            <span className="chip">Environment recording unpinned</span>
          )}
          {method && (
            <span className="chip mono">
              {method.agent}
              {method.candidate ? ` · candidate ${method.candidate.digest.slice(7, 15)}` : ""}
              {method.entrypoint ? ` · ${method.entrypoint}` : ""}
              {method.model ? ` · ${method.model}` : ""}
              {method.effort ? ` · ${method.effort}` : ""}
            </span>
          )}
          {o && (
            <span className="inspection-execution">
              Execution <b>{o.execution}</b> · Evaluation <b>{o.evaluation}</b> · Cleanup{" "}
              <b className={o.cleanup === "failed" ? "inspection-alert" : ""}>{o.cleanup}</b>
            </span>
          )}
          {trial.verification && (
            <span className="chip" title={verificationText(trial.verification)}>
              verified by {trial.verification.by} · {trial.verification.environment} environment
            </span>
          )}
          {o?.evaluation === "valid" && <TrialMetrics o={o} metrics={job.metrics} />}
          {!report && <span className="faint">{dateTime(trial.createdAt)}</span>}
        </div>
        {(o?.issues ?? trial.issues).length > 0 && (
          <div className={`trial-issues${o?.evaluation === "valid" ? " neutral" : ""}`}>
            <IconAlert size={13} />
            <span>{(o?.issues ?? trial.issues).join(" · ")}</span>
          </div>
        )}
        {noSolveOutput && (
          <p className="muted">
            The solve never started, so there is no output to rescore. Reuse setup opens a draft
            with all tasks and configurations.
          </p>
        )}
        <details className="disclosure" open={!replay}>
          <summary>Execution details</summary>
          <div className="trial-timeline">
            <PhaseCard label="Solve" run={solve} trial={trial} now={now} />
            <span className="faint">→</span>
            {!trial.verifyRunId &&
            trial.verification &&
            (trial.verification.by === "runner" || trial.verification.environment === "shared") ? (
              <div className="card phase" title={verificationText(trial.verification)}>
                <b>Verify</b> <span className="faint">{verificationText(trial.verification)}</span>
              </div>
            ) : (
              <PhaseCard label="Verify" run={verify} trial={trial} now={now} />
            )}
          </div>
          {trial.history.length > 0 && <ScoringHistory trial={trial} query={loc.query} />}
        </details>
      </div>
      <nav className="tabs">
        {tabs.map((t, i) => (
          <a
            key={t.key}
            href={evidenceHref(loc.query, `?tab=${t.key}`)}
            className={tab === t.key ? "on" : ""}
            onClick={(e) => {
              if (e.metaKey || e.ctrlKey) return;
              e.preventDefault();
              setQuery({ tab: i === 0 ? null : t.key, file: null }, { replace: false, hash: "" });
            }}
          >
            {t.label}
            {t.count !== undefined && <span className="count">{t.count}</span>}
          </a>
        ))}
      </nav>
      <div className="page" style={{ display: "flex", flexDirection: "column" }}>
        <RunReportQuery.Provider value={reviewRunQuery(loc.query, trial)}>
          <TabBody
            key={`${trial.id}/${report?.revision ?? "live"}/${trial.solveRunId}/${trial.verifyRunId}`}
            tab={tab}
            report={report?.revision}
            trial={trial}
            job={job}
            review={review}
            solve={solve}
            verify={verify}
            runErrors={{ solve: solveRead.error, verify: verifyRead.error }}
            evidence={plan.rest}
            evidenceFile={Number.isInteger(evidenceFile) ? evidenceFile : null}
          />
        </RunReportQuery.Provider>
      </div>
    </>
  );
}

const ALWAYS_TABS: TabDef[] = [
  { key: "config", label: "Configuration" },
  { key: "session", label: "Agent trajectory" },
  { key: "outputs", label: "Outputs" },
];
const LEGACY_TABS: TabDef[] = [
  { key: "report", label: "Report" },
  { key: "judge", label: "Grader" },
  ...ALWAYS_TABS,
];
function TabBody(props: {
  tab: string;
  report?: number;
  trial: Trial;
  job: BenchJob;
  review: Review | null;
  solve: Run | undefined;
  verify: Run | undefined;
  runErrors: Record<"solve" | "verify", string | null>;
  evidence: number[];
  evidenceFile: number | null;
}) {
  const { tab, trial, job, review, solve, verify } = props;
  const trialContext = { job: job.id, trial: trial.id, report: props.report };
  const missingRun = (phase: "solve" | "verify") => {
    if (phase === "solve" ? trial.solveRunId : trial.verifyRunId)
      return props.runErrors[phase] ? (
        <Empty title={`Could not load ${phase} run`}>Retry the failed request above.</Empty>
      ) : (
        <Loading what={`Loading ${phase} run`} />
      );
    return (
      <Empty title={`No ${phase} run`}>
        {trial.state === "done"
          ? `This trial has no ${phase} run.`
          : `Waiting for the ${phase} run.`}
      </Empty>
    );
  };
  const file = /^f(\d+)$/.exec(tab);
  if (file && review) {
    const f = review.files[Number(file[1])];
    if (!f) return <Empty title="No such file" />;
    const run = f.phase === "solve" ? solve : verify;
    if (!run) return missingRun(f.phase);
    const View = FILE_VIEWS[resolveKind(f).kind];
    return (
      <View
        key={`${tab}/${run.id}/${f.path}`}
        run={run}
        file={f}
        review={review}
        solve={solve}
        trialContext={trialContext}
      />
    );
  }
  if (tab === "rubric" && review) return <RubricView items={review.items} />;
  if (tab === "evidence" && review)
    return (
      <EvidenceView
        trialContext={trialContext}
        review={review}
        indexes={props.evidence}
        selected={props.evidenceFile}
        missingRun={missingRun}
        solve={solve}
        verify={verify}
      />
    );
  if (tab === "details" && review) return <DetailsView review={review} />;
  if (tab === "config") return <TrialConfiguration job={job} trial={trial} />;
  if (tab === "verification") return <Loading what="Waiting for verification" />;
  if (tab === "report") return solve ? <ReportView run={solve} /> : missingRun("solve");
  if (tab === "judge") return verify ? <GraderView run={verify} /> : missingRun("verify");
  if (tab === "session")
    return solve ? (
      <TrajectoryTab
        key={`${trial.id}/${solve.id}`}
        run={solve}
        trialContext={{ ...trialContext, adopted: trial }}
      />
    ) : (
      missingRun("solve")
    );
  if (tab === "outputs")
    return <OutputsView solve={solve} verify={verify} missingRun={missingRun} />;
  return <Empty title="Unknown tab" />;
}

const evalClass = (e: string | undefined) =>
  e === "invalid" ? "bad" : e === "unknown" ? "warn" : "";

const STATE_LABEL: Record<Trial["state"], string> = {
  pending: "Pending",
  solving: "Solving",
  verifying: "Verifying",
  done: "Awaiting result",
};

/**
 * The one status of a trial: where it is until it has a result, then what the evaluation concluded.
 * A valid score that is not pass / fail needs no word next to the number.
 */
function TrialResult(props: { t: Trial; binary: boolean | null; evidence: boolean }) {
  const { t, binary } = props;
  const o = t.outcome;
  if (!o)
    return (
      <span className="chip">
        {t.state !== "done" && t.history.length
          ? t.history.at(-1)?.automaticRetry
            ? "Retrying verification"
            : props.evidence
              ? "Rechecking evidence"
              : "Rescoring"
          : STATE_LABEL[t.state]}
      </span>
    );
  if (o.evaluation !== "valid")
    return (
      <span className={`chip ${evalClass(o.evaluation)}`}>
        {o.evaluation === "invalid" ? "Evaluation invalid" : "Result unknown"}
      </span>
    );
  if (binary === null) return null;
  return <span className={`chip ${binary ? "good" : ""}`}>{binary ? "Passed" : "Unsolved"}</span>;
}

function TrialConfiguration({ job, trial }: { job: BenchJob; trial: Trial }) {
  const method = job.spec.methods.find((m) => m.name === trial.method);
  const saved = job.benchmarkSnapshot;
  const sample = job.spec.samplePlan?.items.find((s) => s.sampleId === trial.sampleRef);
  const policy = method?.policySnapshot;
  const revision = job.revisions[trial.method];
  const sections: [string, [string, unknown][]][] = [
    [
      "Task",
      [
        ["Benchmark", job.spec.benchmark],
        ["Task", trial.task],
        [trial.sampleRef ? "Sample" : "Seed", trial.sampleRef ?? trial.seed],
        ["Initial state", sample?.initialStateId],
        ["Sample conditions", sample],
        ...(trial.batch
          ? ([
              ["Shared solve batch", trial.batch.plan.id],
              ["Episode position", `${trial.batch.index + 1} / ${trial.batch.plan.members.length}`],
              [
                "Model random stream",
                {
                  service: "Continues in fixed batch order; retries require the same full prefix",
                  episode: "Restarts at the initial key for each episode",
                  stateless: "Stateless",
                }[trial.batch.plan.randomness],
              ],
              [
                "Shared resources and cancellation",
                "Solve duration and resource use cover the whole batch. Cancelling the solve stops all unfinished episodes; completed evidence is still verified.",
              ],
            ] satisfies [string, unknown][])
          : []),
        [
          "Earlier solve attempts",
          trial.priorAttempts?.map((attempt) => ({
            run: attempt.solveRunId,
            batch: attempt.batch?.plan.id,
            outcome: attempt.outcome,
          })),
        ],
      ],
    ],
    [
      "Agent",
      [
        ["Configuration", method?.name],
        ["Agent", method?.agent],
        ["Model", method?.model],
        ["Entrypoint", method?.entrypoint],
        ["Candidate execution", method?.candidate],
        ["Reasoning effort", method?.effort],
        ["Configuration settings", method?.config],
        [
          "Configuration revision",
          revision && `${revision.revision}${revision.approximate ? " (approximate)" : ""}`,
        ],
        [
          "Exact identity",
          revision?.identity &&
            (revision.identity.exact
              ? revision.identity.digest
              : `${revision.identity.digest} (not exact: ${revision.identity.inexact.join("; ")})`),
        ],
        ["Verification", trial.verification && verificationText(trial.verification)],
      ],
    ],
    [
      "Policy",
      [
        ["Policy", method?.policyRef],
        ["Policy type", policy?.kind],
        ["Policy connector", policy?.connector],
        ["Policy I/O adapter", policy?.ioAdapter],
        ["Execution horizon", policy?.replanSteps],
        ["Backbone digest", policy?.backboneDigest],
        ["Checkpoint digest", policy?.checkpointDigest],
        ["Normalization digest", policy?.normalizationDigest],
        ["Normalization key", policy?.normalizationKey],
      ],
    ],
    [
      "Environment",
      [
        ["Solve timeout (minutes)", job.spec.timeoutMin ?? job.resources?.[trial.task]?.timeoutMin],
        ["Solve resources", job.resources?.[trial.task]],
        ["Job options", job.spec.options],
        ["Source", job.source],
        ["Environment conditions", job.capabilities?.conditions],
        ["Adapter", saved?.adapter],
        ["Environment settings", saved?.config],
      ],
    ],
  ];
  return (
    <div className="page-pad trial-config">
      {!saved && (
        <p className="faint">
          This older job has no saved environment configuration. Current registration settings are
          not used to fill the gap.
        </p>
      )}
      {sections.map(([title, all]) => {
        const rows = all.filter(([, v]) => !isBlank(v));
        return rows.length === 0 ? null : (
          <section className="card" key={title}>
            <div className="card-h">{title}</div>
            <div className="card-b">
              <dl className="kv">
                {rows.map(([label, value]) => (
                  <Fragment key={label}>
                    <dt>{label}</dt>
                    <dd>
                      <Value value={value} />
                    </dd>
                  </Fragment>
                ))}
              </dl>
            </div>
          </section>
        );
      })}
    </div>
  );
}

/** Who verified the solve and whether in its own environment (design §7.2). */
function verificationText(v: NonNullable<Trial["verification"]>): string {
  if (v.by === "orbit")
    return v.environment === "separate"
      ? "Orbit verified in a separate verify Run"
      : "Orbit verified in the solve container after the Agent (after phase)";
  return v.environment === "separate"
    ? "The upstream runner verified inside the solve Run, in a separate environment"
    : "The upstream runner verified inside the solve Run, in the Agent's environment";
}

/** Earlier scorings of the same solve run, newest first; each links to its verify run. */
function ScoringHistory({ trial, query }: { trial: Trial; query: URLSearchParams }) {
  return (
    <div className="scorings">
      <span className="faint">Earlier scorings</span>
      {[...trial.history].reverse().map((h, i) => (
        <span key={h.verifyRunId ?? String(i)} className="row" style={{ gap: 6 }}>
          <span className={`chip ${evalClass(h.outcome.evaluation)}`}>{h.outcome.evaluation}</span>
          <span className="num">
            {fmtScore(h.outcome.score)}
            <span className="faint"> / {fmtScore(h.outcome.maxScore)}</span>
          </span>
          {h.verifyRunId ? (
            <Link className="chip link mono" href={reviewRunHref(h.verifyRunId, query, trial)}>
              verify
            </Link>
          ) : (
            <span className="faint">no verify run</span>
          )}
          {h.automaticRetry && <span className="faint">Retried automatically</span>}
          {h.endedAt && <span className="faint">{dateTime(h.endedAt)}</span>}
          {h.outcome.issues.length > 0 && (
            <span className="faint ellipsis" title={h.outcome.issues.join(" · ")}>
              {h.outcome.issues.join(" · ")}
            </span>
          )}
        </span>
      ))}
    </div>
  );
}

function PhaseCard(props: {
  label: "Solve" | "Verify";
  run: Run | undefined;
  trial: Trial;
  now: number;
}) {
  const { run, trial } = props;
  const { query } = useLocation();
  const id = props.label === "Solve" ? trial.solveRunId : trial.verifyRunId;
  if (!id)
    return (
      <div className="card phase">
        <b>{props.label}</b> <span className="faint">not started</span>
      </div>
    );
  if (!run)
    return (
      <div className="card phase">
        <b>{props.label}</b> <span className="faint mono">{id}</span>
      </div>
    );
  const u = run.usage;
  const stopping = isActive(run.state) && run.stopRequested === "cancel";
  return (
    <Link className="card phase" href={reviewRunHref(run.id, query, trial)} title={run.id}>
      <div className="row" style={{ gap: 8 }}>
        <b>{props.label}</b>
        <StateBadge state={run.state} />
        <span className="spacer" />
        <span className="num muted">{duration(runDuration(run, props.now))}</span>
      </div>
      <div className="faint" style={{ fontSize: 12 }}>
        <div className="mono">{shortId(run.id)}</div>
        Main request: {run.spec.resources.gpus ? `${run.spec.resources.gpus} GPU · ` : ""}
        {run.spec.resources.cpus} CPU · {run.spec.resources.memGB} GiB RAM
        <div title="Whole Run, including service containers">
          Run use: {formatResourceUsage(run)}
        </div>
        {u?.oomKilled ? "Out of memory" : ""}
        {stopping ? (
          <div>Cancel requested · Cleanup {run.cleanup}</div>
        ) : run.reason ? (
          ` · ${run.reason}`
        ) : (
          ""
        )}
      </div>
    </Link>
  );
}

/** Every output of both runs, through the run page's file browser. */
function OutputsView({
  solve,
  verify,
  missingRun,
}: {
  solve: Run | undefined;
  verify: Run | undefined;
  missingRun: (phase: "solve" | "verify") => React.ReactNode;
}) {
  const loc = useLocation();
  const phase = loc.query.get("phase") === "verify" ? "verify" : "solve";
  const run = phase === "verify" ? verify : solve;
  const a = useAsync(
    (signal) => (run ? api.artifacts(run.id, signal) : Promise.resolve(undefined)),
    [run?.id, run?.state],
    { resetKey: run?.id },
  );
  return (
    <div className="report">
      <div className="toolbar">
        <div className="seg">
          {(["solve", "verify"] as const).map((p) => (
            <button
              type="button"
              key={p}
              className={phase === p ? "on" : ""}
              onClick={() => setQuery({ phase: p === "solve" ? null : p }, { hash: "" })}
            >
              {p}
            </button>
          ))}
        </div>
      </div>
      {run ? (
        <ArtifactsTab
          run={run}
          artifacts={a.data}
          error={a.error}
          reload={a.reload}
          loading={a.loading}
        />
      ) : (
        missingRun(phase)
      )}
    </div>
  );
}

function failedVerdict(o: Pick<Outcome, "execution" | "score">, scoreKind?: string) {
  if (o.execution === "failed" || o.execution === "cancelled" || o.execution === "skipped")
    return true;
  return o.score === null || (scoreKind === "binary" && o.score <= 0);
}

/**
 * Whether a finished trial actually failed, as opposed to merely scoring below full marks: its
 * evaluation was invalid or unknown, its solve run did not complete, it has no score, or a binary
 * task scored zero. A partial score on a continuous metric is a weak result, not a failure.
 */
export const failedTrial = (t: Trial, scoreKind?: string) =>
  t.state === "done" && (t.outcome?.evaluation !== "valid" || failedVerdict(t.outcome, scoreKind));

/** The previous and next trial of the job (by task, method, seed) and the next failed one. */
export function neighbours(
  trials: Trial[],
  t: Trial,
  plan?: { items: { sampleId: string }[] },
  scoreKind?: string,
) {
  return inOrder(sortSamples([...trials], plan), t.id, (x) => failedTrial(x, scoreKind));
}

function inOrder<T extends { id: string }>(rows: T[], id: string, failed: (x: T) => boolean) {
  const i = rows.findIndex((t) => t.id === id);
  let nextFailure: T | undefined;
  for (let step = 1; i >= 0 && step < rows.length; step++) {
    const candidate = rows[(i + step) % rows.length] as T;
    if (failed(candidate)) {
      nextFailure = candidate;
      break;
    }
  }
  return {
    prev: i > 0 ? rows[i - 1] : undefined,
    next: i >= 0 ? rows[i + 1] : undefined,
    nextFailure,
    index: i,
  };
}

function trialPosition(job: BenchJob, all: ReviewRow[], trialId: string, query: URLSearchParams) {
  const rows = filterRows(all, job, query);
  // A retry can move the open Trial out of the filter. Retain its position for navigation only.
  const outside =
    rows !== all && !rows.some((r) => r.id === trialId) && all.some((r) => r.id === trialId);
  const visible = outside ? new Set(rows) : null;
  const ordered = visible ? all.filter((r) => r.id === trialId || visible.has(r)) : rows;
  const kind = job.capabilities?.scoreKind;
  const nav = inOrder(ordered, trialId, (row) => {
    if (!row.published && row.trial) return failedTrial(row.trial, kind);
    if (row.evaluation !== "valid") return row.evaluation !== "pending";
    return row.verdict ? failedVerdict(row.verdict, kind) : binaryResult(row, job) === false;
  });
  const tasks = query.get("view") === "matrix" ? [...new Set(rows.map((r) => r.task))] : null;
  const pageFor = (t: ReviewRow, index?: number) => {
    const i = tasks ? tasks.indexOf(t.task) : (index ?? rows.indexOf(t));
    return Math.floor(i / pageSize) + 1;
  };
  const row = ordered[nav.index];
  const page = row && !outside ? pageFor(row, nav.index) : undefined;
  const path = (t: ReviewRow) => reviewHref(job.id, query, t, pageFor(t));
  return { row, page, nav, count: rows.length, outside, path };
}

function TrialNavigation({ nav, count, outside, path }: ReturnType<typeof trialPosition>) {
  return (
    <span className="trial-nav" title="Within the selected version and filters">
      {outside ? (
        <small role="status">Outside filters · {count} matching</small>
      ) : (
        nav.index >= 0 && (
          <small>
            {nav.index + 1} / {count}
          </small>
        )
      )}
      <TrialLink path={path} t={nav.prev} label="‹ Prev" keyHint="[" />
      <TrialLink path={path} t={nav.next} label="Next ›" keyHint="]" />
      <TrialLink path={path} t={nav.nextFailure} label="Next failure" keyHint="}" />
    </span>
  );
}

function TrialLink({
  path,
  t,
  label,
  keyHint,
}: {
  path: (row: ReviewRow) => string;
  t?: ReviewRow;
  label: string;
  keyHint: string;
}) {
  const href = t ? path(t) : null;
  useHotkeys(href ? { [keyHint]: () => navigate(href) } : {});
  if (!t || !href)
    return (
      <button type="button" className="btn sm" disabled>
        {label}
      </button>
    );
  return (
    <Link
      className="btn sm"
      href={href}
      title={`${t.task} · ${t.method} #${sampleLabel(t)} (${keyHint})`}
    >
      {label}
    </Link>
  );
}

/** New evaluation prefilled from the job, with this revision as parent and this trial as cause. */
export const deriveHref = (job: string, revision: string, trial: string, method: string) =>
  `/bench/new?from=${encodeURIComponent(job)}&parent=${encodeURIComponent(revision)}&informedBy=${encodeURIComponent(trial)}&method=${encodeURIComponent(method)}`;
