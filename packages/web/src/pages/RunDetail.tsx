import { createRef, type RefObject, useContext, useEffect, useState } from "react";
import { reportCleanup } from "../components/CleanupNotice.tsx";
import { ExportMenu } from "../components/ExportMenu.tsx";
import {
  IconBot,
  IconBox,
  IconChip,
  IconClock,
  IconFolder,
  IconGit,
  IconLayers,
} from "../components/icons.tsx";
import { MoreMenu } from "../components/MoreMenu.tsx";
import { ReadStatus } from "../components/ReadStatus.tsx";
import { TopBar } from "../components/TopBar.tsx";
import {
  ConfirmDialog,
  CopyButton,
  Empty,
  Kbd,
  Link,
  Loading,
  Params,
  StateBadge,
  toast,
  useNow,
} from "../components/ui.tsx";
import { api, HttpError, type Run, type Trial } from "../lib/api.ts";
import {
  bytes,
  duration,
  harnessLabel,
  isActive,
  jobPath,
  runDuration,
  runTitle,
  trialPath,
} from "../lib/format.ts";
import { useHotkeys } from "../lib/hotkeys.ts";
import { navigate, setQuery, useLocation, useUnsavedChanges } from "../lib/router.ts";
import {
  loadRun,
  reloadRuns,
  removeRuns,
  upsertRun,
  useRun,
  useRunsState,
} from "../lib/runs-store.ts";
import { useAsync } from "../lib/use.ts";
import {
  invalidReportVersion,
  reportEvidence,
  reportSelection,
  reviewHref,
  reviewQuery,
  reviewRunQuery,
} from "./bench/inspection.ts";
import { ArtifactsTab } from "./run/Artifacts.tsx";
import { DiffTab } from "./run/Diff.tsx";
import { EventsTab, useRunEvents } from "./run/Events.tsx";
import { LaunchExport } from "./run/LaunchExport.tsx";
import { LogsTab } from "./run/Logs.tsx";
import { MetricsTab } from "./run/Metrics.tsx";
import { Overview, RunNoteGuard } from "./run/Overview.tsx";
import { RunReportQuery } from "./run/ReportLink.tsx";
import { TrajectoryTab } from "./run/Trajectory.tsx";
import "./run/detail.css";

const TABS = ["overview", "logs", "metrics", "artifacts", "code", "session", "events"] as const;
const resolveNote = "Save or cancel your note before deleting this run.";
type Tab = (typeof TABS)[number];
const TAB_LABEL: Record<Tab, string> = {
  overview: "Overview",
  logs: "Logs",
  metrics: "Metrics",
  artifacts: "Artifacts",
  code: "Code",
  session: "Trajectory",
  events: "Events",
};

function runTab(query: URLSearchParams): Tab {
  const requested = query.get("tab") as Tab;
  return TABS.includes(requested) ? requested : "overview";
}

function sameOverview(current: URL, next: URL) {
  if (current.pathname !== next.pathname || runTab(next.searchParams) !== "overview") return false;
  const a = current.searchParams;
  const b = next.searchParams;
  if (!a.has("report")) return !b.has("report");
  return (
    reportSelection(a).revision === reportSelection(b).revision &&
    ["job", "trial"].every((key) => a.get(key) === b.get(key))
  );
}

export function RunDetail({ id }: { id: string }) {
  const { query } = useLocation();
  const run = useRun(id);
  const [guard] = useState(() => ({
    editor: createRef<HTMLTextAreaElement>(),
    stays: sameOverview,
  }));
  if (!run) return <MissingRun id={id} editor={guard.editor} />;
  return (
    <RunNoteGuard.Provider value={guard}>
      {query.has("report") ? <ReportRun run={run} query={query} /> : <RunView run={run} />}
    </RunNoteGuard.Provider>
  );
}

