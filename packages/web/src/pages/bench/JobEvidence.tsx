import type {
  AdaptiveConcurrency,
  BenchJob,
  BenchReport,
  BenchTimeline,
  RunMeasurement,
  SchedulingDecision,
} from "@zjunlp/orbit/contracts";
import { resourceReadings } from "@zjunlp/orbit/metrics";
import { useRef, useState } from "react";
import { IconDownload } from "../../components/icons.tsx";
import { ReadStatus } from "../../components/ReadStatus.tsx";
import { Link, Loading, toast } from "../../components/ui.tsx";
import { api } from "../../lib/api.ts";
import {
  adaptiveDiagnostics,
  dateTime,
  duration,
  runPath,
  shellQuote,
  shortId,
} from "../../lib/format.ts";
import { setQuery, useLocation } from "../../lib/router.ts";
import { useAsync } from "../../lib/use.ts";
import { Conditions } from "./Conditions.tsx";
import type { EvaluationProgress } from "./evaluation-detail.ts";

function download(name: string, content: string) {
  const url = URL.createObjectURL(new Blob([content], { type: "text/plain;charset=utf-8" }));
  const link = document.createElement("a");
  link.download = name;
  link.href = url;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function JobSetup({ job, report }: { job: BenchJob; report?: BenchReport }) {
  const [busy, setBusy] = useState(false);
  const [exporting, setExporting] = useState(false);
  const configFile = `orbit-experiment-${job.id}.json`;
  async function downloadConfig() {
    setExporting(true);
    try {
      const config = await api.benchExperimentConfig([job.id]);
      download(configFile, `${JSON.stringify(config, null, 2)}\n`);
    } catch (error) {
      toast((error as Error).message);
    } finally {
      setExporting(false);
    }
  }
  const source = job.taskFile;
  const workload = job.spec.workload;
  async function downloadTasks() {
    setBusy(true);
    try {
      const file = await api.benchTaskFile(job.id);
      if (file.sha256 !== source?.sha256)
        throw Error("Saved task file digest does not match this job.");
      download(`${file.frozen?.partition ?? "tasks"}.txt`, file.content);
    } catch (error) {
      toast((error as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="inspection-setup">
      <section>
        <h2>Evaluation setup</h2>
        <p>
          {job.id} · Submitted {dateTime(job.createdAt)}
        </p>
        {report && (
          <p>
            Report r{report.revision} · {report.aggregator} · Plan <code>{report.planDigest}</code>.
            The following settings and task file belong to the whole job. The Trials view shows the
            selected report’s samples.
          </p>
        )}
        <Conditions jobs={[job]} />
        <p>
          The experiment config records the benchmark content, dataset versions, tasks, methods and
          Agent releases. To submit a new evaluation from the download directory, run{" "}
          <code>{shellQuote(["orbit", "bench", "rerun", configFile])}</code>. Add{" "}
          <code>--check</code> to preview without submitting.
        </p>
        <div className="inspection-actions">
          <button type="button" className="btn sm" disabled={exporting} onClick={downloadConfig}>
            <IconDownload size={14} />
            {exporting ? "Exporting…" : "Download experiment config"}
          </button>
        </div>
        {source && (
          <>
            <p>
              {source.frozen ? `Frozen ${source.frozen.partition} partition` : "Imported task file"}{" "}
              · SHA-256 <code>{source.sha256}</code>
            </p>
            <div className="inspection-actions">
              <button type="button" className="btn sm" disabled={busy} onClick={downloadTasks}>
                <IconDownload size={14} />
                {busy ? "Retrieving…" : "Download original tasks"}
              </button>
              {source.frozen && (
                <button
                  type="button"
                  className="btn sm"
                  onClick={() =>
                    download("split.json", JSON.stringify(source.frozen?.manifest, null, 2))
                  }
                >
                  Download split manifest
                </button>
              )}
            </div>
          </>
        )}
      </section>
      {workload && (
        <section>
          <h2>Scheduling hints</h2>
          <p>
            Chain {workload.chain} · Batch {workload.batch}
          </p>
          {workload.progress && (
            <p>
              Completed rounds {workload.progress.rounds} · Total improvement time{" "}
              {workload.progress.sumMs} ms · Shared release{" "}
              {new Date(workload.progress.releasedAtMs).toJSON() ?? "—"}
            </p>
          )}
          {workload.online && (
            <p>
              Online estimation · Stage {workload.online.stage} ·{" "}
              {workload.solveMs !== undefined || workload.verifyMs !== undefined || workload.next
                ? "Initial estimates supplied below"
                : "No initial estimates supplied"}
            </p>
          )}
          {workload.solveMs !== undefined && <p>Estimated lease per solve {workload.solveMs} ms</p>}
          {workload.verifyMs !== undefined && (
            <p>Estimated lease per verification {workload.verifyMs} ms</p>
          )}
          {workload.next && (
            <p>
              Next batch · Probability {workload.next.probability} · Delay {workload.next.gapMs} ms{" "}
              · Total work {workload.next.workMs} ms
            </p>
          )}
        </section>
      )}
      {job.spec.methods.map((method) => {
        const rev = job.revisions[method.name],
          basis = rev?.basis,
          identity = rev?.identity,
          origin = job.spec.lineage?.[method.name];
        // Setup history infers revisions for older Agent jobs, but skips calibrations.
        const hasHistory =
          !job.spec.calibration &&
          (rev ||
            (method.agent !== "empty" &&
              method.agent !== "oracle" &&
              method.policySnapshot?.kind !== "calibration"));
        const fields = [
          ["Agent", method.agent],
          ["Model", basis?.model ?? method.model],
          ["Reasoning effort", basis?.effort ?? method.effort],
          ["CLI", basis?.cliVersion],
          ["Pinned release", method.agentVersion],
          ["Credential type", basis?.authKind],
          ["Bundle digest", basis?.bundleDigest],
          ["Policy", method.policyRef],
          ["Policy digest", basis?.policyDigest],
          ["Candidate", basis?.candidateDigest ?? method.candidate?.digest],
          ["Entrypoint", method.entrypoint],
          [
            "Revision",
            rev ? rev.revision + (rev.approximate ? " (approximate)" : "") : "Not recorded",
          ],
          [
            "Exact identity",
            identity
              ? identity.digest +
                (identity.exact ? "" : ` (not exact: ${identity.inexact.join(", ")})`)
              : "Not recorded",
          ],
          ["Parent revision", origin?.parent],
          ["Change note", origin?.note],
          ["Reference trials", origin?.informedBy.join(", ")],
        ] as const;
        return (
          <section key={method.name}>
            <div className="inspection-head">
              <h2>{method.name}</h2>
              {hasHistory && (
                <Link
                  className="btn sm"
                  href={`/configurations?m=${encodeURIComponent(method.name)}`}
                >
                  View history
                </Link>
              )}
            </div>
            <dl className="bench-condition-list">
              {fields.map(([label, value]) =>
                value ? (
                  <div key={label}>
                    <dt>{label}</dt>
                    <dd>{value}</dd>
                  </div>
                ) : null,
              )}
            </dl>
            {identity && (
              <details>
                <summary>Identity coverage</summary>
                <dl className="bench-condition-list">
                  {Object.entries(identity.parts).map(([name, digest]) => (
                    <div key={name}>
                      <dt>{name}</dt>
                      <dd>{digest ?? "Not recorded"}</dd>
                    </div>
                  ))}
                </dl>
              </details>
            )}
          </section>
        );
      })}
    </div>
  );
}

function DispatchEstimates({
  forecast,
}: {
  forecast: NonNullable<SchedulingDecision["forecast"]>;
}) {
  const lease = (ms: number | undefined, count: number) =>
    ms === undefined ? "—" : `${ms} ms · ${count} local sample${count === 1 ? "" : "s"}`;
  const { next, continuations, opportunities, workSamples } = forecast;
  return (
    <details className="inspection-breakdown">
      <summary>Estimates at dispatch</summary>
      <div>Solve {lease(forecast.solveMs, forecast.solveSamples)}</div>
      <div>Verify {lease(forecast.verifyMs, forecast.verifySamples)}</div>
      {forecast.structure && (
        <div>
          Successor · {forecast.structure.kind}
          {forecast.structure.next && (
            <>
              {" "}
              · {forecast.structure.next.stage} · {forecast.structure.next.solves} solves ·{" "}
              {forecast.structure.next.separateVerifies} separate checks · projected work{" "}
              {forecast.structure.workMs === undefined
                ? "unknown"
                : `${forecast.structure.workMs} ms`}
            </>
          )}
        </div>
      )}
      {opportunities > 0 && (
        <div>
          Observed continuations {continuations}/{opportunities}
        </div>
      )}
      {!next && forecast.gapMs !== undefined && <div>Delay {forecast.gapMs} ms</div>}
      {next && (
        <>
          <div>Next batch · Probability {next.probability}</div>
          <div>
            Delay {next.gapMs} ms · Work {next.workMs} ms
          </div>
          <div>Measured batches {workSamples}</div>
        </>
      )}
    </details>
  );
}

function seconds(v: number | null | undefined) {
  return duration(v == null ? null : v * 1000);
}

function TimingDetails({ data }: { data: RunMeasurement }) {
  const m = data.seconds;
  const usage = data.usage;
  const coverage = resourceReadings(usage);
  return (
    <details className="inspection-breakdown">
      <summary>Stage details</summary>
      <div>
        Image {seconds(m.image)} · Mounts {seconds(m.mounts)}
      </div>
      <div>Network and services {seconds(m.network)}</div>
      <div>Agent preparation {seconds(m.agentPrepare)}</div>
      <div>Container launch {seconds(m.containerStart)}</div>
      {data.install && (
        <div>
          Agent install ({data.install}) {seconds(m.agentInstall)}
        </div>
      )}
      <div>
        Command {seconds(m.command)} · After command {seconds(m.postCommand)}
      </div>
      {data.after && <div>After step · {data.after.state}</div>}
      {data.phases.map((p) => (
        <div key={p.name}>
          {p.name} · {p.state} ·{" "}
          {duration(
            p.startedAt && p.endedAt ? Date.parse(p.endedAt) - Date.parse(p.startedAt) : null,
          )}
        </div>
      ))}
      <div>
        Lease {seconds(m.lease)} · Cleanup {data.cleanup}
      </div>
      <div>
        Peak CPU {coverage.cpu ? usage?.peakCpus : "—"} · RAM{" "}
        {coverage.memory ? `${usage?.peakMemGB} GiB` : "—"}
      </div>
      <div>
        GPU memory {coverage.gpu && usage?.peakGpuMemGB != null ? `${usage.peakGpuMemGB} GiB` : "—"}
      </div>
      {!!usage?.ioSamples && (
        <div>
          Read {usage.ioReadBytes} B · Wrote {usage.ioWriteBytes} B
        </div>
      )}
      {data.tokens && (
        <div>
          Model calls {data.tokens.calls ?? "—"} · Tokens in {data.tokens.input ?? "—"} / out{" "}
          {data.tokens.output ?? "—"}
        </div>
      )}
      {data.timedOut && <div>Command timed out</div>}
      {usage?.oomKilled && <div>Out of memory</div>}
    </details>
  );
}

function DispatchLimits({ state }: { state: AdaptiveConcurrency }) {
  const { limit, ceiling, inference, last } = state;
  const q = last?.inference;
  const diagnostics = last && adaptiveDiagnostics(last);
  return (
    <div className="muted">
      Docker limit at dispatch {limit} · Ceiling {ceiling}
      {inference && (
        <div>
          Inference limit at dispatch {inference.limit} · Ceiling {inference.ceiling}
        </div>
      )}
      {last && (q || last.ioState || diagnostics) && (
        <div title={last.at}>
          Last window · Docker {last.from} → {last.to} ({last.reason})
          {!!last.pressure?.length && ` · Host pressure ${last.pressure.join(", ")}`}
          {last.ioState && ` · I/O ${last.ioState}`}
          {q && ` · Inference ${q.from} → ${q.to} (${q.reason})`}
          {!!q?.pressure?.length && ` · Inference pressure ${q.pressure.join(", ")}`}
          {last.jointProbe && " · Joint probe"}
          {diagnostics && <div>{diagnostics}</div>}
        </div>
      )}
    </div>
  );
}

function TimingSummary({ timeline }: { timeline: BenchTimeline }) {
  const a = timeline.analysis;
  if (!a) return null;
  return (
    <div className="inspection-actions">
      <div>
        <div>
          {a.trialCount} trials · {a.validExecuted} valid executions · {a.measuredRuns}/
          {timeline.runs.length} local runs measured
        </div>
        {a.complete ? (
          <div>
            Execution {seconds(a.executionSeconds)} · Last trial alone {seconds(a.lastTrialSeconds)}{" "}
            · Report delay {seconds(a.publicationSeconds)} · {a.validPerHour?.toFixed(1) ?? "—"}{" "}
            valid/h
          </div>
        ) : (
          <div>
            Partial timing · {timeline.runs.filter((r) => r.state === "queued").length} queued ·{" "}
            {timeline.runs.filter((r) => r.at.leased && !r.at.released).length} leases open
          </div>
        )}
        {a.complete && (
          <div className="muted">
            Concurrent leases · mean {a.meanLeases?.toFixed(1) ?? "—"} · peak {a.peakLeases ?? "—"}
          </div>
        )}
      </div>
      <button
        type="button"
        className="btn sm"
        onClick={() => download(`${timeline.jobId}-timeline.json`, JSON.stringify(timeline))}
      >
        <IconDownload size={14} /> Timeline JSON
      </button>
    </div>
  );
}

export function JobTiming({
  id,
  active,
  generation,
  tableRef,
}: {
  id: string;
  active: boolean;
  generation: EvaluationProgress["generation"];
  tableRef?: React.Ref<HTMLTableElement>;
}) {
  const { query } = useLocation();
  const section = useRef<HTMLElement>(null);
  const db = useAsync(
    async (signal) => ({
      timeline: await api.benchTimeline(id, signal),
      receivedAt: new Date().toISOString(),
    }),
    [id, active, generation],
    { resetKey: id, poll: active, pollMs: 15000 },
  );
  const runs = db.data?.timeline.runs ?? [];
  const page = Math.max(
    1,
    Math.min(Math.floor(Number(query.get("runPage"))) || 1, Math.ceil(runs.length / 50)),
  );
  const start = (page - 1) * 50;
  const jump = (n: number) => {
    setQuery({ runPage: String(n) });
    requestAnimationFrame(() => {
      section.current?.focus({ preventScroll: true });
      section.current?.scrollIntoView();
    });
  };
  return (
    <section className="inspection-timing" ref={section} tabIndex={-1} aria-label="Run timing">
      <div className="inspection-caption">
        Run timing <span>Entire job · all attempts and revisions</span>
      </div>
      <ReadStatus state={db} label="timeline" />
      {!db.data ? (
        db.loading && <Loading />
      ) : runs.length === 0 ? (
        <p>No runs recorded.</p>
      ) : (
        <>
          <TimingSummary timeline={db.data.timeline} />
          <div className="inspection-grid">
            <table ref={tableRef} className="table">
              <thead>
                <tr>
                  <th>Run</th>
                  <th>State</th>
                  <th>Queue</th>
                  <th>Startup</th>
                  <th>Run time</th>
                  <th>Cleanup</th>
                  <th>Wait reasons</th>
                </tr>
              </thead>
              <tbody>
                {runs.slice(start, start + 50).map((r) => (
                  <tr key={r.runId}>
                    <td>
                      <Link href={runPath(r.runId)} title={r.runId}>
                        {r.phase ?? r.backend} · {shortId(r.runId)}
                      </Link>
                      <div className="muted">
                        {r.method} · {r.trials.length} trials
                      </div>
                      {r.scheduling?.adaptive && <DispatchLimits state={r.scheduling.adaptive} />}
                      {r.scheduling?.structure && (
                        <div className="muted">
                          {r.scheduling.policy} · {r.scheduling.structure.mode} ·{" "}
                          {r.scheduling.structure.comparableBatches} comparable batches
                          {r.scheduling.structure.delivery && (
                            <>
                              {" · "}measurement {r.scheduling.structure.delivery.measurement}
                              {" · "}
                              {r.scheduling.structure.delivery.solves} solves and{" "}
                              {r.scheduling.structure.delivery.separateVerifies} separate checks
                              left
                              {r.scheduling.structure.delivery.direct && " · direct successor"}
                              {r.scheduling.structure.delivery.remainingMs !== undefined && (
                                <>
                                  {" "}
                                  · estimated lease work{" "}
                                  {duration(r.scheduling.structure.delivery.remainingMs)}
                                </>
                              )}
                            </>
                          )}
                        </div>
                      )}
                      {r.scheduling?.forecast && (
                        <DispatchEstimates forecast={r.scheduling.forecast} />
                      )}
                    </td>
                    <td>
                      {r.state}
                      {r.measurement && <TimingDetails data={r.measurement} />}
                    </td>
                    {[r.seconds.queue, r.seconds.start, r.seconds.run, r.seconds.cleanup].map(
                      (v, i) => (
                        <td key={String(i)}>{seconds(v)}</td>
                      ),
                    )}
                    <td className="wrap">
                      {r.measurement && r.waitedFor.length > 0 ? (
                        <details className="inspection-breakdown">
                          <summary>
                            {r.measurement.waits
                              .map((w) => `${w.category} ${seconds(w.seconds)}`)
                              .join(" → ")}
                          </summary>
                          {r.waitedFor.join(" → ")}
                        </details>
                      ) : (
                        r.waitedFor.join(" → ") || "—"
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="inspection-actions">
            <span className="muted">
              {start + 1}–{Math.min(start + 50, runs.length)} of {runs.length} runs · Missing times
              are shown as —
            </span>
            {runs.length > 50 && (
              <>
                <button
                  type="button"
                  className="btn sm"
                  disabled={page <= 1}
                  onClick={() => jump(page - 1)}
                >
                  Previous runs
                </button>
                <button
                  type="button"
                  className="btn sm"
                  disabled={start + 50 >= runs.length}
                  onClick={() => jump(page + 1)}
                >
                  Next runs
                </button>
              </>
            )}
          </div>
          <Link href="/resources">Inspect resource availability →</Link>
        </>
      )}
    </section>
  );
}
