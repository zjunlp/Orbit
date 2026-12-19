import { useState } from "react";
import { api, type Gpu, type Ledger, type NodeStatus, type Run } from "../lib/api.ts";
import { ago, dateTime } from "../lib/format.ts";
import { useRunsState } from "../lib/runs-store.ts";
import { PlacementControls, useCardMatch, useDestination } from "./Placement.tsx";

type OpenNode = (name: string, gpu?: number) => void;

function AddServer({ reload }: { reload: () => void }) {
  const [open, setOpen] = useState(false);
  const [host, setHost] = useState("");
  const [observeOnly, setObserveOnly] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [added, setAdded] = useState("");

  async function add() {
    if (saving || !host.trim()) return;
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,252}$/.test(host.trim())) {
      setError("Use an SSH alias or hostname without a username, port or command.");
      return;
    }
    setSaving(true);
    setError("");
    try {
      const node = await api.nodeAdd(host.trim(), observeOnly || undefined);
      setAdded(`Added ${node.name}`);
      setHost("");
      setObserveOnly(false);
      setOpen(false);
      reload();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <div className="server-actions">
        {added && (
          <span role="status" className="muted">
            {added}
          </span>
        )}
        <button
          type="button"
          className="btn sm"
          aria-expanded={open}
          disabled={saving}
          onClick={() => {
            setAdded("");
            setError("");
            setOpen(!open);
          }}
        >
          {open ? "Cancel" : "Add SSH server"}
        </button>
      </div>
      {open && (
        <form
          className="card card-b server-add"
          onSubmit={(event) => {
            event.preventDefault();
            void add();
          }}
        >
          <label htmlFor="server-host">SSH host</label>
          <input
            className="input mono"
            id="server-host"
            aria-describedby="server-help"
            placeholder="SSH alias"
            autoComplete="off"
            required
            spellCheck={false}
            disabled={saving}
            value={host}
            onChange={(event) => setHost(event.currentTarget.value)}
          />
          <button type="submit" className="btn primary" disabled={saving || !host.trim()}>
            {saving ? "Connecting…" : "Add server"}
          </button>
          <span className="muted" id="server-help">
            Use an SSH alias or hostname available to the daemon. Orbit automatically sets up remote
            runs when Docker is available.
          </span>
          <label className="server-observe">
            <input
              type="checkbox"
              checked={observeOnly}
              disabled={saving}
              onChange={(event) => setObserveOnly(event.currentTarget.checked)}
            />
            Observe only · skip remote execution setup
          </label>
          {error && (
            <span className="warn-text" role="alert">
              {error}
            </span>
          )}
        </form>
      )}
    </>
  );
}

export function ServerPool({
  ledger,
  runs,
  onOpen,
  reload,
}: {
  ledger: Ledger;
  runs: Run[];
  onOpen: OpenNode;
  reload: () => void;
}) {
  const online = 1 + ledger.nodes.filter((node) => node.online).length;
  return (
    <section id="servers" className="server-pool" aria-label="Servers">
      <h3 className="section-title">
        Servers · {online} / {ledger.nodes.length + 1} online
      </h3>
      <AddServer reload={reload} />
      <PlacementControls />
      <div className="resource-nodes">
        <ServerCard ledger={ledger} runs={runs} onOpen={onOpen} />
        {ledger.nodes.map((node) => (
          <ServerCard key={node.name} node={node} ledger={ledger} runs={runs} onOpen={onOpen} />
        ))}
      </div>
    </section>
  );
}