function MissingRun({ id, editor }: { id: string; editor: RefObject<HTMLTextAreaElement | null> }) {
  // An external deletion unmounts the editor. Keep its unsaved text only on this page.
  const [draft, setDraft] = useState(() => editor.current?.value || null);
  useUnsavedChanges(
    draft ? "Leave this page and discard the unsaved Run note?" : null,
    (current, next) => current.pathname === next.pathname,
  );
  const lookup = useAsync(
    async (signal) => {
      try {
        await loadRun(id, signal);
      } catch (error) {
        if (!(error instanceof HttpError && error.status === 404)) throw error;
      }
    },
    [id],
    { enabled: !draft, resetKey: id },
  );

  return (
    <>
      <TopBar crumbs={[{ label: "Runs", href: "/runs" }, { label: id }]} />
      {draft ? (
        <Empty title="Run no longer available">
          <div className="col" style={{ gap: 12, alignItems: "center" }}>
            <span role="alert">
              Your unsaved note is only available here. Copy it before leaving.
            </span>
            <textarea
              ref={editor}
              className="input"
              rows={6}
              aria-label="Unsaved Run note"
              value={draft}
              readOnly
            />
            <div className="row">
              <CopyButton text={draft} label="Copy note" />
              <button type="button" className="btn sm" onClick={() => setDraft(null)}>
                Discard draft
              </button>
            </div>
          </div>
        </Empty>
      ) : lookup.loading ? (
        <Loading what="Loading run" />
      ) : (
        <Empty title={lookup.error ? "Could not load run" : "Run not found"}>
          <div className="col" style={{ gap: 12, alignItems: "center", overflowWrap: "anywhere" }}>
            <span role={lookup.error ? "alert" : undefined}>{lookup.error ?? id}</span>
            <button
              type="button"
              className="btn sm"
              disabled={lookup.loading}
              aria-busy={lookup.loading}
              onClick={lookup.reload}
            >
              {lookup.loading ? "Retrying…" : "Retry run"}
            </button>
          </div>
        </Empty>
      )}
    </>
  );
}

function ReportRun({ run, query }: { run: Run; query: URLSearchParams }) {
  const jobId = query.get("job"),
    trialId = query.get("trial"),
    requested = reportSelection(query).revision;
  const saved = useAsync(
    async (signal) => {
      if (!requested) throw new Error(invalidReportVersion);
      if (!jobId || !trialId) {
        throw new Error("This link is missing the evaluation or trial.");
      }
      const [{ job, trials }, reports] = await Promise.all([
        api.benchJob(jobId, signal),
        api.benchReports(jobId, signal, requested),
      ]);
      const report = reports.find((r) => r.jobId === jobId && String(r.revision) === requested);
      if (job.id !== jobId || !report) throw new Error(`Report r${requested} is unavailable.`);
      const { trial, unavailable } = reportEvidence(report, trials, trialId);
      if (!trial || (trial.solveRunId !== run.id && trial.verifyRunId !== run.id)) {
        throw new Error(unavailable ?? "The selected report does not link this Run to that trial.");
      }
      return { trial, revision: report.revision };
    },
    [run.id, jobId, trialId, requested],
    { resetKey: JSON.stringify([run.id, jobId, trialId, requested]) },
  );
  if (saved.data) return <RunView run={run} pinned={saved.data} />;
  return (
    <>
      <TopBar crumbs={[{ label: "Evaluations", href: "/bench" }, { label: run.id }]} />
      {saved.error ? (
        <Empty title="Report evidence unavailable">
          <div className="col">
            <span role="alert">{saved.error}</span>
            {requested && (
              <button
                className="btn sm"
                type="button"
                disabled={saved.loading}
                aria-busy={saved.loading}
                onClick={saved.reload}
              >
                {saved.loading ? "Retrying…" : "Retry"}
              </button>
            )}
            {jobId && <Link href={reviewHref(jobId, query)}>Back to the report</Link>}
          </div>
        </Empty>
      ) : (
        <Loading what="Checking report evidence" />
      )}
    </>
  );
}

