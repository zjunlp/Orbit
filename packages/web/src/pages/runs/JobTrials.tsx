import { sampleLabel } from "@zjunlp/orbit/naming";
import { useEffect, useMemo, useRef, useState } from "react";
import { Pager, pageRange } from "../../components/Pager.tsx";
import { ReadStatus } from "../../components/ReadStatus.tsx";
import { Link, stateColor } from "../../components/ui.tsx";
import { api, type Run, type Trial } from "../../lib/api.ts";
import { ago, duration, fmtScore, runDuration, trialPath } from "../../lib/format.ts";
import { navigate, onLinkClick } from "../../lib/router.ts";
import { useRunsState } from "../../lib/runs-store.ts";
import { useAsync } from "../../lib/use.ts";

import type { Job } from "./filters.tsx";
/** One row per trial: task, method, solve → verify states, score, evaluation. */
export function JobTrials({
  job,
  refresh,
  now,
  matches,
}: {
  job: Job;
  refresh: string;
  now: number;
  matches: number | null;
}) {
  // Filters scope the group checkbox. A trial can still link to other phases and attempts.
  const { runs: byId } = useRunsState();
  const progress = useMemo(
    () => JSON.stringify([job.state, job.reportDue?.reason, job.summary, refresh]),
    [job, refresh],
  );
  const requested = useRef(progress);
  const d = useAsync(
    async (signal) => ({
      trials: (await api.benchJob(job.id, signal)).trials,
      receivedAt: new Date().toISOString(),
    }),
    [job.id],
    { resetKey: job.id },
  );
  // Coalesce progress changes behind a slow detail read instead of aborting it on every poll.
  useEffect(() => {
    if (d.loading || requested.current === progress) return;
    requested.current = progress;
    d.reload();
  }, [progress, d.loading, d.reload]);
  const [requestedPage, setPage] = useState(1);
  const range = pageRange(d.data?.trials.length ?? 0, requestedPage);
  return (
    <>
      {(!d.data || d.error || matches !== null) && (
        <tr>
          <td />
          <td colSpan={8} className="wrap faint">
            {d.error ? (
              <ReadStatus state={d} label="trials" compact />
            ) : !d.data ? (
              "Loading trials…"
            ) : (
              `${range.pages > 1 ? "Browsing" : "Showing"} all ${d.data.trials.length} trials · ${matches} matching run${matches === 1 ? "" : "s"}`
            )}
          </td>
        </tr>
      )}
      {range.pages > 1 && (
        <tr>
          <td colSpan={9}>
            <Pager range={range} label="Trial" jump={setPage} />
          </td>
        </tr>
      )}
      {d.data?.trials.slice(range.start, range.end).map((t) => (
        <TrialRow
          key={t.id}
          t={t}
          seeds={job.spec.seeds ?? 1}
          solve={byId.get(t.solveRunId ?? "")}
          verify={byId.get(t.verifyRunId ?? "")}
          now={now}
        />
      ))}
    </>
  );
}

function PhaseDot({
  run,
  label,
  trial,
}: {
  run: Run | undefined;
  label: "solve" | "verify";
  trial: Trial;
}) {
  const id = label === "solve" ? trial.solveRunId : trial.verifyRunId;
  const status =
    run?.state ??
    (id
      ? "run unavailable"
      : label === "verify" && trial.verification?.by === "runner"
        ? "inside runner"
        : label === "verify" && trial.verification?.environment === "shared"
          ? "inside solve"
          : trial.state === "done"
            ? "no separate run"
            : "not started");
  return (
    <span className="row" style={{ gap: 4 }} title={`${label}: ${status}`}>
      <span
        className="dot"
        style={
          { "--c": run ? stateColor(run.state) : "var(--border-strong)" } as React.CSSProperties
        }
      />
      <span className="faint" style={{ fontSize: 11 }}>
        {label}
      </span>
    </span>
  );
}

function TrialRow(props: { t: Trial; seeds: number; solve?: Run; verify?: Run; now: number }) {
  const { t, solve, verify } = props;
  const o = t.outcome;
  const href = trialPath(t.jobId, t.id);
  const ev = o?.evaluation;
  return (
    <tr className="click trial-row" onClick={() => navigate(href)}>
      <td />
      <td>
        <div className="row" style={{ gap: 8 }}>
          <PhaseDot run={solve} label="solve" trial={t} />
          <PhaseDot run={verify} label="verify" trial={t} />
        </div>
      </td>
      <td>
        <div className="row" style={{ gap: 8, paddingLeft: 18 }}>
          <Link
            href={href}
            className="mono"
            style={{ color: "var(--text)" }}
            onClick={(e) => {
              e.stopPropagation();
              onLinkClick(e);
            }}
          >
            {t.task}
          </Link>
          <span className="muted">{t.method}</span>
          {(t.sampleRef || props.seeds > 1) && <span className="faint">#{sampleLabel(t)}</span>}
          {t.batch && (
            <span
              className="faint"
              title="Solve Run, duration and resource measurements cover the entire batch"
            >
              batch {t.batch.index + 1}/{t.batch.plan.members.length}
            </span>
          )}
        </div>
      </td>
      <td colSpan={3}>
        {o && o.score !== null && (
          <span className="num">
            <b>{fmtScore(o.score)}</b>
            <span className="faint"> / {fmtScore(o.maxScore)}</span>
          </span>
        )}{" "}
        {ev && (
          <span className={`chip ${ev === "valid" ? "good" : ev === "invalid" ? "bad" : "warn"}`}>
            {ev}
          </span>
        )}{" "}
        {(o?.issues ?? t.issues).length > 0 && (
          <span
            className="faint ellipsis"
            style={{ fontSize: 12 }}
            title={(o?.issues ?? t.issues).join("\n")}
          >
            {(o?.issues ?? t.issues)[0]}
          </span>
        )}
      </td>
      <td />
      <td className="muted">{ago(t.createdAt, props.now)}</td>
      <td className="r num muted">{duration(solve ? runDuration(solve, props.now) : null)}</td>
    </tr>
  );
}
