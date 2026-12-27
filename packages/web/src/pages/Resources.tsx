import type { AdaptiveConcurrency } from "@zjunlp/orbit/contracts";
import { useEffect, useId, useRef, useState } from "react";
import { PALETTE } from "../components/Chart.tsx";
import { IconAlert, IconChip, IconRefresh, IconSearch } from "../components/icons.tsx";
import { PageHeader } from "../components/PageHeader.tsx";
import { TopBar } from "../components/TopBar.tsx";
import "./resources.css";
import { CopyButton, Empty, Link, Loading, StateIcon } from "../components/ui.tsx";
import {
  api,
  type Gpu,
  type GpuProcess,
  type Lease,
  type NodeResources,
  type NodeStatus,
  type Run,
} from "../lib/api.ts";
import {
  adaptiveDiagnostics,
  ago,
  dateTime,
  diskReading,
  duration,
  queuedFor,
  runPath,
  runTitle,
} from "../lib/format.ts";
import { setQuery, useLocation } from "../lib/router.ts";
import { reloadRuns, useRuns, useRunsState } from "../lib/runs-store.ts";
import { useAsync } from "../lib/use.ts";
import { AssignmentButton, PlacementBoard, QueueEntry } from "./Placement.tsx";
import { ServerAccess, type ServerChanges, ServerPool, serverMode } from "./ServerPool.tsx";

const pct = (a: number, b: number) => (b > 0 ? Math.max(0, Math.min(100, (a / b) * 100)) : 0);
const gib = (mib: number) => (mib / 1024).toFixed(mib >= 10240 ? 0 : 1);

export function Resources() {
  const [checkingServers, setCheckingServers] = useState(false);
  const ledger = useAsync(
    async (signal) => {
      const report = await api.ledger(signal);
      if (!signal.aborted) setCheckingServers(false);
      return report;
    },
    [],
    { poll: true, pollMs: 3000 },
  );
  const runs = useRuns();
  const runDetails = useRunsState();
  const disconnected = runDetails.loaded && !runDetails.connected;
  const loc = useLocation();
  const byId = runDetails.runs;
  const d = ledger.data;
  const requestedNode = loc.query.get("node") || null;
  const loaded = Boolean(d);
  useEffect(() => {
    if (loaded && requestedNode && loc.hash.startsWith("gpu-"))
      document.getElementById(loc.hash)?.scrollIntoView();
  }, [requestedNode, loc.hash, loaded]);
  if (!d)
    return ledger.error ? (
      <Empty title="Could not read resources">
        <span role="alert">{ledger.error}</span>
        <button
          type="button"
          className="btn sm"
          disabled={ledger.loading}
          aria-busy={ledger.loading}
          onClick={ledger.reload}
        >
          {ledger.loading ? "Retrying…" : "Retry resources"}
        </button>
      </Empty>
    ) : (
      <Loading />
    );

  const local = d.resources.node;
  // Registration can also change an existing server's execution mode. Wait for the
  // post-write snapshot before allowing another edit, without disabling every poll.
  const changes: ServerChanges = {
    blocked: ledger.error
      ? "Refresh resources before changing servers."
      : checkingServers
        ? "Refreshing server list…"
        : "",
    onChange: () => {
      setCheckingServers(true);
      ledger.reload();
    },
  };
  const worker = d.nodes.find((n) => n.name === requestedNode) ?? null;
  const missingNode = requestedNode && requestedNode !== local && !worker ? requestedNode : null;
  const pick = (name: string | null, gpu?: number) =>
    setQuery(
      { node: name, queue: null, queue_page: null },
      { hash: gpu === undefined ? "" : `gpu-${gpu}`, replace: false },
    );
  const probedAt = missingNode
    ? undefined
    : worker
      ? worker.info?.resources.probedAt
      : d.resources.probedAt;

  return (
    <>
      <TopBar
        className="resources-topbar"
        crumbs={[
          { label: "Resources", href: requestedNode ? "/resources" : undefined },
          { label: requestedNode ?? "All servers" },
        ]}
      >
        <span className={ledger.error ? "warn-text" : "faint"} style={{ fontSize: 12 }}>
          {missingNode
            ? ledger.loading
              ? "Refreshing resources · waiting for selected node"
              : ledger.error
                ? "Refresh failed · selected node has no report"
                : "Selected node absent · refreshes every 3 s"
            : ledger.loading
              ? `Refreshing resources · showing last report${probedAt ? ` (${ago(probedAt)})` : ""}`
              : ledger.error
                ? "Refresh failed · showing last report"
                : `${probedAt ? `probed ${ago(probedAt)}` : "no report yet"} · refreshes every 3 s`}
        </span>
        {(d.nodes.length > 0 || requestedNode) && (
          <div className="resource-node-picker">
            <label htmlFor="resource-node-select">Node</label>
            <select
              id="resource-node-select"
              className="input"
              value={requestedNode ?? ""}
              onChange={(event) => pick(event.currentTarget.value || null)}
            >
              <option value="">All servers</option>
              <option value={local}>{local} (local)</option>
              {missingNode && (
                <option value={missingNode} disabled>
                  {missingNode} (not in report)
                </option>
              )}
              {d.nodes.map((node) => (
                <option key={node.name} value={node.name}>
                  {node.name}
                  {node.online && node.mode !== "observe"
                    ? ""
                    : ` (${serverMode(node).toLowerCase()})`}
                </option>
              ))}
            </select>
          </div>
        )}
        <button
          type="button"
          className="btn sm"
          aria-label="Refresh resources"
          aria-busy={ledger.loading}
          disabled={ledger.loading}
          onClick={ledger.reload}
        >
          <IconRefresh size={14} className={ledger.loading ? "spin" : ""} /> Refresh
        </button>
      </TopBar>
      <div className="page" key={requestedNode}>
        <div className="page-pad col resources-workspace">
          <PageHeader title={requestedNode ? `Resources · ${requestedNode}` : "Resources"}>
            {!missingNode && (!worker || worker.info) && (
              <nav className="resource-jumps" aria-label="Resource sections">
                {!requestedNode && <a href="#servers">Servers</a>}
                {!requestedNode && d.queued.length > 0 && (
                  <a href="#requests">
                    Queue <span>{d.queued.length}</span>
                  </a>
                )}
                <a href="#capacity">Capacity</a>
                <a href="#gpus">GPUs</a>
                {worker?.mode !== "observe" && <a href="#leases">Active leases</a>}
              </nav>
            )}
          </PageHeader>
          {ledger.error && (
            <div className="callout resource-refresh-error" role="alert">
              <IconAlert size={16} />
              <div className="grow">
                <strong>Resource refresh failed.</strong> {ledger.error}
                <div className="muted">
                  {missingNode ? (
                    "The last received node list does not include the selected node."
                  ) : (
                    <>
                      Showing the last received report{probedAt ? ` (${dateTime(probedAt)})` : ""}.
                      Capacity may have changed.
                    </>
                  )}
                </div>
              </div>
              <button
                type="button"
                className="btn sm"
                disabled={ledger.loading}
                aria-busy={ledger.loading}
                onClick={ledger.reload}
              >
                {ledger.loading ? "Retrying…" : "Retry resources"}
              </button>
            </div>
          )}
          {(runDetails.error || disconnected) && (
            <div
              className="callout resource-queue-metadata-error"
              role={runDetails.error ? "alert" : "status"}
            >
              <span>
                {runDetails.error
                  ? `Run details could not be loaded. ${runDetails.error}`
                  : "Live Run updates disconnected."}{" "}
                Search results, assignments and Run counts may be out of date.
              </span>
              <button
                type="button"
                className="btn sm"
                disabled={runDetails.refreshing}
                aria-busy={runDetails.refreshing}
                onClick={() => void reloadRuns()}
              >
                {runDetails.refreshing
                  ? "Refreshing run details…"
                  : runDetails.error
                    ? "Retry run details"
                    : "Refresh run details"}
              </button>
            </div>
          )}
          {missingNode ? (
            <section className="card resource-node-missing">
              <Empty title={`No report for ${missingNode}`} icon={<IconChip size={24} />}>
                <p>This node is absent from the loaded report. Refresh or choose another node.</p>
                <button type="button" className="btn sm" onClick={() => pick(local)}>
                  Show local resources
                </button>
              </Empty>
            </section>
          ) : worker ? (
            <WorkerDetail n={worker} runs={runs} byId={byId} changes={changes} />
          ) : (
            <>
              {!requestedNode && (
                <PlacementBoard
                  ledger={d}
                  byId={byId}
                  reload={ledger.reload}
                  stale={!!(ledger.error || runDetails.error)}
                >
                  {d.queued.length > 0 && (
                    <section className="card" id="requests">
                      <div className="card-h">
                        Queue <span className="sub">{d.queued.length} waiting</span>
                      </div>
                      <ResourceQueue
                        rows={d.queued.map((q, index) => ({
                          id: q.runId,
                          reason: q.reason,
                          position: index + 1,
                        }))}
                      />
                    </section>
                  )}
                  <ServerPool ledger={d} runs={runs} onOpen={pick} changes={changes} />
                </PlacementBoard>
              )}
              {!requestedNode && <h3 className="section-title">Local details · {local}</h3>}
              <NodeDetail
                res={d.resources}
                leases={d.leases}
                queued={d.queued.length}
                byId={byId}
              />
            </>
          )}
        </div>
      </div>
    </>
  );
}