function RunView({ run, pinned }: { run: Run; pinned?: { trial: Trial; revision: number } }) {
  const noteGuard = useContext(RunNoteGuard);
  const { connected, loaded, error, refreshing, receivedAt } = useRunsState();
  const loc = useLocation();
  const [deleting, setDeleting] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const tab = runTab(loc.query);
  const active = isActive(run.state);
  const recordsPending = run.recordSync === "pending";
  const collecting = active || run.cleanup === "pending" || recordsPending;
  const lostRemote = run.remote && run.state === "lost" && run.cleanup !== "done";
  const cancelRequested = run.stopRequested === "cancel";
  const now = useNow(1000, active);
  const events = useRunEvents(
    run,
    tab === "events" ? 3000 : tab === "overview" ? 4000 : undefined,
    connected,
  );
  // Keep the last counts without scanning metrics or contacting a worker for hidden tabs.
  const metrics = useAsync(
    async (signal) => ({
      metrics: await api.metrics(run.id, signal),
      receivedAt: new Date().toISOString(),
    }),
    [run.id, run.state, run.cleanup, run.recordSync, connected],
    {
      enabled: tab === "overview" || tab === "metrics",
      poll: collecting,
      pollMs: 3000,
    },
  );
  const artifactPath = loc.query.get("path") ?? "";
  const artifacts = useAsync(
    (signal) => api.artifacts(run.id, signal, artifactPath),
    [run.id, run.state, run.cleanup, run.recordSync, artifactPath],
    {
      enabled: tab === "artifacts",
      poll: collecting,
      pollMs: 5000,
      resetKey: `${run.id}:${artifactPath}`,
    },
  );
  const go = (t: Tab) =>
    setQuery({ tab: t === "overview" ? null : t, err: null }, { replace: false, hash: "" });

  useHotkeys(Object.fromEntries(TABS.map((t, i) => [String(i + 1), () => go(t)])));

  // biome-ignore lint/correctness/useExhaustiveDependencies: only the title inputs matter
  useEffect(() => {
    document.title = `${runTitle(run)} · ${run.state} · Orbit`;
    return () => {
      document.title = "Orbit";
    };
  }, [run.state, run.id]);

  const counts: Partial<Record<Tab, number | string>> = {
    metrics: metrics.data?.metrics.series.length || undefined,
    artifacts: artifacts.data?.files.length || undefined,
    code: run.code?.changedFiles.length || undefined,
  };
  const c = run.code;
  const agent = run.spec.agent;
  const t = run.spec.tags;
  const trial = loc.query.get("trial");
  const owner = pinned
    ? {
        job: pinned.trial.jobId,
        trial: pinned.trial.id,
        adopted: pinned.trial,
        report: pinned.revision,
      }
    : t.execution_batch && t.batch_size !== "1" && trial && t.job === loc.query.get("job")
      ? { job: t.job, trial }
      : undefined;
  const bench = owner
    ? {
        ...owner,
        phase: pinned?.trial.verifyRunId === run.id ? "verify" : "solve",
        title: pinned ? `${pinned.trial.task} · ${pinned.trial.method}` : owner.trial,
      }
    : t.job && t.trial && t.phase
      ? {
          job: t.job,
          trial: t.trial,
          phase: t.phase,
          title:
            [run.spec.params.task, run.spec.params.method].filter(Boolean).join(" · ") || t.trial,
        }
      : null;
  const trialContext =
    bench && bench.job === loc.query.get("job") && bench.trial === trial ? bench : undefined;
  const review = trialContext && reviewRunQuery(loc.query);
  const filters = review && reviewQuery(review);
  const back = filters?.size ? `?${filters}` : "";
  const trialHref = bench ? trialPath(bench.job, bench.trial) + back : null;
  const res = run.spec.resources;
  const gpuIds = run.lease?.gpuIds ?? [];

  return (
    <>
      <TopBar
        crumbs={
          bench
            ? [
                { label: "Evaluations", href: "/bench" },
                {
                  label: pinned ? `Report r${pinned.revision}` : bench.job,
                  href: jobPath(bench.job) + back,
                },
                { label: bench.title, href: trialHref ?? undefined },
                { label: bench.phase },
              ]
            : [
                { label: "Runs", href: "/runs" },
                ...(run.spec.group
                  ? [
                      {
                        label: run.spec.group,
                        href: `/runs?q=${encodeURIComponent(run.spec.group)}`,
                      },
                    ]
                  : []),
                { label: <span className="mono">{run.id}</span> },
              ]
        }
      >
        {trialHref && (
          <Link className="btn sm" href={trialHref}>
            ← Trial{pinned && ` · Report r${pinned.revision}`}
          </Link>
        )}
        {run.spec.group && (
          <Link
            className="btn sm"
            href={`/compare?group=${encodeURIComponent(run.spec.group)}&base=${encodeURIComponent(run.id)}`}
          >
            <IconLayers size={13} /> Compare group
          </Link>
        )}
      </TopBar>
      {deleting && (
        <ConfirmDialog
          title={`Delete run ${run.id}`}
          expected={run.id}
          action="Delete this run"
          onClose={() => setDeleting(false)}
          onConfirm={async () => {
            if (noteGuard?.editor.current) throw new Error(resolveNote);
            const r = await api.deleteRuns([run.id]);
            removeRuns(r.deleted);
            reportCleanup("Run deleted", r.leftovers, run.id);
            // The user can close the dialog and move on before a slow deletion finishes.
            if (location.pathname === loc.path && !noteGuard?.editor.current) navigate("/runs");
          }}
        >
          <p>
            This deletes <b>{runTitle(run)}</b>: its record, logs, metrics, outputs, code snapshot
            and Agent session.
          </p>
        </ConfirmDialog>
      )}
      <div className="run-head">
        {(error || (loaded && !connected)) && (
          <ReadStatus
            label="runs"
            state={{
              data: receivedAt ? { receivedAt } : undefined,
              error: error ?? "Live updates disconnected. Retry to check for changes.",
              loading: refreshing,
              reload: reloadRuns,
            }}
          />
        )}
        <div className="run-heading">
          <div className="row">
            <StateBadge state={run.state} large />
            <h1 className="ellipsis">{runTitle(run)}</h1>
            <CopyButton text={run.id} title="Copy run id" />
          </div>
          <div className="row run-controls">
            <span
              className="row muted num"
              style={{ gap: 6 }}
              title="Run time (queue time excluded)"
            >
              <IconClock size={14} />
              {duration(runDuration(run, now))}
            </span>
            <LaunchExport key={run.id} run={run} />
            {!pinned && (
              <ExportMenu
                key={`export-${run.id}`}
                source={{ kind: "run", id: run.id }}
                disabled={active || run.cleanup !== "done"}
                reason={
                  active || run.cleanup !== "done"
                    ? "Trajectory export requires a finished Run with confirmed cleanup."
                    : "Export this Run’s trajectory"
                }
              />
            )}
            {!pinned && (active || lostRemote) && (
              <button
                type="button"
                className="btn danger"
                disabled={cancelling || (cancelRequested && run.remote)}
                onClick={async () => {
                  const scope = run.spec.tags.batch_size
                    ? ` This stops all unfinished episodes in its ${run.spec.tags.batch_size}-episode batch. Completed evidence will still be verified.`
                    : "";
                  if (
                    !confirm(
                      `Cancel run ${run.id}?${scope}${lostRemote ? ` This asks ${run.node} to stop any remaining execution when it is connected.` : ""}`,
                    )
                  )
                    return;
                  setCancelling(true);
                  try {
                    const response = await api.cancel(run.id);
                    const current = upsertRun(response, run);
                    if (
                      current &&
                      (isActive(current.state) || current.state === "lost") &&
                      (current.stopRequested !== response.stopRequested ||
                        current.state !== response.state)
                    )
                      await loadRun(run.id).catch((e) =>
                        toast(
                          `Cancellation requested. Could not refresh the Run: ${(e as Error).message}`,
                        ),
                      );
                  } catch (e) {
                    toast(`Cancel failed: ${(e as Error).message}`);
                  } finally {
                    setCancelling(false);
                  }
                }}
              >
                {cancelling
                  ? "Requesting cancellation…"
                  : cancelRequested
                    ? run.remote
                      ? "Cancellation requested"
                      : "Retry cancellation"
                    : lostRemote
                      ? "Cancel on worker"
                      : "Cancel run"}
              </button>
            )}
            {!pinned &&
              !active &&
              !recordsPending &&
              run.cleanup === "done" &&
              !run.spec.tags.bench && (
                <MoreMenu>
                  <button
                    type="button"
                    className="btn sm danger"
                    onClick={() => {
                      const editor = noteGuard?.editor.current;
                      if (editor) {
                        editor.focus();
                        toast(resolveNote);
                        return;
                      }
                      setDeleting(true);
                    }}
                  >
                    Delete run
                  </button>
                </MoreMenu>
              )}
          </div>
        </div>
        <div className="meta">
          {run.exitCode !== null && (
            <span className={`chip mono ${run.exitCode === 0 ? "good" : "bad"}`}>
              exit {run.exitCode}
            </span>
          )}
          {run.cleanup !== "done" && !active && (
            <span
              className={`chip ${run.cleanup === "failed" ? "bad" : ""}`}
              title="Container removal and lease release"
            >
              {run.remote && run.cleanup === "failed"
                ? "cleanup unconfirmed"
                : `cleanup ${run.cleanup}`}
            </span>
          )}
          <span className="chip" title={gpuIds.join("\n")}>
            <IconChip size={12} />
            {res.gpus ? <b>{res.gpus}× GPU</b> : "no GPU"} · {res.cpus} CPU · {res.memGB} GB
          </span>
          {agent && (
            <button
              type="button"
              className="chip link"
              onClick={() => go("session")}
              title={agent.sessionId}
            >
              <IconBot size={12} />
              {harnessLabel(agent.harness)}
            </button>
          )}
          <details key={run.id} className="run-metadata">
            <summary>Run metadata</summary>
            <div className="meta">
              <span className="chip mono">
                {run.node} · {run.spec.backend === "process" ? "Native process" : "Docker"}
              </span>
              {agent?.sessionId && <span className="chip mono">Session {agent.sessionId}</span>}
              {(run.image || run.spec.image || run.spec.dockerfile) && (
                <span
                  className="chip mono"
                  title={[run.image ?? run.spec.image ?? run.spec.dockerfile, run.imageId]
                    .filter(Boolean)
                    .join("\n")}
                >
                  <IconBox size={12} />
                  {(run.image ?? run.spec.image ?? run.spec.dockerfile ?? "").replace(
                    /^orbit-local\//,
                    "",
                  )}
                </span>
              )}
              {run.spec.commandUser && (
                <span className="chip mono">User: {run.spec.commandUser}</span>
              )}
              {c && (
                <button
                  type="button"
                  className="chip link mono"
                  onClick={() => go("code")}
                  title={`${c.repo}\n${c.commit}`}
                >
                  <IconGit size={12} />
                  {c.branch ?? "detached"}@{c.commit?.slice(0, 7) ?? "none"}
                  {c.dirty && (
                    <b style={{ color: "var(--st-cancelled)" }}>
                      +{c.changedFiles.length} uncommitted
                    </b>
                  )}
                </button>
              )}
              {run.folder && (
                <Link
                  className="chip link mono"
                  href={`/runs?folder=${encodeURIComponent(run.folder)}`}
                >
                  <IconFolder size={12} />
                  {run.folder}
                </Link>
              )}
              {run.sizeBytes !== null && (
                <span
                  className="chip mono"
                  title={run.remote ? "Local mirror on the primary" : "Run directory on disk"}
                >
                  {bytes(run.sizeBytes)}
                  {run.remote && " local"}
                </span>
              )}
              <Params params={run.spec.params} />
              {Object.entries(run.spec.tags).map(([k, v]) => (
                <span key={k} className="chip mono">
                  {k}:{v}
                </span>
              ))}
            </div>
          </details>
        </div>
      </div>
      {run.remote && !active && run.recordSync !== "complete" && (
        <section className="callout remote-recovery record-sync" aria-label="Remote records">
          <div className="grow">
            <strong>
              {recordsPending ? "Records are still syncing" : "Record sync status is unknown"}
            </strong>
            <p>
              {recordsPending
                ? `Logs and metrics are still being collected from ${run.node}. This page updates automatically. Keep the original worker connected.`
                : "Available logs and metrics may be incomplete."}
              {run.cleanup === "done" &&
                " Container cleanup is complete; record transfer does not hold its resource reservation."}
            </p>
            <span className="muted">Log downloads contain only the bytes collected so far.</span>
          </div>
          <Link className="btn sm" href={`/resources?node=${encodeURIComponent(run.node)}`}>
            View worker resources
          </Link>
        </section>
      )}
      <nav className="tabs">
        {TABS.map((t, i) => (
          <a
            key={t}
            href={`?tab=${t}${review ? `&${review}` : ""}`}
            className={tab === t ? "on" : ""}
            aria-label={counts[t] !== undefined ? `${TAB_LABEL[t]} (${counts[t]})` : TAB_LABEL[t]}
            aria-current={tab === t ? "page" : undefined}
            onClick={(e) => {
              if (e.metaKey || e.ctrlKey) return;
              e.preventDefault();
              go(t);
            }}
          >
            {TAB_LABEL[t]}
            {counts[t] !== undefined && (
              <span className="count" aria-hidden="true">
                {counts[t]}
              </span>
            )}
            {t === "logs" && collecting && (
              <span
                className="dot pulse"
                aria-hidden="true"
                style={{ "--c": "var(--st-running)" } as React.CSSProperties}
              />
            )}
            <span className="kbd" aria-hidden="true">
              <Kbd>{i + 1}</Kbd>
            </span>
          </a>
        ))}
      </nav>
      <div className="page" style={{ display: "flex", flexDirection: "column" }}>
        {tab === "overview" && (
          <RunReportQuery.Provider value={review}>
            <Overview
              run={run}
              metrics={metrics}
              events={events}
              now={now}
              onTab={(t) => go(t as Tab)}
            />
          </RunReportQuery.Provider>
        )}
        {tab === "logs" && <LogsTab run={run} />}
        {tab === "metrics" && <MetricsTab read={metrics} active={collecting} />}
        {tab === "artifacts" && (
          <ArtifactsTab
            run={run}
            artifacts={artifacts.data}
            error={artifacts.error}
            reload={artifacts.reload}
            loading={artifacts.loading}
          />
        )}
        {tab === "code" && <DiffTab run={run} />}
        {tab === "session" && (
          <TrajectoryTab
            key={JSON.stringify([run.id, owner?.trial, pinned?.revision])}
            run={run}
            trialContext={trialContext}
          />
        )}
        {tab === "events" && <EventsTab run={run} read={events} />}
      </div>
    </>
  );
}

export function goRun(id: string, tab?: string) {
  navigate(`/runs/${encodeURIComponent(id)}${tab ? `?tab=${tab}` : ""}`);
}
