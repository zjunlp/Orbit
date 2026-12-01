import { useEffect, useState } from "react";
import {
  IconBot,
  IconBox,
  IconChip,
  IconClock,
  IconCopy,
  IconFolder,
  IconGit,
  IconLayers,
} from "../components/icons.tsx";
import { TopBar } from "../components/TopBar.tsx";
import {
  ConfirmDialog,
  CopyButton,
  copy,
  Empty,
  Kbd,
  Link,
  Loading,
  Params,
  StateBadge,
  toast,
  useNow,
} from "../components/ui.tsx";
import { api, HttpError, type Run } from "../lib/api.ts";
import {
  bytes,
  cliCommand,
  duration,
  harnessLabel,
  isActive,
  jobPath,
  runDuration,
  runTitle,
  trialPath,
} from "../lib/format.ts";
import { useHotkeys } from "../lib/hotkeys.ts";
import { navigate, setQuery, useLocation } from "../lib/router.ts";
import { loadRun, upsertRun, useRun, useRunsState } from "../lib/runs-store.ts";
import { useAsync } from "../lib/use.ts";
import { ArtifactsTab } from "./run/Artifacts.tsx";
import { DiffTab } from "./run/Diff.tsx";
import { EventsTab } from "./run/Events.tsx";
import { LogsTab } from "./run/Logs.tsx";
import { MetricsTab } from "./run/Metrics.tsx";
import { Overview } from "./run/Overview.tsx";
import { TrajectoryTab } from "./run/Trajectory.tsx";

const TABS = ["overview", "logs", "metrics", "artifacts", "code", "session", "events"] as const;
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

export function RunDetail({ id }: { id: string }) {
  const run = useRun(id);
  const lookup = useAsync(
    async (signal) => {
      if (run) return;
      try {
        await loadRun(id, signal);
      } catch (error) {
        if (!(error instanceof HttpError && error.status === 404)) throw error;
      }
    },
    [id, !!run],
    { resetKey: id },
  );

  if (!run)
    return (
      <>
        <TopBar crumbs={[{ label: "Runs", href: "/runs" }, { label: id }]} />
        {lookup.loading ? (
          <Loading what="Loading run" />
        ) : (
          <Empty title={lookup.error ? "Could not load run" : "Run not found"}>
            <div
              className="col"
              style={{ gap: 12, alignItems: "center", overflowWrap: "anywhere" }}
            >
              <span role={lookup.error ? "alert" : undefined}>{lookup.error ?? id}</span>
              <button type="button" className="btn sm" onClick={lookup.reload}>
                Retry run
              </button>
            </div>
          </Empty>
        )}
      </>
    );
  return <RunView run={run} />;
}