const NodeDot = ({ online }: { online: boolean }) => (
  <span
    className="node-dot"
    style={{ background: online ? "var(--st-succeeded)" : "var(--st-failed)" }}
  />
);

function AdaptiveLimit({
  state,
  activeInferenceRuns,
}: {
  state: AdaptiveConcurrency;
  activeInferenceRuns?: number;
}) {
  const { limit, ceiling, initial, step, windowSec, last, inference } = state;
  const q = last?.inference;
  const diagnostics = last && adaptiveDiagnostics(last);
  return (
    <div className="col" style={{ gap: 4 }}>
      <strong>
        Adaptive Docker limit {limit} · Ceiling {ceiling}
      </strong>
      <span className="muted">
        Initial {initial} · Step {step} · Window {windowSec} s
        {state.version && (
          <>
            {" "}
            · v{state.version} · Probe from {state.probeFrom ?? "—"} · Cooldown{" "}
            {state.cooldown ?? 0} windows
          </>
        )}
        {state.attributeQueue !== undefined &&
          ` · Queue attribution ${state.attributeQueue ? "on" : "off"}`}
        {state.recoverFloor !== undefined &&
          ` · Single-slot recovery ${state.recoverFloor ? "on" : "off"}`}
      </span>
      {inference && (
        <>
          <strong>
            Inference limit {inference.limit} · Ceiling {inference.ceiling} ·{" "}
            {activeInferenceRuns ?? "—"} / {inference.limit} active
          </strong>
          <span className="muted">
            Initial {inference.initial} · Probe from {inference.probeFrom ?? "—"} · Cooldown{" "}
            {inference.cooldown ?? 0} windows
          </span>
        </>
      )}
      {last ? (
        <>
          <span title={last.at}>
            {q && "Docker "}
            {last.from} → {last.to} · {last.reason} · {dateTime(last.at)}
            {(q || last.ioState) &&
              !!last.pressure?.length &&
              ` · Host pressure ${last.pressure.join(", ")}`}
          </span>
          {q && (
            <span>
              Inference {q.from} → {q.to} · {q.reason}
              {!!q.pressure?.length && ` · Inference pressure ${q.pressure.join(", ")}`}
              {last.jointProbe && " · Joint probe"}
            </span>
          )}
          <span className="muted">
            {(last.elapsedMs / 1000).toFixed(1)} s · {last.backlogged ? "Backlogged" : "No backlog"}{" "}
            · {last.ratePerMinute.toFixed(2)}{" "}
            {last.metric === "trials" ? "valid trials" : "successful runs"}/min
          </span>
          <span className="muted">
            Successful Runs {last.completedRuns} · Trials {last.validTrials} valid,{" "}
            {last.invalidTrials} invalid
          </span>
          <span className="muted">
            CPU {last.cpuPct.toFixed(1)}% · RAM available {last.memoryAvailablePct.toFixed(1)}% ·{" "}
            OOM events {last.ooms}
            {last.ioPct !== undefined && ` · I/O pressure ${last.ioPct.toFixed(1)}%`}
            {last.ioState && ` · I/O ${last.ioState}`}
            {last.ioAvg60Pct !== undefined && ` · I/O avg60 ${last.ioAvg60Pct.toFixed(1)}%`}
            {last.ioFullPct !== undefined && ` · I/O full avg10 ${last.ioFullPct.toFixed(1)}%`}
            {last.startupMs !== undefined && ` · Mean startup ${Math.round(last.startupMs)} ms`}
            {last.waiting !== undefined && ` · Inference waiting ${last.waiting}`}
            {last.latencyMs !== undefined && ` · Latency ${Math.round(last.latencyMs)} ms`}
          </span>
          {diagnostics && <span>{diagnostics}</span>}
          {last.blockedMs !== undefined && (
            <span>
              {q ? "Host" : "Concurrency"} blocked {(last.blockedMs / 1000).toFixed(1)} s · Draining{" "}
              {((last.drainingMs ?? 0) / 1000).toFixed(1)} s
            </span>
          )}
          {q && (
            <span>
              Inference runs {q.active} active, {q.completedRuns} completed · Blocked{" "}
              {(q.blockedMs / 1000).toFixed(1)} s · Draining {(q.drainingMs / 1000).toFixed(1)} s
              {last.jointBlockedMs !== undefined &&
                ` · Jointly blocked ${(last.jointBlockedMs / 1000).toFixed(1)} s`}
            </span>
          )}
          {last.evidence && <span className="muted">Activity evidence · {last.evidence}</span>}
          {last.latencyStale && <span className="muted">No recent latency observation</span>}
          {last.stale && <span className="warn-text">Inference data stale or unavailable</span>}
        </>
      ) : (
        <span className="muted">Awaiting first window</span>
      )}
    </div>
  );
}

