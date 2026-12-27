import type { BenchJobDetail, BenchUsageRow } from "@zjunlp/orbit/contracts";
import { isAgentMethod } from "@zjunlp/orbit/naming";
import { useMemo, useRef, useState } from "react";
import { ReadStatus } from "../../components/ReadStatus.tsx";
import { CopyButton, Loading } from "../../components/ui.tsx";
import { api } from "../../lib/api.ts";
import { useAsync } from "../../lib/use.ts";
import "./resource-usage.css";

const value = (n: number | null | undefined, unit = "") => (n == null ? "Unknown" : `${n}${unit}`);
const labels: Record<string, string> = {
  cpus: "CPU cores",
  memGB: "RAM (GiB)",
  gpuMemGB: "Minimum card size (GiB)",
  gpuReservationGB: "Shared reservation (GiB/card)",
  timeoutMin: "Timeout (min)",
};

type UsageSource = Pick<BenchJobDetail, "job" | "trials">;

export function ResourceUsage(source: UsageSource) {
  const [open, setOpen] = useState(false);
  return (
    <details
      className="card resource-usage"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="card-h">
        Resource usage <span className="sub">Measured peaks and sizing advice</span>
      </summary>
      {open && <UsageDetails {...source} />}
    </details>
  );
}

function UsageDetails({ job, trials }: UsageSource) {
  const id = job.id;
  // Usage counts retained Agent solves, including retries, independently of verification.
  const solves = useMemo(() => {
    const agents = new Set(job.spec.methods.filter(isAgentMethod).map((m) => m.name));
    if (!agents.size) return "";
    const ids: string[] = [];
    for (const trial of trials) {
      if (!agents.has(trial.method)) continue;
      for (const prior of trial.priorAttempts ?? [])
        if (prior.solveRunId) ids.push(prior.solveRunId);
      if (
        trial.solveRunId &&
        (trial.state === "verifying" || trial.state === "done" || trial.history.length)
      )
        ids.push(trial.solveRunId);
    }
    return JSON.stringify(ids);
  }, [job.spec.methods, trials]);
  const data = useAsync(
    async (signal) => ({
      usage: await api.benchUsage([id], signal),
      receivedAt: new Date().toISOString(),
    }),
    [id, solves],
    { resetKey: id },
  );
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(0);
  const listStart = useRef<HTMLSpanElement>(null);
  const jump = (next: number) => {
    setPage(next);
    listStart.current?.focus({ preventScroll: true });
    listStart.current?.scrollIntoView();
  };
  const rows = (data.data?.usage.rows ?? []).filter((r) =>
    r.task.toLowerCase().includes(search.trim().toLowerCase()),
  );
  const last = Math.max(0, Math.ceil(rows.length / 5) - 1);
  const current = Math.min(page, last);
  if (data.data?.usage.rows.length === 0)
    return (
      <div className="card-b col">
        <p className="sub">
          No sizing data. Choose a job with a finished Agent solve. Empty and oracle controls are
          excluded.
        </p>
        <ReadStatus state={data} label="usage" />
      </div>
    );
  return (
    <div className="card-b col">
      <div className="resource-usage-toolbar">
        <p className="sub">
          Finished Agent solve attempts, including retries. Requests come from the latest finished
          solve per task and describe its main container. CPU, RAM and GPU peaks include service
          containers. Suggestions need review and do not change this evaluation or its resource
          file. Coverage counts attempts with a reading for each resource; missing readings are
          unknown.
        </p>
        <div className="row">
          <CopyButton
            text={`orbit bench usage '${id.replaceAll("'", "'\"'\"'")}' --suggest`}
            label="Copy sizing command"
          />
        </div>
      </div>
      <ReadStatus state={data} label="usage" />
      {data.loading && !data.data && <Loading />}
      {data.data && (
        <>
          <label className="resource-usage-search">
            Find a task
            <input
              className="input"
              type="search"
              value={search}
              onChange={(event) => {
                setSearch(event.target.value);
                setPage(0);
              }}
              placeholder="Task ID"
            />
          </label>
          <span className="sub" role="status" ref={listStart} tabIndex={-1}>
            {rows.length} of {data.data.usage.rows.length} tasks ·{" "}
            {data.loading ? "Refreshing…" : "Loaded measurements"}
          </span>
          {rows.length === 0 ? (
            <p className="sub">No tasks match this search.</p>
          ) : (
            rows
              .slice(current * 5, current * 5 + 5)
              .map((row) => <UsageTask key={row.task} row={row} />)
          )}
          {last > 0 && (
            <nav className="row" aria-label="Resource usage pages">
              <button
                type="button"
                className="btn sm"
                disabled={current === 0}
                onClick={() => jump(current - 1)}
              >
                Previous tasks
              </button>
              <span className="sub">
                Page {current + 1} of {last + 1}
              </span>
              <button
                type="button"
                className="btn sm"
                disabled={current === last}
                onClick={() => jump(current + 1)}
              >
                Next tasks
              </button>
            </nav>
          )}
        </>
      )}
    </div>
  );
}