function ServerCard({
  node,
  ledger,
  runs,
  onOpen,
}: {
  node?: NodeStatus;
  ledger: Ledger;
  runs: Run[];
  onOpen: OpenNode;
}) {
  const metadata = useRunsState();
  const name = node?.name ?? ledger.resources.node;
  const online = node?.online ?? true;
  const observe = node?.mode === "observe";
  const info = node ? node.info : ledger;
  const res = info?.resources;
  const unavailable = !online || observe || !res;
  const action = useDestination({ mode: "target", node: name }, unavailable);
  const seen = node ? node.lastSeen : res?.probedAt;
  const active = info?.leases.filter((lease) => lease.state === "active") ?? [];
  const held = new Set(active.flatMap((lease) => lease.gpuIds));
  const ours = runs.filter(
    (run) =>
      (node ? run.remote && run.node === name : !run.remote) &&
      (run.state === "running" || run.state === "starting"),
  ).length;
  const measured = res?.gpus.filter((gpu) => gpu.memoryReliable && gpu.scheduling) ?? [];
  const sharing = measured.filter((gpu) => (gpu.scheduling?.freeMiB ?? 0) > 0);
  const largest = Math.max(0, ...sharing.map((gpu) => gpu.scheduling?.freeMiB ?? 0));

  return (
    <article className="card resource-node" aria-label={name}>
      <header className="card-h">
        <button
          type="button"
          className="resource-node-open"
          {...(action ?? { onClick: () => onOpen(name) })}
          aria-label={action ? `Assign to ${name}` : `Open node ${name}`}
        >
          <span
            className="node-dot"
            style={{ background: online ? "var(--st-succeeded)" : "var(--st-failed)" }}
          />
          {name}
        </button>
        {!node && <span className="chip">Local</span>}
        {!online && <span className="chip bad">Offline</span>}
        {observe && <span className="chip warn">Observe only</span>}
        {online && !observe && <span className="chip good">Online</span>}
      </header>
      <div className="card-b col">
        <p className="resource-report-status muted" title={seen ? dateTime(seen) : undefined}>
          {res
            ? `${online ? "Reported" : "Last report"} ${seen ? ago(seen) : "at an unknown time"}`
            : "No resource report yet"}
          {!online && res && " · current capacity unknown"}
        </p>
        {node?.error && <p className="resource-report-status warn-text">{node.error}</p>}
        {res && (
          <>
            <dl className="server-stats">
              <div>
                <dt>CPUs in use</dt>
                <dd>
                  {res.cpu.busy.toFixed(1)} / {res.cpu.count}
                </dd>
              </div>
              <div>
                <dt>RAM free</dt>
                <dd>
                  {res.memory.availableGB.toFixed(1)} / {res.memory.totalGB.toFixed(0)} GB
                </dd>
              </div>
              <div title={res.disk.path}>
                <dt>Disk free</dt>
                <dd>
                  {res.disk.freeGB.toFixed(0)} / {res.disk.totalGB.toFixed(0)} GB
                </dd>
              </div>
              {!observe && (
                <div>
                  <dt>Runs from this daemon</dt>
                  <dd>{metadata.loaded && !metadata.error ? ours : "Unknown"}</dd>
                </div>
              )}
            </dl>
            {res.gpuError ? (
              <p className="resource-report-status warn-text">
                GPU report unavailable · {res.gpuError}
              </p>
            ) : res.gpus.length === 0 ? (
              <p className="resource-report-status muted">No GPUs reported</p>
            ) : (
              <>
                {!observe && online && (
                  <p className="resource-report-status muted">
                    {res.gpuSharingVersion !== 1 ? (
                      "Shared scheduling unsupported by this report"
                    ) : !measured.length ? (
                      "GPU memory measurement unavailable"
                    ) : (
                      <>
                        {sharing.length} GPU{sharing.length === 1 ? "" : "s"} with room · up to{" "}
                        {(Math.floor(largest / 102.4) / 10).toFixed(1)} GiB per GPU
                        {measured.length < res.gpus.length && (
                          <span>
                            {" "}
                            · {measured.length}/{res.gpus.length} GPUs measured
                          </span>
                        )}
                      </>
                    )}
                  </p>
                )}
                <div className="server-gpus">
                  {res.gpus.map((gpu) => (
                    <ServerGpu
                      key={gpu.uuid}
                      gpu={gpu}
                      leased={held.has(gpu.uuid)}
                      name={name}
                      unavailable={unavailable}
                      onOpen={onOpen}
                    />
                  ))}
                </div>
              </>
            )}
          </>
        )}
      </div>
    </article>
  );
}

function ServerGpu({
  gpu,
  leased,
  unavailable,
  name,
  onOpen,
}: {
  gpu: Gpu;
  leased: boolean;
  unavailable: boolean;
  name: string;
  onOpen: OpenNode;
}) {
  const action = useDestination({ mode: "target", node: name, gpuIds: [gpu.uuid] }, unavailable);
  const match = useCardMatch(name, gpu.uuid);
  const labels = {
    ready: "Ready",
    wait: "Will wait",
    blocked: "Blocked",
    checking: "Checking…",
    error: "Unknown",
  };
  const util = gpu.utilPct === null ? "Utilization unknown" : `${gpu.utilPct}% util`;
  const known = gpu.memoryReliable !== false && gpu.memTotalMiB > 0;
  return (
    <button
      type="button"
      className="server-gpu"
      aria-label={`${action ? "Assign to" : "Open"} ${name} GPU #${gpu.index}`}
      title={match ? `${match.reason} · ${util} · ${gpu.uuid}` : gpu.uuid}
      data-match={match?.status}
      aria-description={match ? `${labels[match.status]}. ${match.reason}` : undefined}
      {...(action ?? { onClick: () => onOpen(name, gpu.index) })}
    >
      <strong>
        #{gpu.index} · {gpu.name}
      </strong>
      {match ? (
        <span className="server-match">{labels[match.status]}</span>
      ) : (
        <span className="muted">{util}</span>
      )}
      {known && (
        <span className="bar">
          <span style={{ width: `${Math.min(100, (100 * gpu.memUsedMiB) / gpu.memTotalMiB)}%` }} />
        </span>
      )}
      <span>
        {known
          ? `${(gpu.memUsedMiB / 1024).toFixed(1)} / ${(gpu.memTotalMiB / 1024).toFixed(1)} GiB`
          : "Memory unknown"}
      </span>
      <span className="muted">
        {leased ? "Leased" : !known ? "Unknown" : gpu.available ? "Idle" : "In use"}
        {gpu.processes.length > 0 &&
          ` · ${gpu.processes.length} process${gpu.processes.length === 1 ? "" : "es"}`}
      </span>
    </button>
  );
}
