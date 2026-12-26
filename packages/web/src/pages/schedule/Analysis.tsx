import type { ScheduleTrace } from "@zjunlp/orbit/contracts";
import { useMemo } from "react";
import type { ScheduleIndex } from "../../lib/schedule-index.ts";
import {
  type Dimension,
  type Elapsed,
  endpointMetrics,
  type Filters,
  filterOptions,
  summarizeWindow,
} from "./analysis.ts";
import { elapsedText, stages } from "./format.ts";
import { LongFilter } from "./LongFilter.tsx";

const labels: Record<Dimension, string> = {
  benchmark: "Benchmark",
  method: "Method",
  policy: "Policy",
  round: "Round",
  chain: "Chain",
  batch: "Batch",
  endpoint: "Model endpoint",
  result: "Result",
};

export function FilterBar({
  trace,
  filters,
  change,
}: {
  trace: ScheduleTrace;
  filters: Filters;
  change: (v: Filters) => void;
}) {
  const options = useMemo(() => filterOptions(trace.runs), [trace.runs]);
  return (
    <div className="sc-filters">
      {options.map(({ key, options }) =>
        options.length > 200 ? (
          <LongFilter
            key={key}
            label={labels[key]}
            name={key}
            options={options}
            value={filters[key] ?? ""}
            choose={(value) => change({ ...filters, [key]: value })}
          />
        ) : (
          <label key={key}>
            {labels[key]}
            <select
              className="input"
              value={filters[key] ?? ""}
              aria-label={`Filter by ${key}`}
              onChange={(e) => change({ ...filters, [key]: e.target.value })}
            >
              <option value="">All</option>
              {options.map((v) => (
                <option key={v} value={v}>
                  {v}
                </option>
              ))}
            </select>
          </label>
        ),
      )}
      {!options.length ? (
        <span>No filter metadata in this trace.</span>
      ) : (
        <button type="button" className="btn sm" onClick={() => change({})}>
          Clear filters
        </button>
      )}
    </div>
  );
}

function stat(ms: number) {
  return <span title={`${ms} ms`}>{elapsedText(ms)}</span>;
}