const coverage = (count: number | undefined, total: number | undefined) =>
  count === undefined ? "Unknown" : `${count} of ${total ?? "unknown"} finished runs`;

function UsageTask({ row: r }: { row: BenchUsageRow }) {
  const q = r.requested;
  const gpu = Boolean(q.gpus || r.peakGpuMemGB != null);
  const suggestions = Object.entries(r.suggest);
  return (
    <article className="resource-usage-task">
      <div className="resource-usage-task-heading">
        <h3 className="mono">{r.task}</h3>
        <span className="chip">
          {r.totalRuns === undefined
            ? `${r.runs} usage records; total unknown`
            : `${r.runs} of ${r.totalRuns} finished runs sampled`}
        </span>
      </div>
      <dl className="resource-usage-values">
        <div>
          <dt>RAM total / main request</dt>
          <dd>
            {value(r.peakMemGB)} / {value(q.memGB)} GiB
          </dd>
        </div>
        <div>
          <dt>CPU total / main request</dt>
          <dd>
            {value(r.peakCpus)} / {value(q.cpus)}
          </dd>
        </div>
        <div>
          <dt>RAM evidence</dt>
          <dd>{coverage(r.memoryMeasuredRuns, r.totalRuns)}</dd>
        </div>
        <div>
          <dt>CPU evidence</dt>
          <dd>{coverage(r.cpuMeasuredRuns, r.totalRuns)}</dd>
        </div>
        <div>
          <dt>Longest / timeout</dt>
          <dd>
            {value(r.maxMinutes)} / {value(q.timeoutMin)} min
          </dd>
        </div>
        {gpu && (
          <>
            <div>
              <dt>GPU total peak</dt>
              <dd>{value(r.peakGpuMemGB, " GiB")}</dd>
            </div>
            <div>
              <dt>Busiest-card peak</dt>
              <dd>{value(r.peakGpuMemPerCardGB, " GiB")}</dd>
            </div>
            <div>
              <dt>Per-card evidence</dt>
              <dd>{coverage(r.gpuMeasuredRuns, r.totalRuns)}</dd>
            </div>
            <div>
              <dt>Shared reservation / card</dt>
              <dd>
                {!q.gpus
                  ? "No main-role GPU"
                  : q.gpuReservationGB === undefined
                    ? "Exclusive allocation"
                    : value(q.gpuReservationGB, " GiB")}
              </dd>
            </div>
            <div>
              <dt>Minimum physical card</dt>
              <dd>{q.gpuMemGB === undefined ? "Unspecified" : value(q.gpuMemGB, " GiB")}</dd>
            </div>
          </>
        )}
      </dl>
      {suggestions.length > 0 ? (
        <div className="resource-usage-advice">
          <strong>Suggested changes</strong>
          <ul>
            {suggestions.map(([key, proposed]) => (
              <li key={key}>
                {labels[key] ?? key}: {value(q[key as keyof typeof q])} → <b>{proposed}</b>
              </li>
            ))}
          </ul>
        </div>
      ) : (
        <p className="sub">No changes suggested from available measurements.</p>
      )}
      {!!r.notes.length && (
        <ul className="resource-usage-notes">
          {r.notes.map((note) => (
            <li key={note}>{note}</li>
          ))}
        </ul>
      )}
    </article>
  );
}
