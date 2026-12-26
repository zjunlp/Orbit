import { useEffect, useMemo, useRef, useState } from "react";
import { api, type Gpu, type Ledger, type NodeStatus, type Run } from "../lib/api.ts";
import { ago, dateTime, diskReading } from "../lib/format.ts";
import { useRunsState } from "../lib/runs-store.ts";
import { PlacementControls, useCardMatch, useDestination } from "./Placement.tsx";

type OpenNode = (name: string, gpu?: number) => void;
export type ServerChanges = { blocked: string; onChange: () => void };

function AddServer({
  changes: { blocked, onChange },
  ledger,
  onOpen,
}: {
  changes: ServerChanges;
  ledger: Ledger;
  onOpen: OpenNode;
}) {
  const [open, setOpen] = useState(false);
  const [host, setHost] = useState("");
  const [observeOnly, setObserveOnly] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [added, setAdded] = useState("");
  const registered = added && ledger.nodes.find((node) => node.name === added);
  const field = useRef<HTMLInputElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const duplicate = [
    ledger.resources.node,
    ...ledger.nodes.filter((n) => n.url !== "legacy").map((n) => n.name),
  ].find((name) => name.toLowerCase() === host.trim().toLowerCase());
  useEffect(() => {
    if (open) field.current?.focus();
  }, [open]);

  function close() {
    setOpen(false);
    setError("");
    setHost("");
    setObserveOnly(false);
    requestAnimationFrame(() => toggle.current?.focus());
  }

  async function add() {
    if (saving || blocked || duplicate || !host.trim()) return;
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,252}$/.test(host.trim())) {
      setError("Use an SSH alias or hostname without a username, port or command.");
      return;
    }
    setSaving(true);
    setError("");
    try {
      const node = await api.nodeAdd(host.trim(), observeOnly || undefined);
      setAdded(node.name);
      close();
      onChange();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <div className="server-actions">
        {(registered || blocked) && (
          <span role="status" style={{ overflowWrap: "anywhere" }}>
            {blocked ? (
              <>
                {added && `Registered ${added}. `}
                <span>{blocked}</span>
              </>
            ) : (
              registered && `${registered.name} · ${serverMode(registered)}`
            )}
          </span>
        )}
        <button
          ref={toggle}
          type="button"
          className="btn sm"
          aria-expanded={open}
          disabled={saving}
          onClick={() => {
            if (!blocked) setAdded("");
            if (open) close();
            else setOpen(true);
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
            ref={field}
            className="input mono"
            id="server-host"
            aria-describedby="server-help"
            placeholder="SSH alias"
            autoComplete="off"
            required
            spellCheck={false}
            disabled={saving}
            value={host}
            onChange={(event) => {
              setError("");
              setHost(event.currentTarget.value);
            }}
            onKeyDown={(event) => {
              if (event.key === "Escape") close();
            }}
          />
          <button
            type="submit"
            className="btn primary"
            disabled={saving || !!blocked || !!duplicate || !host.trim()}
          >
            {saving ? "Connecting…" : "Add server"}
          </button>
          <span className="muted" id="server-help">
            {duplicate ? (
              <>
                Already registered.{" "}
                <button type="button" className="btn sm" onClick={() => onOpen(duplicate)}>
                  Open {duplicate}
                </button>
              </>
            ) : observeOnly ? (
              "Orbit will read resource usage over SSH without installing a worker."
            ) : (
              "Use an SSH alias or hostname. Orbit prepares a worker and may send eligible runs here automatically."
            )}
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

export function serverMode(node: NodeStatus) {
  if (!node.online) return "Offline";
  if (node.mode !== "observe") return "Online";
  return node.observeOnly === false ? "Setup pending" : "Observe only";
}

export function ServerAccess({
  node,
  changes: { blocked, onChange },
}: {
  node: NodeStatus;
  changes: ServerChanges;
}) {
  const [confirm, setConfirm] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  if (node.observeOnly === undefined) return null;
  const action = node.observeOnly ? "Enable execution" : "Switch to observe only";
  async function update() {
    if (saving || blocked) return;
    setSaving(true);
    setError("");
    try {
      await api.nodeAdd(node.name, !node.observeOnly);
      setConfirm(false);
      onChange();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  }
  return (
    <div className="server-access">
      {confirm ? (
        <>
          <span>
            {node.observeOnly
              ? "Orbit will prepare a worker over SSH. Eligible queued runs may start here automatically."
              : "New runs will no longer be assigned here. The worker will stay installed."}
          </span>
          <button
            type="button"
            className="btn primary sm"
            disabled={saving || !!blocked}
            onClick={() => void update()}
          >
            {saving ? "Connecting…" : "Confirm change"}
          </button>
          <button
            type="button"
            className="btn sm"
            disabled={saving}
            onClick={() => {
              setConfirm(false);
              setError("");
            }}
          >
            Cancel
          </button>
        </>
      ) : (
        <button
          type="button"
          className="btn sm"
          disabled={!!blocked}
          onClick={() => setConfirm(true)}
        >
          {action}
        </button>
      )}
      {blocked && <span role="status">{blocked}</span>}
      {error && (
        <span role="alert" className="warn-text">
          {error}
        </span>
      )}
    </div>
  );
}

export function ServerPool({
  ledger,
  runs,
  onOpen,
  changes,
}: {
  ledger: Ledger;
  runs: Run[];
  onOpen: OpenNode;
  changes: ServerChanges;
}) {
  const online = 1 + ledger.nodes.filter((node) => node.online).length;
  const executing =
    1 + ledger.nodes.filter((node) => node.online && node.mode !== "observe").length;
  const { loaded, error } = useRunsState();
  const counts = useMemo(() => {
    let local = 0;
    const remote = new Map<string, number>();
    for (const run of runs) {
      if (run.state !== "running" && run.state !== "starting") continue;
      if (run.remote) remote.set(run.node, (remote.get(run.node) ?? 0) + 1);
      else local++;
    }
    return { local, remote };
  }, [runs]);
  return (
    <section id="servers" className="server-pool" aria-label="Servers">
      <h3 className="section-title">
        Servers · {online} / {ledger.nodes.length + 1} online
        {executing !== online && <span> · {executing} can run tasks</span>}
      </h3>
      <AddServer changes={changes} ledger={ledger} onOpen={onOpen} />
      <PlacementControls />
      <div className="resource-nodes">
        <ServerCard
          ledger={ledger}
          count={loaded && !error ? counts.local : undefined}
          onOpen={onOpen}
        />
        {ledger.nodes.map((node) => (
          <ServerCard
            key={node.name}
            node={node}
            ledger={ledger}
            count={loaded && !error ? (counts.remote.get(node.name) ?? 0) : undefined}
            onOpen={onOpen}
          />
        ))}
      </div>
    </section>
  );
}

function ServerCard({
  node,
  ledger,
  count,
  onOpen,
}: {
  node?: NodeStatus;
  ledger: Ledger;
  count: number | undefined;
  onOpen: OpenNode;
}) {
  const name = node?.name ?? ledger.resources.node;
  const online = node?.online ?? true;
  const observe = node?.mode === "observe";
  const info = node ? node.info : ledger;
  const res = info?.resources;
  const { capacity, warning } = diskReading(res?.disk);
  const unavailable = !online || observe || !res;
  const action = useDestination({ mode: "target", node: name }, unavailable);
  const seen = node ? node.lastSeen : res?.probedAt;
  const active = info?.leases.filter((lease) => lease.state === "active") ?? [];
  const held = new Set(active.flatMap((lease) => lease.gpuIds));
  const measured = res?.gpus.filter((gpu) => gpu.memoryReliable && gpu.scheduling) ?? [];
  const idle = res?.gpus.filter(
    (gpu) => gpu.available && gpu.memoryReliable !== false && !held.has(gpu.uuid),
  ).length;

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
        {node && online && observe && <span className="chip warn">{serverMode(node)}</span>}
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
                <dd>{capacity ? `${capacity.freeGB} / ${capacity.totalGB} GB` : "Unavailable"}</dd>
              </div>
              {observe ? (
                <div>
                  <dt>GPU processes</dt>
                  <dd>
                    {res.gpuError
                      ? "Unknown"
                      : new Set(res.gpus.flatMap((g) => g.processes.map((p) => p.pid))).size}
                  </dd>
                </div>
              ) : (
                <div>
                  <dt>Runs from this daemon</dt>
                  <dd>{count ?? "Unknown"}</dd>
                </div>
              )}
            </dl>
            {warning && <p className="resource-report-status warn-text">{warning}</p>}
            {res.gpuError ? (
              <p className="resource-report-status warn-text">
                GPU report unavailable · {res.gpuError}
              </p>
            ) : res.gpus.length === 0 ? (
              <p className="resource-report-status muted">No GPUs reported</p>
            ) : (
              <>
                {online && (
                  <p className="resource-report-status muted">
                    {observe ? (
                      "Monitoring only · no assignments"
                    ) : res.gpuSharingVersion !== 1 ? (
                      "Shared scheduling unsupported by this report"
                    ) : !measured.length ? (
                      "GPU memory measurement unavailable"
                    ) : (
                      <>
                        {idle} / {res.gpus.length} free for exclusive use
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
                      online={online}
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
  online,
  unavailable,
  name,
  onOpen,
}: {
  gpu: Gpu;
  leased: boolean;
  online: boolean;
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
      title={
        match
          ? `${match.reason} · ${util} · ${gpu.name} · ${gpu.uuid}`
          : `${gpu.name} · ${gpu.uuid}`
      }
      data-match={match?.status}
      aria-description={match ? `${labels[match.status]}. ${match.reason}` : undefined}
      {...(action ?? { onClick: () => onOpen(name, gpu.index) })}
    >
      <span className="server-gpu-title">
        <strong>
          #{gpu.index} · {gpu.name.replace(/^NVIDIA (GeForce )?/, "")}
        </strong>
        {match ? (
          <span className="server-match">{labels[match.status]}</span>
        ) : (
          <span className="muted">{util}</span>
        )}
      </span>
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
        {!online
          ? "Last report"
          : leased
            ? "Leased"
            : !known
              ? "Unknown"
              : gpu.available
                ? "Idle"
                : "In use"}
        {gpu.processes.length > 0 &&
          ` · ${gpu.processes.length} process${gpu.processes.length === 1 ? "" : "es"}`}
      </span>
      {!unavailable && known && gpu.scheduling && (
        <span className="server-share">
          {gpu.scheduling.freeMiB > 0
            ? `${gpu.scheduling.freeMiB < 103 ? "<0.1" : (Math.floor(gpu.scheduling.freeMiB / 102.4) / 10).toFixed(1)} GiB available for sharing`
            : "No shared capacity"}
        </span>
      )}
    </button>
  );
}