/**
 * One node's resources: stat cards, GPU cards and active leases. Leases of runs this node does not
 * know (a worker's own runs, or runs from another primary) are listed without a link.
 */
function NodeDetail({
  res,
  leases,
  queued,
  byId,
}: {
  res: NodeResources;
  leases: Lease[];
  queued: number;
  byId: Map<string, Run>;
}) {
  const active = leases.filter((l) => l.state === "active");
  const owner = new Map<string, Lease[]>();
  for (const lease of active)
    for (const uuid of lease.gpuIds) owner.set(uuid, [...(owner.get(uuid) ?? []), lease]);
  const leaseColor = new Map(active.map((l, i) => [l.id, PALETTE[i % PALETTE.length] as string]));
  const leasedCpus = active.reduce((a, l) => a + l.cpus, 0);
  const leasedMem = active.reduce((a, l) => a + l.memGB, 0);
  const freeGpus = res.gpus.filter(
    (g) => g.available && g.memoryReliable !== false && !owner.has(g.uuid),
  ).length;
  const external = res.gpus.filter(
    (g) => !g.available && g.memoryReliable !== false && !owner.has(g.uuid),
  ).length;
  const unknown = res.gpus.filter((g) => g.memoryReliable === false).length;
  const measured = res.gpus.filter((gpu) => gpu.memoryReliable && gpu.scheduling);
  const sharing = measured.filter((gpu) => (gpu.scheduling?.freeMiB ?? 0) > 0).length;
  const partial = measured.length !== res.gpus.length;
  const memory = res.memory.scheduling;
  const cpu = res.cpu.scheduling;

  return (
    <>
      <div className="stats capacity-strip" id="capacity">
        <Stat
          eyebrow="GPU exclusive"
          v={res.gpuError ? "Unknown" : `${freeGpus} / ${res.gpus.length}`}
          l={`GPUs exclusive-free${external ? ` · ${external} externally occupied` : ""}${unknown ? ` · ${unknown} unknown` : ""}`}
          frac={
            res.gpus.length && !res.gpuError && !unknown ? freeGpus / res.gpus.length : undefined
          }
        />
        <Stat
          eyebrow="GPU shared"
          v={
            res.gpuError
              ? "Unknown"
              : res.gpuSharingVersion !== 1
                ? "Unavailable"
                : partial
                  ? measured.length
                    ? `${sharing} known`
                    : "Unknown"
                  : `${sharing} / ${res.gpus.length}`
          }
          l={
            res.gpuSharingVersion !== 1
              ? "Shared scheduling unavailable"
              : partial
                ? `Shared GPU memory · ${measured.length}/${res.gpus.length} measured`
                : "GPUs with shared memory capacity"
          }
        />
        <Stat
          eyebrow="CPU leases"
          v={`${leasedCpus} / ${res.cpu.count}`}
          l={`CPUs leased · ${res.cpu.busy.toFixed(0)} in use · load ${res.cpu.load1.toFixed(1)}`}
          frac={leasedCpus / res.cpu.count}
          used={res.cpu.busy / res.cpu.count}
        />
        <Stat
          eyebrow="System memory"
          v={`${(res.memory.totalGB - res.memory.availableGB).toFixed(0)} / ${res.memory.totalGB.toFixed(0)} GB`}
          l={`memory used · ${leasedMem} GB leased`}
          frac={1 - res.memory.availableGB / res.memory.totalGB}
        />
        <DiskStat disk={res.disk} />
        <Stat eyebrow="Scheduler queue" v={String(queued)} l="runs queued" />
      </div>

      <div className="resource-capacity-grid">
        <section className="card" aria-label="Startup capacity">
          <div className="card-h">Environment preparation</div>
          <div className="card-b col" style={{ gap: 10 }}>
            {res.admission ? (
              <>
                <div className="row" style={{ flexWrap: "wrap", gap: 10 }}>
                  <strong className="num" style={{ fontSize: 14 }}>
                    {res.admission.starting} / {res.admission.maxStarting} starting
                  </strong>
                  <span className={res.admission.reason ? "warn-text" : "muted"}>
                    {res.admission.reason ? "New starts are waiting" : "Startup slots available"}
                  </span>
                </div>
                {res.admission.reason && (
                  <p className="resource-report-status warn-text">{res.admission.reason}</p>
                )}
                {res.admission.maxConcurrentDockerRuns !== undefined && (
                  <p className="muted">
                    Docker Runs: {res.admission.activeDockerRuns ?? 0} /{" "}
                    {res.admission.maxConcurrentDockerRuns} active, including startup and cleanup.
                  </p>
                )}
                {res.admission.adaptive && (
                  <AdaptiveLimit
                    state={res.admission.adaptive}
                    activeInferenceRuns={res.admission.activeInferenceRuns}
                  />
                )}
                {res.admission.staticSplit && (
                  <div className="muted">
                    <p>
                      Static split · {res.admission.staticSplit.dockerPerChain ?? "unset"} Docker
                      slots, {res.admission.staticSplit.cpusPerChain.toFixed(2)} CPUs and{" "}
                      {res.admission.staticSplit.memGBPerChain.toFixed(2)} GB per chain
                    </p>
                    {res.admission.staticSplit.chains.map((u) => (
                      <p key={u.chain}>
                        {u.chain} · {u.docker} Docker, {u.cpus} CPUs, {u.memGB} GB reserved
                      </p>
                    ))}
                  </div>
                )}
                <span className="muted" style={{ fontSize: 12 }}>
                  Preparation includes image pulls, builds and service readiness. Each run also
                  needs enough CPU, RAM and GPU capacity.
                </span>
              </>
            ) : (
              <span className="muted">Startup capacity not reported by this node.</span>
            )}
          </div>
        </section>

        <section className="card" aria-label="CPU scheduling">
          <div className="card-h">CPU capacity</div>
          <div className="card-b col" style={{ gap: 10 }}>
            {cpu ? (
              <>
                <div className="resource-capacity-metrics">
                  {[
                    ["Schedulable CPUs", Math.floor(cpu.freeCpus * 100) / 100],
                    ["Reserved CPUs", cpu.reservedCpus],
                    ["Measured within budgets", cpu.creditedCpus],
                    ["Outside or unattributed", cpu.outsideCpus],
                  ].map(([label, value]) => (
                    <div key={label} className="col" style={{ gap: 2 }}>
                      <span className="muted">{label}</span>
                      <strong className="num">{Number(value).toFixed(2)}</strong>
                    </div>
                  ))}
                </div>
                <span className="muted" style={{ fontSize: 12 }}>
                  Recent CPU readings for {cpu.measuredRuns}/{cpu.totalRuns} active runs. Idle
                  environments keep their budgets; only measured use is attributed to Orbit.
                  {cpu.measuredRuns < cpu.totalRuns &&
                    " Missing readings stay unattributed and may make tasks wait until measurements recover."}
                </span>
              </>
            ) : (
              <span className="muted">CPU scheduling capacity not reported by this node.</span>
            )}
          </div>
        </section>

        {memory && (
          <section className="card" aria-label="RAM scheduling">
            <div className="card-h">Memory capacity</div>
            <div className="card-b col" style={{ gap: 10 }}>
              <div className="resource-capacity-metrics">
                <div className="col" style={{ gap: 2 }}>
                  <span className="muted">Schedulable RAM</span>
                  <strong className="num">
                    {(Math.floor(memory.freeGB * 100) / 100).toFixed(2)} GB
                  </strong>
                </div>
                <div className="col" style={{ gap: 2 }}>
                  <span className="muted">System available</span>
                  <span className="num">{res.memory.availableGB.toFixed(1)} GB</span>
                </div>
                <div className="col" style={{ gap: 2 }}>
                  <span className="muted">Reserved ahead</span>
                  <span className="num">{memory.pendingGB.toFixed(2)} GB</span>
                </div>
              </div>
              <span className="muted" style={{ fontSize: 12 }}>
                Reserved ahead is the portion of active memory budgets not yet observed in resident
                container usage.
                {memory.measuredRuns < memory.totalRuns &&
                  ` ${memory.totalRuns - memory.measuredRuns} active run(s) have no usable container reading; their full budgets remain reserved.`}
              </span>
            </div>
          </section>
        )}
      </div>

      <GpuList res={res} owner={owner} leaseColor={leaseColor} byId={byId} />

      <section className="card">
        <div className="card-h">Devices</div>
        {!res.devices?.length ? (
          <div className="card-b faint">No device capabilities reported.</div>
        ) : (
          <section
            className="resource-table-scroll"
            aria-label="Device availability"
            // biome-ignore lint/a11y/noNoninteractiveTabindex: Keyboard users scroll wide tables inside this region.
            tabIndex={0}
          >
            <table className="table resource-lease-table resource-device-table">
              <thead>
                <tr>
                  <th>Class</th>
                  <th>Available</th>
                  <th>Used by</th>
                  <th>Details</th>
                </tr>
              </thead>
              <tbody>
                {res.devices.map((device) => {
                  const held = active.flatMap((lease) =>
                    lease.roles.flatMap((role) =>
                      (role.devices ?? [])
                        .filter((d) => d.class === device.class)
                        .map((d) => ({ lease, role: role.role, count: d.count, paths: d.paths })),
                    ),
                  );
                  const used = held.reduce((n, d) => n + d.count, 0);
                  const free = device.exclusive && used ? 0 : Math.max(0, device.count - used);
                  return (
                    <tr key={device.class}>
                      <td className="mono" data-label="Class">
                        {device.class}
                        {device.shared ? (
                          <span className="faint"> · shared</span>
                        ) : device.exclusive ? (
                          <span className="faint"> · exclusive</span>
                        ) : null}
                      </td>
                      <td className={device.shared ? undefined : "num"} data-label="Available">
                        {device.shared ? (
                          <>
                            <span className={`chip ${device.count ? "good" : "warn"}`}>
                              {device.count ? "Shared access" : "Unavailable"}
                            </span>
                            <div className="faint">
                              {device.count} node{device.count === 1 ? "" : "s"} present
                            </div>
                          </>
                        ) : (
                          <>
                            {free} / {device.count}
                          </>
                        )}
                      </td>
                      <td className="resource-wide resource-device-users" data-label="Used by">
                        {held.length ? (
                          held.map((d) => (
                            <div key={`${d.lease.id}-${d.role}`} title={d.paths.join(", ")}>
                              <RunCell id={d.lease.runId} run={byId.get(d.lease.runId)} />
                              <span className="faint mono">
                                {d.role} · {d.count} {device.shared ? "requested" : "leased"}
                              </span>
                            </div>
                          ))
                        ) : (
                          <span className="faint">—</span>
                        )}
                      </td>
                      <td className="muted resource-wide" data-label="Details">
                        {device.detail ?? (device.paths.join(", ") || "—")}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </section>
        )}
        {res.devices?.some((device) => device.shared) && (
          <p className="card-b faint">
            Shared devices support concurrent runs when available. Each run still needs enough CPU,
            memory and GPU capacity.
          </p>
        )}
      </section>

      <section id="leases" className="card">
        <div className="card-h">
          Active leases <span className="sub">{active.length}</span>
        </div>
        {active.length === 0 ? (
          <div className="card-b faint">No active leases.</div>
        ) : (
          <section
            className="resource-table-scroll"
            aria-label="Active resource leases"
            // biome-ignore lint/a11y/noNoninteractiveTabindex: Keyboard users scroll wide tables inside this region.
            tabIndex={0}
          >
            <table className="table resource-lease-table">
              <thead>
                <tr>
                  <th>Run</th>
                  <th>GPUs</th>
                  <th>Devices</th>
                  <th className="r">CPUs</th>
                  <th className="r">Memory</th>
                  <th className="r">Held for</th>
                </tr>
              </thead>
              <tbody>
                {active.map((l) => (
                  <tr key={l.id}>
                    <td data-label="Run" className="resource-wide">
                      <RunCell id={l.runId} run={byId.get(l.runId)} color={leaseColor.get(l.id)} />
                    </td>
                    <td className="mono resource-wide" data-label="GPUs">
                      {l.gpuIds
                        .map((u) => `#${res.gpus.find((g) => g.uuid === u)?.index ?? "?"}`)
                        .join(" ") || "—"}
                    </td>
                    <td className="mono resource-wide" data-label="Devices">
                      {l.roles
                        .flatMap((r) =>
                          (r.devices ?? []).map((d) => `${r.role}: ${d.count} ${d.class}`),
                        )
                        .join(", ") || "—"}
                    </td>
                    <td className="r num" data-label="CPUs">
                      {l.cpus}
                    </td>
                    <td className="r num" data-label="Memory">
                      {l.memGB} GB
                    </td>
                    <td className="r num muted resource-wide" data-label="Held for">
                      {duration(Date.now() - Date.parse(l.createdAt))}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        )}
      </section>
    </>
  );
}

function ObservedDetail({ res, byId }: { res: NodeResources; byId: Map<string, Run> }) {
  return (
    <>
      <div className="stats capacity-strip observed-stats" id="capacity">
        <Stat
          eyebrow="GPUs"
          v={res.gpuError ? "Unknown" : String(res.gpus.length)}
          l="Detected over SSH"
        />
        <Stat
          eyebrow="CPUs in use"
          v={`${res.cpu.busy.toFixed(1)} / ${res.cpu.count}`}
          l={`Load ${res.cpu.load1.toFixed(1)}`}
          frac={res.cpu.busy / res.cpu.count}
        />
        <Stat
          eyebrow="RAM free"
          v={`${res.memory.availableGB.toFixed(1)} GB`}
          l={`${res.memory.totalGB.toFixed(1)} GB total`}
          frac={res.memory.availableGB / res.memory.totalGB}
        />
        <DiskStat disk={res.disk} observed />
      </div>
      <GpuList res={res} byId={byId} />
    </>
  );
}

function GpuList({
  res,
  owner,
  leaseColor,
  byId,
}: {
  res: NodeResources;
  owner?: Map<string, Lease[]>;
  leaseColor?: Map<string, string>;
  byId: Map<string, Run>;
}) {
  return (
    <section id="gpus" className="col" style={{ gap: 8 }}>
      <h3 className="section-title">GPUs</h3>
      {res.gpuError && (
        <div className="callout warn">
          <IconAlert size={15} /> {res.gpuError}
        </div>
      )}
      {owner && res.gpus.length > 0 && (
        <GpuSchedulingGuide supported={res.gpuSharingVersion === 1} />
      )}
      {res.gpus.length === 0 ? (
        <Empty title="No GPUs detected" icon={<IconChip size={28} />} />
      ) : (
        <div className="gpus">
          {res.gpus.map((g) => (
            <GpuTile
              key={g.uuid}
              g={g}
              leases={owner?.get(g.uuid) ?? []}
              observation={!owner}
              color={leaseColor?.get(owner?.get(g.uuid)?.[0]?.id ?? "")}
              byId={byId}
            />
          ))}
        </div>
      )}
    </section>
  );
}

/** A worker as its last heartbeat reported it, with the runs this node has waiting there. */
function WorkerDetail({
  n,
  runs,
  byId,
  changes,
}: {
  n: NodeStatus;
  runs: Run[];
  byId: Map<string, Run>;
  changes: ServerChanges;
}) {
  const i = n.info;
  const metadata = useRunsState();
  const ours = runs.filter((r) => r.remote && r.node === n.name);
  // Mirrored starting state includes both worker queueing and container preparation.
  const waiting = ours.filter((r) => r.state === "starting" && !r.startedAt);
  const running = ours.filter(
    (r) => r.state === "running" || (r.state === "starting" && r.startedAt),
  );
  return (
    <>
      {(!n.online || n.error) && (
        <div className={n.online ? "callout warn" : "callout danger"}>
          <IconAlert size={15} />
          {n.online ? "" : "Offline. "}
          {n.error ?? ""}
          {i &&
            !n.online &&
            ` Showing the last report (${n.lastSeen ? ago(n.lastSeen) : "never"}).`}
        </div>
      )}
      <section className="card resource-node">
        <div className="card-h">
          <NodeDot online={n.online} /> {n.name}
          {n.online && n.mode === "observe" && <span className="chip warn">{serverMode(n)}</span>}
          <span className="sub mono resource-node-url">{n.url}</span>
        </div>
        <div className="card-b">
          {n.mode === "observe" ? (
            <p className="muted">
              {n.observeOnly === false
                ? "Execution is configured. Orbit retries setup automatically. Only resource readings are available until it connects."
                : "Monitoring over SSH. Runs cannot be assigned to this server."}
            </p>
          ) : (
            <dl className="kv">
              <dt>Orbit</dt>
              <dd className="mono">{i ? `${i.version} · protocol ${i.protocol}` : "—"}</dd>
              <dt>Last report</dt>
              <dd>{n.lastSeen ? `${ago(n.lastSeen)} (${dateTime(n.lastSeen)})` : "never"}</dd>
              <dt>Our runs there</dt>
              <dd>
                {metadata.loaded && !metadata.error
                  ? `${running.length} running · ${waiting.length} starting or queued`
                  : "Run details unavailable"}
                {i ? ` · ${i.queued} queued there in total` : ""}
              </dd>
              <dt>Datasets</dt>
              <dd className="mono">{i?.datasets.join(", ") || "—"}</dd>
              <dt>Auth profiles</dt>
              <dd>
                {i?.profiles.length ? (
                  <span className="row" style={{ gap: 6, flexWrap: "wrap" }}>
                    {i.profiles.map((p) => (
                      <span
                        key={p.name}
                        className={`chip mono ${p.cli ? "" : "warn"}`}
                        title={
                          p.cli
                            ? `${p.harness} CLI installed`
                            : `${p.harness} CLI missing: runs with this profile are not placed here`
                        }
                      >
                        {p.name} · {p.harness}
                        {p.cli ? "" : " · no CLI"}
                      </span>
                    ))}
                  </span>
                ) : (
                  <span className="faint">none (runs with --auth are not placed here)</span>
                )}
              </dd>
            </dl>
          )}
          <ServerAccess key={String(n.observeOnly)} node={n} changes={changes} />
        </div>
      </section>
      {waiting.length > 0 && (
        <section className="card">
          <div className="card-h">
            Our runs starting or queued on {n.name} <span className="sub">{waiting.length}</span>
          </div>
          <ResourceQueue rows={waiting} ordered={false} />
        </section>
      )}
      {i ? (
        n.mode === "observe" ? (
          <ObservedDetail res={i.resources} byId={byId} />
        ) : (
          <NodeDetail res={i.resources} leases={i.leases} queued={i.queued} byId={byId} />
        )
      ) : (
        <Empty title={`No report from ${n.name} yet`} icon={<IconChip size={28} />}>
          The primary asks every node for its resources every few seconds.
        </Empty>
      )}
    </>
  );
}

function ResourceQueue({
  rows,
  ordered = true,
}: {
  rows: { id: string; reason: string | null; position?: number }[];
  ordered?: boolean;
}) {
  const region = useRef<HTMLElement>(null);
  const { query } = useLocation();
  const search = query.get("queue") ?? "";
  const term = search.trim().toLowerCase();
  const metadata = useRunsState();
  const byId = metadata.runs;
  // Worker rows come from the paginated Run history, even without search terms.
  const searchReady =
    (ordered && !term) ||
    (metadata.loaded &&
      !metadata.error &&
      (ordered
        ? (metadata.connected && !metadata.refreshing) || rows.every((row) => byId.has(row.id))
        : !metadata.refreshing));
  const includes = (text?: string | null) => text?.toLowerCase().includes(term);
  const matches = term
    ? rows.filter((row) => {
        if (includes(row.id) || includes(row.reason)) return true;
        const run = byId.get(row.id);
        return (
          includes(run?.spec.name) ||
          includes(run?.spec.group) ||
          run?.queue?.blockedBy.some(
            (owner) =>
              includes(owner.node) ||
              includes(owner.runId) ||
              includes(byId.get(owner.runId)?.spec.name),
          )
        );
      })
    : rows;
  const rawPage = query.get("queue_page") ?? "1";
  const requested =
    /^[1-9]\d*$/.test(rawPage) && Number.isSafeInteger(Number(rawPage)) ? Number(rawPage) : 1;
  const pages = Math.max(1, Math.ceil(matches.length / 10));
  const current = Math.min(requested, pages);
  const pendingPage = !searchReady && requested > pages;
  const visible = pendingPage ? [] : matches.slice((current - 1) * 10, current * 10);
  useEffect(() => {
    if (!searchReady || rawPage === String(current)) return;
    if (new URLSearchParams(location.search).get("queue_page") !== rawPage) return;
    setQuery({ queue_page: current === 1 ? null : String(current) });
  }, [rawPage, current, searchReady]);
  const changePage = (page: number) => {
    setQuery({ queue_page: page === 1 ? null : String(page) });
    region.current?.scrollIntoView({ block: "start" });
  };
  return (
    <section aria-label="Queued resource requests" ref={region}>
      <div className="resource-queue-tools">
        <label>
          <IconSearch size={14} />
          <input
            aria-label="Find a waiting run"
            className="input"
            type="search"
            placeholder="Search by name, ID, reason or blocking run"
            value={search}
            onChange={(event) =>
              setQuery({ queue: event.currentTarget.value || null, queue_page: null })
            }
          />
        </label>
        <span className="muted" role="status">
          {!searchReady
            ? metadata.loaded
              ? `${term ? "Search" : "Queue"} results may be incomplete`
              : `Loading run details for this ${term ? "search" : "queue"}`
            : `${matches.length} of ${rows.length} ${ordered ? "queued" : "starting or queued"} runs${matches.length ? ` · showing ${(current - 1) * 10 + 1}–${Math.min(current * 10, matches.length)}` : ""}`}
        </span>
        {search && (
          <button
            type="button"
            className="btn sm"
            onClick={() => setQuery({ queue: null, queue_page: null })}
          >
            Clear queue search
          </button>
        )}
      </div>
      {searchReady && !visible.length && (
        <p className="card-b muted">No waiting runs match this search.</p>
      )}
      {visible.length > 0 && (
        <div className="queue-columns" aria-hidden="true">
          <span>Run</span>
          <span>Requested resources</span>
          <span>Waiting because</span>
        </div>
      )}
      <ol className="resource-queue">
        {visible.map((q) => {
          const run = byId.get(q.id);
          return (
            <QueueEntry key={q.id} run={run} position={q.position}>
              <div className="queue-entry-header">
                {ordered && (
                  <span className="queue-position num" title={`Queue position ${q.position}`}>
                    {q.position}
                  </span>
                )}
                <RunCell id={q.id} run={run} />
                {ordered && run && <AssignmentButton run={run} />}
                <span className="queue-age muted num">
                  {ordered ? "Waiting" : "Since submission"} {run ? duration(queuedFor(run)) : "—"}
                </span>
              </div>
              <div className="queue-entry-content">
                <div>
                  <h4>Requested resources</h4>
                  {run ? (
                    <RequestedResources run={run} />
                  ) : (
                    <span className="faint">Run details unavailable</span>
                  )}
                </div>
                <div>
                  <h4>Waiting because</h4>
                  <div className="queue-explanation">
                    {run?.queue?.protectedOn && (
                      <span className="chip">Capacity protected · {run.queue.protectedOn}</span>
                    )}
                    <span>
                      {q.reason ??
                        (ordered
                          ? "Awaiting the next scheduling decision"
                          : "Awaiting worker status")}
                    </span>
                    {run?.queue?.blockedBy.map((owner) => (
                      <Link
                        key={`${owner.node}/${owner.runId}`}
                        className="link"
                        href={runPath(owner.runId)}
                      >
                        Waiting for {byId.get(owner.runId)?.spec.name ?? owner.runId} · {owner.node}
                      </Link>
                    ))}
                  </div>
                </div>
              </div>
            </QueueEntry>
          );
        })}
      </ol>
      {pages > 1 && !pendingPage && (
        <nav className="resource-queue-pages" aria-label="Resource queue pages">
          <button
            type="button"
            className="btn sm"
            disabled={current === 1}
            onClick={() => changePage(current - 1)}
          >
            Previous queued runs
          </button>
          <span className="muted">
            Page {current} of {pages}
          </span>
          <button
            type="button"
            className="btn sm"
            disabled={current === pages}
            onClick={() => changePage(current + 1)}
          >
            Next queued runs
          </button>
        </nav>
      )}
    </section>
  );
}

/** Show each container's declared demand; allocation and shared-owner totals remain daemon-owned. */
function RequestedResources({ run }: { run: Run }) {
  const spec = run.spec;
  const containers = [
    {
      name: "Main",
      ...spec.resources,
      devices: spec.devices.length ? spec.devices : spec.resources.devices,
    },
    ...spec.services.map((service) => ({
      name: `Service ${service.name}${service.role ? ` · ${service.role}` : ""}`,
      cpus: service.cpus ?? 1,
      memGB: service.memGB ?? 1,
      gpus: service.role ? (service.gpus ?? 0) : 0,
      gpusOf: service.gpusOf,
      gpuReservationGB: service.gpuReservationGB,
      gpuMemGB: service.gpuMemGB,
      gpuModels: service.gpuModels,
      gpuFeatures: service.gpuFeatures,
      devices: service.devices,
    })),
  ];
  return (
    <dl className="resource-requests">
      {containers.map((container) => {
        const shares = "gpusOf" in container ? container.gpusOf : undefined;
        const features = "gpuFeatures" in container ? container.gpuFeatures : undefined;
        const ids = "gpuIds" in container ? container.gpuIds : undefined;
        return (
          <div key={container.name}>
            <dt>{container.name}</dt>
            <dd>
              <span>
                {container.cpus} CPU · {container.memGB} GB RAM
              </span>
              {(container.gpus > 0 || shares) && (
                <span>
                  {shares
                    ? `Uses ${shares} GPUs`
                    : `${container.gpus} GPU${container.gpus === 1 ? "" : "s"}`}
                  {container.gpuReservationGB
                    ? shares
                      ? ` · +${container.gpuReservationGB} GiB/card budget`
                      : ` · ${container.gpuReservationGB} GiB shared/card`
                    : shares
                      ? ""
                      : " · exclusive"}
                  {container.gpuMemGB
                    ? shares
                      ? ` · +${container.gpuMemGB} GiB to card-size requirement`
                      : ` · minimum card ${container.gpuMemGB} GiB`
                    : ""}
                </span>
              )}
              {"node" in container && container.node && (
                <span>Required node · {container.node}</span>
              )}
              {ids?.length ? <span>Cards: {ids.join(", ")}</span> : null}
              {container.gpuModels?.length ? (
                <span>Models: {container.gpuModels.join(" / ")}</span>
              ) : null}
              {features?.length ? <span>Features: {features.join(", ")}</span> : null}
              {container.devices?.length ? (
                <span>{container.devices.map((d) => `${d.count} ${d.class}`).join(", ")}</span>
              ) : null}
            </dd>
          </div>
        );
      })}
    </dl>
  );
}

function DiskStat({ disk, observed }: { disk: NodeResources["disk"]; observed?: boolean }) {
  const { capacity, warning } = diskReading(disk);
  const label = observed ? `${disk.totalGB} GB total` : "disk free";
  return (
    <Stat
      eyebrow={observed ? "Disk free" : "Data disk"}
      v={capacity ? `${disk.freeGB} GB` : "Unavailable"}
      l={capacity ? `${label} · ${disk.path}` : disk.path}
      frac={capacity && !warning ? disk.freeGB / disk.totalGB : undefined}
      warning={warning}
    />
  );
}

/** `frac` fills the main bar; `used` (measured use, e.g. CPUs) is drawn as a thin bar under it. */
function Stat({
  eyebrow,
  v,
  l,
  frac,
  used,
  warning,
}: {
  eyebrow?: string;
  v: string;
  l: string;
  frac?: number;
  used?: number;
  warning?: string;
}) {
  const f =
    frac === undefined || !Number.isFinite(frac) ? undefined : Math.max(0, Math.min(1, frac));
  return (
    <div className="stat">
      {eyebrow && <span className="k">{eyebrow}</span>}
      <span className="v num">{v}</span>
      {warning && <span className="resource-report-status warn-text">{warning}</span>}
      <span className="l" title={l}>
        {l}
      </span>
      {f !== undefined && (
        <div className="bar" style={{ marginTop: 6 }}>
          <span
            style={{ width: `${f * 100}%`, "--c": "var(--leaf-fill)" } as React.CSSProperties}
          />
        </div>
      )}
      {used !== undefined && Number.isFinite(used) && (
        <div className="bar" style={{ marginTop: 3, height: 3 }} title="in use (all processes)">
          <span
            style={
              {
                width: `${Math.max(0, Math.min(1, used)) * 100}%`,
                "--c": "var(--text-3)",
              } as React.CSSProperties
            }
          />
        </div>
      )}
    </div>
  );
}

function RunCell({ id, run, color }: { id: string; run?: Run; color?: string }) {
  return (
    <div className="resource-run">
      {color && (
        <span style={{ width: 8, height: 8, borderRadius: 2, background: color, flex: "none" }} />
      )}
      {run && <StateIcon state={run.state} size={12} />}
      <div className="resource-run-identity">
        {run ? (
          <Link href={runPath(id)} style={{ color: "var(--text)" }}>
            {runTitle(run)}
          </Link>
        ) : (
          <span className="muted" title="This Run is not in this daemon's loaded records">
            Run details unavailable
          </span>
        )}
        <span className="faint mono">{id}</span>
      </div>
    </div>
  );
}

/** Display the account name, a numeric uid for unmapped users, or `unknown`. */
const who = (p: GpuProcess) => p.user ?? "unknown";

/** What the process is, or why we cannot say. */
const what = (p: GpuProcess) => p.command ?? "unknown";

/** PID, container and how long the process has been running; unreadable parts stay hidden. */
function ProcessMeta({ p, now }: { p: GpuProcess; now: number }) {
  const started = p.startedAt ? Date.parse(p.startedAt) : null;
  const age =
    started !== null && Number.isFinite(started) ? duration(Math.max(0, now - started)) : null;
  return (
    <span className="faint mono" style={{ fontSize: 11 }}>
      pid {p.pid}
      {p.container ? ` · ${p.container}` : ""}
      {age ? ` · ${age}` : ""}
    </span>
  );
}

/** One process holding memory on a GPU: who, what, where and its size. */
function GpuProcessRow({ p, run, now }: { p: GpuProcess; run?: Run; now: number }) {
  return (
    <div className="gpuproc">
      <div className="col" style={{ minWidth: 0, flex: 1 }}>
        <div className="row" style={{ gap: 6, minWidth: 0 }}>
          <span className="ellipsis mono" style={{ fontSize: 12 }} title={p.command ?? undefined}>
            {what(p)}
          </span>
          {p.memMiB > 0 && (
            <span className="faint num" style={{ fontSize: 11 }}>
              {gib(p.memMiB)} GiB
            </span>
          )}
        </div>
        <div className="row" style={{ gap: 6, justifyContent: "space-between" }}>
          <span className="muted" style={{ fontSize: 12 }}>
            {who(p)}
          </span>
          <ProcessMeta p={p} now={now} />
        </div>
      </div>
      {p.runId && <RunCell id={p.runId} run={run} />}
    </div>
  );
}

const gpuExamples = {
  cli: {
    label: "CLI preflight command",
    text: "orbit run --check --image YOUR_LOCAL_IMAGE --gpus 1 --gpu-reserve 8 --cpus 2 --mem 8 -- python evaluate.py",
    note: "Replace the image, command and budgets for your experiment. --check reviews requirements without creating a Run.",
  },
  benchmark: {
    label: "Benchmark resources.json",
    text: JSON.stringify(
      { version: 1, default: { gpus: 1, gpuReservationGB: 8 }, tasks: {} },
      null,
      2,
    ),
    note: "Merge these fields into the benchmark's resource file. Task overrides take precedence; existing Jobs keep their saved requests.",
  },
  run: {
    label: "RunSpec resources fragment",
    text: JSON.stringify(
      { resources: { gpus: 1, gpuReservationGB: 8, cpus: 2, memGB: 8 } },
      null,
      2,
    ),
    note: "Merge this fragment into your RunSpec. Independent GPU services declare their own resource budgets.",
  },
};

function GpuSchedulingGuide({ supported }: { supported: boolean }) {
  const formatId = useId();
  const [format, setFormat] = useState<keyof typeof gpuExamples>("cli");
  const example = gpuExamples[format];
  return (
    <details className="card gpu-request-guide">
      <summary>Use remaining GPU memory</summary>
      <div className="gpu-request-guide-body">
        <p>
          A GPU with existing memory use can still accept a shared request when its remaining
          capacity is enough. Choose an expected peak per card, including room for spikes.
        </p>
        {!supported && (
          <p className="callout" role="status">
            This node's report does not support shared scheduling. Update the worker before
            requesting a shared reservation there.
          </p>
        )}
        <dl className="gpu-request-modes">
          <div>
            <dt>Exclusive GPU</dt>
            <dd>
              Request GPUs without a reservation. Existing shared or exclusive leases block
              placement.
            </dd>
          </div>
          <div>
            <dt>Shared GPU memory</dt>
            <dd>
              Set --gpu-reserve or gpuReservationGB in GiB per card. Two GPUs reserve this amount on
              each card.
            </dd>
          </div>
        </dl>
        <p className="muted">
          --gpu-mem / gpuMemGB only filters physical card size. It does not enable sharing.
          Reservations guide scheduling; they do not enforce a CUDA memory limit or guarantee
          compute performance.
        </p>
        <div className="gpu-request-example-heading">
          <div className="gpu-request-example-field">
            <label htmlFor={formatId}>Example format</label>
            <select
              id={formatId}
              className="input"
              value={format}
              onChange={(event) => setFormat(event.target.value as keyof typeof gpuExamples)}
            >
              {Object.entries(gpuExamples).map(([key, value]) => (
                <option key={key} value={key}>
                  {value.label}
                </option>
              ))}
            </select>
          </div>
          <CopyButton text={example.text} label="GPU sharing example" />
        </div>
        <p className="muted">Example only: 1 GPU with an 8 GiB reservation per card.</p>
        {/* biome-ignore lint/a11y/noNoninteractiveTabindex: Keyboard users scroll long commands in this region. */}
        <pre tabIndex={0}>
          <code>{example.text}</code>
        </pre>
        <p className="muted">{example.note}</p>
      </div>
    </details>
  );
}

function GpuTile({
  g,
  observation,
  leases,
  color,
  byId,
}: {
  g: Gpu;
  observation: boolean;
  leases: Lease[];
  color?: string;
  /** Runs of this node, to link the processes that belong to one. */
  byId: Map<string, Run>;
}) {
  const now = Date.now();
  const unknown = g.memoryReliable === false;
  const external = !leases.length && !g.available && !unknown;
  const capacity = observation ? undefined : g.scheduling;
  const shared = Boolean(leases.length && capacity?.shared.length && !capacity.exclusive.length);
  const status = leases.length
    ? shared
      ? "shared"
      : "exclusive"
    : unknown
      ? "unknown"
      : external
        ? observation
          ? "in use"
          : "external use"
        : observation
          ? "idle"
          : "free";
  const c = leases.length
    ? color
    : external || unknown
      ? "var(--st-cancelled)"
      : "var(--st-succeeded)";
  return (
    <div id={`gpu-${g.index}`} className="gpu" style={{ "--c": c } as React.CSSProperties}>
      <div className="row" style={{ gap: 10 }}>
        <span className="idx">#{g.index}</span>
        <div className="col" style={{ minWidth: 0, flex: 1 }}>
          <span className="ellipsis" style={{ fontWeight: 500 }} title={g.name}>
            {g.name.replace(/^NVIDIA (GeForce )?/, "")}
          </span>
          <span className="faint mono ellipsis" style={{ fontSize: 11 }} title={g.uuid}>
            {g.uuid}
          </span>
        </div>
        <span className="chip" style={{ color: c }}>
          {status}
        </span>
      </div>
      <div className="col" style={{ gap: 4 }}>
        <div className="row muted" style={{ fontSize: 12, justifyContent: "space-between" }}>
          <span>memory</span>
          <span className="num">
            {unknown ? "Unknown" : gib(g.memUsedMiB)} / {gib(g.memTotalMiB)} GiB
          </span>
        </div>
        {!unknown && (
          <div className="bar">
            <span
              style={
                {
                  width: `${pct(g.memUsedMiB - g.externalMemMiB, g.memTotalMiB)}%`,
                  "--c": color ?? "var(--accent)",
                } as React.CSSProperties
              }
            />
            <span
              style={
                {
                  width: `${pct(g.externalMemMiB, g.memTotalMiB)}%`,
                  "--c": "var(--st-cancelled)",
                } as React.CSSProperties
              }
            />
          </div>
        )}
        {unknown && (
          <span className="faint" style={{ fontSize: 12 }}>
            {observation
              ? "GPU memory measurement unavailable"
              : "GPU memory measurement unavailable; new placements wait."}
          </span>
        )}
        <div className="row muted" style={{ fontSize: 12, justifyContent: "space-between" }}>
          <span>utilization</span>
          <span className="num">{g.utilPct === null ? "—" : `${g.utilPct}%`}</span>
        </div>
        <div className="bar">
          <span style={{ width: `${g.utilPct ?? 0}%` }} />
        </div>
      </div>
      {!observation && (
        <div style={{ fontSize: 12, minHeight: 18 }}>
          {leases.length ? (
            <div className="col gpu-lease-holders" style={{ gap: 6 }}>
              {leases.map((lease) => {
                const reservation = capacity?.shared.find((item) => item.runId === lease.runId);
                return (
                  <div key={lease.id}>
                    <RunCell id={lease.runId} run={byId.get(lease.runId)} />
                    <span className="faint">
                      {reservation
                        ? ` · ${gib(reservation.reservedMiB)} GiB reserved`
                        : " · exclusive"}
                    </span>
                  </div>
                );
              })}
            </div>
          ) : external ? (
            <span className="faint">
              external or unattributed memory use ({gib(g.externalMemMiB)} GiB)
            </span>
          ) : (
            <span className="faint">{unknown ? "Availability unknown" : "available"}</span>
          )}
        </div>
      )}
      {capacity && (
        <div className="col" style={{ gap: 4, fontSize: 12 }}>
          <div
            className="row"
            style={{ justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}
          >
            <span>Shared memory capacity</span>
            <strong>
              {g.memoryReliable
                ? `${(Math.floor(capacity.freeMiB / 102.4) / 10).toFixed(1)} GiB schedulable`
                : "Measurement unavailable"}
            </strong>
          </div>
          <dl className="gpu-capacity-breakdown" aria-label="GPU capacity accounting">
            <div>
              <dt>Measured use</dt>
              <dd>{g.memoryReliable ? `${gib(capacity.observedMiB)} GiB` : "Unknown"}</dd>
            </div>
            <div>
              <dt>Reserved ahead</dt>
              <dd>
                {g.memoryReliable
                  ? `${gib(capacity.shared.reduce((sum, holder) => sum + Math.max(0, holder.reservedMiB - holder.usedMiB), 0))} GiB`
                  : "Unknown"}
              </dd>
            </div>
            <div>
              <dt>Headroom</dt>
              <dd>{gib(capacity.headroomMiB)} GiB</dd>
            </div>
          </dl>
          <span className="faint">
            {gib(capacity.reservedMiB)} GiB total shared reservations. Reserved ahead is the part
            not yet visible in measured use; observed allocations are not counted twice.
          </span>
          {capacity.exclusive.length > 0 && (
            <span className="faint">An exclusive lease prevents shared placement.</span>
          )}
          <span className="faint">
            Reservations guide scheduling; they do not enforce a GPU memory limit.
          </span>
        </div>
      )}
      {g.processes.length > 0 && (
        <div className="col gpuprocs">
          {g.processes.map((p) => (
            <GpuProcessRow
              key={`${p.pid}-${p.memMiB}`}
              p={p}
              run={p.runId ? byId.get(p.runId) : undefined}
              now={now}
            />
          ))}
        </div>
      )}
    </div>
  );
}