type Row = { name: string; time: Elapsed; color?: string };
function Durations({ rows, held, title }: { rows: Row[]; held?: number; title: string }) {
  if (!rows.length) return null;
  return (
    <div className="sc-matrix">
      <table>
        <thead>
          <tr>
            <th scope="col">{title}</th>
            <th scope="col">{held === undefined ? "Count" : "Share"}</th>
            <th scope="col">Total</th>
            <th scope="col">Union</th>
            <th scope="col">Overlap</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(({ name, time, color }) => (
            <tr key={name}>
              <th scope="row">
                {color && <i style={{ background: color }} />}
                {name}
              </th>
              <td>
                {held === undefined ? time.count : `${((100 * time.total) / held).toFixed(1)}%`}
              </td>
              <td>{stat(time.total)}</td>
              <td>{stat(time.union)}</td>
              <td>{stat(time.overlap)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const metrics = {
  gatewayMs: "Forwarded",
  inputTokens: "Input tokens",
  outputTokens: "Output tokens",
  waiting: "Queued",
  running: "Running",
  gpuPct: "GPU",
  kvCachePct: "KV cache",
  ttftMs: "TTFT",
  tpotMs: "TPOT",
};

function Endpoints({ rows }: { rows: ReturnType<typeof summarizeWindow>["endpoints"] }) {
  if (!rows.size) return null;
  const values = [...rows];
  const keys = endpointMetrics.filter((k) => values.some(([, v]) => v.samples[k]));
  return (
    <>
      <div className="sc-matrix">
        <table>
          <thead>
            <tr>
              <th scope="col">Endpoint</th>
              <th scope="col">Requests</th>
              <th scope="col">Model wait</th>
              <th scope="col">Gateway</th>
              {keys.map((k) => (
                <th scope="col" key={k}>
                  {metrics[k]}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {values.map(([name, { count, modelMs, samples }]) => (
              <tr key={name}>
                <th scope="row" title={name}>
                  {name}
                </th>
                <td>{count}</td>
                <td>{stat(modelMs)}</td>
                <td>
                  {samples.gatewayMs?.count ?? 0}/{count}
                </td>
                {keys.map((k) => {
                  const v = samples[k];
                  if (!v) return <td key={k}>—</td>;
                  const average = v.total / v.count;
                  const value =
                    k === "gatewayMs"
                      ? stat(v.total)
                      : k === "inputTokens" || k === "outputTokens"
                        ? v.total.toLocaleString()
                        : k.endsWith("Ms")
                          ? stat(average)
                          : `${+average.toFixed(2)}${k.endsWith("Pct") ? "%" : ""}`;
                  return (
                    <td key={k} title={`${v.count}/${count} requests measured`}>
                      {value}
                      {v.count < count && (
                        <small>
                          {" "}
                          ({v.count}/{count})
                        </small>
                      )}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p>
        Forwarding is part of model wait. Wait, forwarding and token counts are summed. TTFT, TPOT
        and load samples are request averages where available.
      </p>
    </>
  );
}

const reasons: Record<string, string> = {
  starting: "Starting limit",
  concurrency: "Concurrency",
  cpu: "CPU",
  memory: "Memory",
  gpu: "GPU",
  quota: "Quota",
  other: "Other",
};

export function WindowAnalysis({
  trace,
  index,
  from,
  to,
}: {
  trace: ScheduleTrace;
  index: ScheduleIndex;
  from: number;
  to: number;
}) {
  const s = useMemo(() => summarizeWindow(trace, index, from, to), [trace, index, from, to]);
  const shares = [...s.stages].sort((a, b) => b[1].total - a[1].total);
  return (
    <section className="sc-analysis" aria-label="Visible window analysis">
      <div className="sc-info">
        <strong>Visible window · {stat(to - from)}</strong>
        <span>
          Runs <b>{s.runs}</b>
        </span>
        <span>
          Slot time <b>{stat(s.held)}</b>
        </span>
        {trace.capacity !== undefined && (
          <span>
            Slot utilization <b>{((100 * s.held) / ((to - from) * trace.capacity)).toFixed(1)}%</b>
          </span>
        )}
        <span>
          Avg. queued <b>{(s.queue.total / (to - from)).toFixed(2)}</b>
        </span>
        <span>
          Queue nonempty <b>{stat(s.queue.union)}</b>
        </span>
      </div>
      <p>
        Total adds durations across runs. Union counts each millisecond once. Overlap measures time
        with at least two simultaneous intervals in that row.
      </p>
      {s.held > 0 && (
        <>
          <div className="sc-shares">
            {shares.map(([kind, time]) => (
              <i
                key={kind}
                title={`${stages[kind].label} · ${elapsedText(time.total)}`}
                style={{ background: stages[kind].color, width: `${(100 * time.total) / s.held}%` }}
              />
            ))}
          </div>
          <Durations
            title="Slot time"
            held={s.held}
            rows={shares.map(([kind, time]) => ({
              name: stages[kind].label,
              color: stages[kind].color,
              time,
            }))}
          />
          <p>
            Shares follow the visible lanes. Earlier calls take precedence during overlaps. Agent
            time includes any unmeasured activity.
          </p>
        </>
      )}
      {s.queue.count > 0 && (
        <>
          <Durations
            title="Queue intervals"
            rows={[
              { name: "All waits", time: s.queue },
              ...[...s.waits].map(([reason, time]) => ({ name: reasons[reason] ?? reason, time })),
            ]}
          />
          {s.unreported > 0 && <p>Unattributed queue time · {stat(s.unreported)} across runs.</p>}
        </>
      )}
      <div className="sc-info">
        <strong>Call coverage</strong>
        <span>
          Complete{" "}
          <b>
            {s.complete}/{s.eligible} runs
          </b>
        </span>
        <span>
          Partial <b>{s.partial}</b>
        </span>
        <span>
          Unknown <b>{s.legacy}</b>
        </span>
        <span>
          Missing <b>{s.eligible - s.complete - s.partial - s.legacy}</b>
        </span>
      </div>
      {(s.pending > 0 || s.interrupted > 0) && (
        <p>
          Unfinished calls started in this window · {s.pending} open, {s.interrupted} interrupted.
          Durations excluded.
        </p>
      )}
      <Durations
        title="Calls"
        rows={[...s.calls].map(([kind, time]) => ({
          name: stages[kind].label,
          color: stages[kind].color,
          time,
        }))}
      />
      {!!s.calls.size && (
        <>
          <div className="sc-info">
            <span>
              Gateway coverage <b>{s.models ? `${s.gateway}/${s.models} requests` : "—"}</b>
            </span>
            <span>
              Recorded model retries <b>{s.models ? s.retries : "—"}</b>
            </span>
            <span>
              Unsuccessful <b>{s.outcomes ? `${s.errors}/${s.outcomes}` : "—"}</b>
            </span>
          </div>
          <p>
            Call totals include clipped intervals. Union and overlap use millisecond timestamps.
            Endpoint data, retries and outcomes cover only calls entirely inside the window.{" "}
            {s.clipped} calls cross a boundary.
          </p>
          <Endpoints rows={s.endpoints} />
        </>
      )}
    </section>
  );
}