function RunView({ run }: { run: Run }) {
  const { connected } = useRunsState();
  const loc = useLocation();
  const [deleting, setDeleting] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const tab = (
    TABS.includes(loc.query.get("tab") as Tab) ? loc.query.get("tab") : "overview"
  ) as Tab;
  const active = isActive(run.state);
  const recordsPending = run.recordSync === "pending";
  const collecting = active || run.cleanup === "pending" || recordsPending;
  const lostRemote = run.remote && run.state === "lost" && run.cleanup !== "done";
  const cancelRequested = run.stopRequested === "cancel";
  const now = useNow(1000, active);
  // Fetched once per state change for the tab counts; polled only on the tabs that show them.
  const metrics = useAsync(
    async (signal) => ({
      metrics: await api.metrics(run.id, signal),
      receivedAt: new Date().toISOString(),
    }),
    [run.id, run.state, run.cleanup, run.recordSync, connected],
    {
      poll: collecting && (tab === "overview" || tab === "metrics"),
      pollMs: 3000,
    },
  );
  const artifactPath = loc.query.get("path") ?? "";
  const artifacts = useAsync(
    (signal) => api.artifacts(run.id, signal, artifactPath),
    [run.id, run.state, run.cleanup, artifactPath],
    {
      poll: collecting && tab === "artifacts",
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
  // Solve and verify runs of a bench trial carry its job, trial and phase as tags.
  const t = run.spec.tags;
  const bench =
    t.job && t.trial && t.phase
      ? {
          job: t.job,
          trial: t.trial,
          phase: t.phase,
          title:
            [run.spec.params.task, run.spec.params.method].filter(Boolean).join(" · ") || t.trial,
        }
      : null;
  const res = run.spec.resources;
  const gpuIds = run.lease?.gpuIds ?? [];

  return (
    <>
      <TopBar
        crumbs={
          bench
            ? [
                { label: "Evaluations", href: "/bench" },
                { label: bench.job, href: jobPath(bench.job) },
                { label: bench.title, href: trialPath(bench.job, bench.trial) },
                { label: bench.phase },
              ]
            : [
                { label: "Runs", href: "/runs" },
                ...(run.spec.group
                  ? [{ label: run.spec.group, href: `/?q=${encodeURIComponent(run.spec.group)}` }]
                  : []),
                { label: <span className="mono">{run.id}</span> },
              ]
        }
      >
        {run.spec.warm && (
          <Link
            className="btn sm"
            href={`/evolution?tab=environments&environment=${encodeURIComponent(run.id)}`}
          >
            Open environment
          </Link>
        )}
        {bench && (
          <Link className="btn sm" href={trialPath(bench.job, bench.trial)}>
            ← Trial
          </Link>
        )}
        <button
          type="button"
          className="btn sm"
          onClick={() => void copy(cliCommand(run), "Copied launch command")}
          title="Copy the launch command and supported CLI options"
        >
          <IconCopy size={13} /> Copy as CLI
        </button>
        {run.spec.group && (
          <Link
            className="btn sm"
            href={`/compare?group=${encodeURIComponent(run.spec.group)}&base=${encodeURIComponent(run.id)}`}
          >
            <IconLayers size={13} /> Compare group
          </Link>
        )}
        {(active || lostRemote) && (
          <button
            type="button"
            className="btn danger sm"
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
                upsertRun(await api.cancel(run.id), run);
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
        {!active && !recordsPending && run.cleanup === "done" && !run.spec.tags.bench && (
          <button type="button" className="btn danger sm" onClick={() => setDeleting(true)}>
            Delete run
          </button>
        )}
      </TopBar>
      {deleting && (
        <ConfirmDialog
          title={`Delete run ${run.id}`}
          expected={run.id}
          action="Delete this run"
          onClose={() => setDeleting(false)}
          onConfirm={async () => {
            const r = await api.deleteRuns([run.id]);
            toast(r.leftovers.length ? "Run deleted; some files were left on disk" : "Run deleted");
            navigate("/runs");
          }}
        >
          <p>
            This deletes <b>{runTitle(run)}</b>: its record, logs, metrics, outputs, code snapshot
            and Agent session.
          </p>
        </ConfirmDialog>
      )}
      <div className="run-head">
        <div className="row" style={{ gap: 12 }}>
          <StateBadge state={run.state} large />
          <h1 className="ellipsis">{runTitle(run)}</h1>
          <CopyButton text={run.id} title="Copy run id" />
          <div className="spacer" />
          <span className="row muted num" style={{ gap: 6 }} title="Run time (queue time excluded)">
            <IconClock size={14} />
            {duration(runDuration(run, now))}
          </span>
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
          {run.spec.commandUser && <span className="chip mono">User: {run.spec.commandUser}</span>}
          {c && (
            <span
              className="chip link mono"
              onClick={() => go("code")}
              title={`${c.repo}\n${c.commit}`}
            >
              <IconGit size={12} />
              {c.branch ?? "detached"}@{c.commit?.slice(0, 7) ?? "none"}
              {c.dirty && (
                <b style={{ color: "var(--st-cancelled)" }}>+{c.changedFiles.length} uncommitted</b>
              )}
            </span>
          )}
          {agent && (
            <span className="chip link" onClick={() => go("session")} title={agent.sessionId}>
              <IconBot size={12} />
              {harnessLabel(agent.harness)}
              {agent.sessionId && <span className="mono faint">{agent.sessionId.slice(0, 8)}</span>}
            </span>
          )}
          {run.folder && (
            <Link className="chip link mono" href={`/?folder=${encodeURIComponent(run.folder)}`}>
              <IconFolder size={12} />
              {run.folder}
            </Link>
          )}
          {run.sizeBytes !== null && (
            <span className="chip mono" title="Run directory on disk">
              {bytes(run.sizeBytes)}
            </span>
          )}
          <Params params={run.spec.params} />
          {Object.entries(run.spec.tags).map(([k, v]) => (
            <span key={k} className="chip mono">
              {k}:{v}
            </span>
          ))}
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
            href={`?tab=${t}`}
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
          <Overview run={run} metrics={metrics} now={now} onTab={(t) => go(t as Tab)} />
        )}
        {tab === "logs" && <LogsTab run={run} />}
        {tab === "metrics" && <MetricsTab read={metrics} active={collecting} />}
        {tab === "artifacts" && (
          <ArtifactsTab
            run={run}
            artifacts={artifacts.data}
            error={artifacts.error}
            reload={artifacts.reload}
          />
        )}
        {tab === "code" && <DiffTab run={run} />}
        {tab === "session" && <TrajectoryTab key={run.id} run={run} />}
        {tab === "events" && <EventsTab run={run} />}
      </div>
    </>
  );
}

export function goRun(id: string, tab?: string) {
  navigate(`/runs/${encodeURIComponent(id)}${tab ? `?tab=${tab}` : ""}`);
}
