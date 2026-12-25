// Multi-node placement for the run service: worker registry and heartbeats, code transfer as
// content-addressed bundles, and mirroring of remote runs (state, events, log, metrics) into this
// node's store.

import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, statSync, truncateSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import {
  type AtifSource,
  CLUSTER_PROTOCOL,
  isTerminal,
  type NodeInfo,
  type NodeProfile,
  type NodeStatus,
  type RemoteSubmit,
  type Run,
  type RunEvent,
} from "../contracts/index.ts";
import { UserError } from "../lib/errors.ts";
import { nowIso } from "../lib/ids.ts";
import { verifyInputs } from "../lib/input-pins.ts";
import type { DispatchResult, RemoteNode, RemotePlacement } from "../runs/placement.ts";
import type { RunService } from "../runs/service.ts";
import type { RemoteSync, Store } from "../store/index.ts";
import { packBundle, treeHash } from "../workspace/bundle.ts";
import type { DatasetRegistry } from "../workspace/datasets.ts";
import { type NodeClient, NodeError } from "./client.ts";
import { SshConnection } from "./connection.ts";
import { type NodeEntry, NodeRegistry } from "./registry.ts";
import { retainSolveOutput } from "./solve-output.ts";
import { createWorkerApp, MAX_RAW_CHUNK } from "./worker.ts";

export interface ClusterDeps {
  store: Store;
  runs: RunService;
  datasets: DatasetRegistry;
  profiles: () => Promise<NodeProfile[]>;
  files: { nodes: string; bundles: string };
  link?: (host: string) => Promise<NodeClient>;
  heartbeatMs?: number;
  syncMs?: number;
}

interface Seen {
  mode: "observe" | "execute";
  online: boolean;
  lastSeen: string | null;
  error: string | null;
  info: NodeInfo | null;
}

/** Chunks fetched per file per sync pass (so one large log cannot starve the others). */
const MAX_CHUNKS_PER_PASS = 16;

export class ClusterService implements RemotePlacement {
  private readonly deps: ClusterDeps;
  private readonly registry: NodeRegistry;
  private readonly seen = new Map<string, Seen>();
  private readonly links = new Map<string, SshConnection>();
  private readonly registering = new Set<string>();
  private readonly refreshing = new Map<string, Promise<void>>();
  private readonly dispatching = new Set<string>();
  private readonly token = randomBytes(32).toString("hex");
  private timers: NodeJS.Timeout[] = [];
  private syncing: Promise<void> | null = null;

  constructor(deps: ClusterDeps) {
    this.deps = deps;
    this.registry = new NodeRegistry(deps.files.nodes);
  }

  async start(): Promise<void> {
    this.heartbeat();
    this.timers.push(setInterval(() => this.heartbeat(), this.deps.heartbeatMs ?? 3000));
    this.timers.push(setInterval(() => void this.syncAll(), this.deps.syncMs ?? 1000));
  }

  async stop(): Promise<void> {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    await Promise.all([...this.refreshing.values(), this.syncing]);
    for (const link of this.links.values()) link.close();
    this.links.clear();
  }

  workerToken(): string {
    return this.token;
  }

  workerApp() {
    return createWorkerApp({
      runs: this.deps.runs,
      datasets: this.deps.datasets,
      profiles: this.deps.profiles,
      bundles: this.deps.files.bundles,
      token: () => this.token,
    });
  }

  private client(e: NodeEntry): NodeClient {
    const client = this.links.get(e.name)?.client;
    if (!client) throw new NodeError("SSH worker is unavailable", null);
    return client;
  }

  nodes(): RemoteNode[] {
    return this.nodeStatus()
      .filter((s) => s.mode === "execute")
      .map((s) => ({
        name: s.name,
        online: s.online,
        resources: s.info?.resources ?? null,
        leases: s.info?.leases ?? [],
        datasets: s.info?.datasets ?? [],
        profiles: s.info?.profiles ?? [],
      }));
  }

  nodeStatus(): NodeStatus[] {
    return this.registry.list().map((e) => {
      const s = this.seen.get(e.name);
      return {
        name: e.name,
        url: e.host ? `ssh://${e.host}` : "legacy",
        observeOnly: e.host ? Boolean(e.observeOnly) : undefined,
        mode: s?.mode ?? "observe",
        online: s?.online ?? false,
        lastSeen: s?.lastSeen ?? null,
        error: s
          ? s.error
          : e.host
            ? "Connecting via SSH"
            : "Legacy registration. Add the same host over SSH.",
        info: s?.info ?? null,
      };
    });
  }

  async addNode(host: string, observeOnly = false): Promise<NodeStatus> {
    if (host === this.deps.runs.nodeName) throw new UserError("Cannot add the local node");
    if (this.registering.has(host)) throw new UserError("This server is already connecting");
    if (observeOnly && this.deps.store.openSyncs().some((s) => s.node === host))
      throw new UserError("Cannot switch to observation while remote records are pending");
    const link = new SshConnection(host, this.deps.link);
    const old = this.registry.get(host);
    this.registering.add(host);
    try {
      const unique = (machine: string) => {
        if (
          machine === this.deps.runs.nodeName ||
          this.registry.list().some((e) => e.name !== host && e.machine === machine)
        )
          throw new UserError("This machine is already in the pool");
      };
      const report = await link.read(observeOnly, old?.machine, unique);
      unique(report.machine);
      if (report.mode === "observe" && this.deps.store.openSyncs().some((s) => s.node === host))
        throw new UserError(
          "Cannot replace an executing worker with an observation while remote records are pending",
        );
      this.registry.put({ name: host, host, observeOnly, machine: report.machine });
      this.links.get(host)?.close();
      this.links.set(host, link);
      this.seen.set(host, { ...report, online: true, lastSeen: nowIso() });
    } catch (e) {
      link.close();
      throw new UserError(`cannot add ${host}: ${(e as Error).message}`);
    } finally {
      this.registering.delete(host);
    }
    void this.deps.runs.tick();
    return this.nodeStatus().find((n) => n.name === host) as NodeStatus;
  }
  /** Forget a worker. Runs mirrored from it end as `lost` (they may still run there). */
  removeNode(name: string): boolean {
    if (this.registering.has(name)) throw new UserError("This server is still connecting");
    if (!this.registry.remove(name)) return false;
    this.links.get(name)?.close();
    this.links.delete(name);
    this.seen.delete(name);
    // Unconfirmed dispatches must survive a restart until a reply or lookup resolves acceptance.
    for (const s of this.deps.store.openSyncs())
      if (s.node === name && s.confirmed)
        this.deps.runs.loseRemote(s.runId, `node ${name} was removed`);
    return true;
  }

  private heartbeat(): void {
    for (const e of this.registry.list()) {
      if (!e.host || this.refreshing.has(e.name)) continue;
      const name = e.name;
      const link = this.links.get(name) ?? new SshConnection(e.host, this.deps.link);
      this.links.set(name, link);
      const pending = link
        .read(Boolean(e.observeOnly), e.machine)
        .then((report) => {
          if (this.links.get(name) !== link) {
            link.close();
            return;
          }
          const was = this.seen.get(name);
          this.seen.set(name, { ...report, online: true, lastSeen: nowIso() });
          if (report.mode === "execute" && (!was?.online || was.mode !== "execute"))
            void this.deps.runs.tick();
        })
        .catch((err) => {
          if (this.links.get(name) === link) this.markOffline(name, (err as Error).message);
        })
        .finally(() => this.refreshing.delete(name));
      this.refreshing.set(name, pending);
    }
  }
  private markOffline(name: string, error: string): void {
    const s = this.seen.get(name);
    this.seen.set(name, {
      mode: s?.mode ?? "observe",
      online: false,
      lastSeen: s?.lastSeen ?? null,
      error,
      info: s?.info ?? null,
    });
  }

  // ---- RemotePlacement ----

  async dispatch(run: Run): Promise<DispatchResult> {
    const entry = this.registry.get(run.node);
    if (!entry) return { ok: false, kind: "rejected", message: "node is not registered" };
    this.dispatching.add(run.id);
    try {
      let c: NodeClient;
      try {
        c = this.client(entry);
        const info = await c.info();
        if (info.name !== entry.name && info.name !== entry.machine) {
          this.markOffline(entry.name, "Unexpected worker identity");
          return { ok: false, kind: "rejected", message: "Unexpected worker identity" };
        }
        if (info.protocol !== CLUSTER_PROTOCOL) {
          const message = `node ${info.name} speaks cluster protocol ${info.protocol}, this node ${CLUSTER_PROTOCOL}; upgrade Orbit on both`;
          this.markOffline(entry.name, message);
          return { ok: false, kind: "rejected", message };
        }
      } catch (e) {
        const err = e as NodeError;
        this.markOffline(entry.name, err.message);
        return { ok: false, kind: "unreachable", message: err.message };
      }
      let prepared: { input: RemoteSubmit; bundles: Map<string, string> };
      try {
        prepared = await this.prepare(run);
      } catch (e) {
        return { ok: false, kind: "rejected", message: (e as Error).message };
      }
      let packing: ReturnType<typeof packBundle> | null = null;
      try {
        for (const [hash, dir] of prepared.bundles)
          if (!(await c.hasBundle(hash))) {
            packing = packBundle(dir);
            await c.putBundle(hash, packing);
          }
      } catch (e) {
        const err = e as NodeError;
        // Packing failed here (e.g. files changed while read): not the node's fault.
        if (packing?.errored)
          return {
            ok: false,
            kind: "rejected",
            message: `code upload: ${packing.errored.message}`,
          };
        if (err.status === null) {
          this.markOffline(entry.name, err.message);
          return { ok: false, kind: "unreachable", message: err.message };
        }
        return { ok: false, kind: "rejected", message: `code upload: ${err.message}` };
      }
      if (this.links.get(entry.name)?.client !== c)
        return { ok: false, kind: "unreachable", message: "Worker disconnected before submission" };
      try {
        await c.submit(prepared.input);
        return { ok: true, removed: !this.links.has(entry.name) && !this.registry.get(entry.name) };
      } catch (e) {
        // A truncated response or a server failure may follow an accepted submission.
        if (
          e instanceof NodeError &&
          e.status !== null &&
          [400, 401, 403, 404, 409, 422].includes(e.status)
        )
          return { ok: false, kind: "rejected", message: e.message };
        return { ok: false, kind: "unknown", message: "Worker submission could not be confirmed" };
      }
    } finally {
      this.dispatching.delete(run.id);
    }
  }

  /** The submission and the bundles (hash -> local directory) it refers to. */
  private async prepare(run: Run): Promise<{ input: RemoteSubmit; bundles: Map<string, string> }> {
    const bundles = new Map<string, string>();
    const add = async (dir: string) => {
      const h = await treeHash(dir);
      bundles.set(h, dir);
      return h;
    };
    const ws = this.deps.runs.dirs(run.id).workspace;
    const workspace = run.code ? await add(ws) : null;
    let dockerfile: RemoteSubmit["dockerfile"] = null;
    const df = run.spec.dockerfile;
    if (df) {
      const rel = run.code ? relative(run.code.repo, df) : null;
      if (workspace && rel && !rel.startsWith("..") && existsSync(join(ws, rel)))
        dockerfile = { bundle: workspace, path: rel };
      else dockerfile = { bundle: await add(dirname(df)), path: basename(df) };
    }
    const agentBundle = run.spec.agentBundle ? await add(run.spec.agentBundle) : null;
    const { agent: _agent, ...spec } = run.spec;
    let inputBundle: string | undefined;
    if (spec.solveInputs) {
      if (!this.deps.store.trialsByRun(run.id, "solve").length)
        throw new UserError("staged inputs require a linked solve");
      await verifyInputs(spec.inputPins);
      inputBundle = await add(spec.solveInputs.path);
      spec.solveInputs = { path: "/inputs", digest: spec.solveInputs.digest };
      spec.inputPins = [spec.solveInputs];
      spec.mounts = spec.mounts.map((m, i) => ({ ...m, source: `/inputs/${i}` }));
    }
    return {
      input: {
        id: run.id,
        origin: this.deps.runs.nodeName,
        spec: spec as RemoteSubmit["spec"],
        code: run.code,
        workspace,
        dockerfile,
        agentBundle,
        inputBundle,
      },
      bundles,
    };
  }

  async cancel(run: Run): Promise<void> {
    const entry = this.registry.get(run.node);
    if (entry) await this.client(entry).cancel(run.id);
  }

  // ---- mirroring ----

  syncAll(): Promise<void> {
    this.syncing ??= (async () => {
      try {
        const open = this.deps.store.openSyncs().filter((s) => !this.dispatching.has(s.runId));
        await Promise.all(
          open.map((s) =>
            this.syncOne(s).catch((e) => {
              if (e instanceof NodeError && e.status === null) this.markOffline(s.node, e.message);
              else console.error(`orbit cluster: sync ${s.runId}:`, (e as Error).message);
            }),
          ),
        );
      } finally {
        this.syncing = null;
      }
    })();
    return this.syncing;
  }

  private async syncOne(sync: RemoteSync): Promise<void> {
    const entry = this.registry.get(sync.node);
    if (!entry || !this.seen.get(sync.node)?.online || !this.links.get(sync.node)?.client) return;
    const c = this.client(entry);
    const remote = await c.run(sync.runId);
    if (!remote) {
      if (sync.confirmed)
        this.deps.runs.loseRemote(sync.runId, `${sync.node} no longer has the run`);
      else this.deps.runs.requeueRemote(sync.runId, `${sync.node} did not receive the run`);
      return;
    }
    if (sync.cancel && !isTerminal(remote.state)) await c.cancel(sync.runId).catch(() => {});
    const dirs = this.deps.runs.dirs(sync.runId);
    let events: RunEvent[];
    try {
      events = await c.events(sync.runId, sync.eventSeq);
      // Consume recovery events after their reset, before transfers that may fail.
      if (events.some((e) => e.kind === "recovered") && existsSync(dirs.log))
        truncateSync(dirs.log, 0);
    } catch (error) {
      this.deps.runs.applyRemote(sync.runId, remote, []);
      throw error;
    }
    const run = this.deps.runs.applyRemote(sync.runId, remote, events);
    const logDone = await this.pull(c, sync.runId, "log", dirs.log);
    const metricsDone = await this.pull(c, sync.runId, "metrics", dirs.metrics);
    if (isTerminal(remote.state) && remote.cleanup === "done" && logDone && metricsDone) {
      const output = run.spec.solveInputs
        ? await retainSolveOutput(c, run.id, dirs.output)
        : undefined;
      this.deps.runs.completeRemoteSync(sync.runId, output);
    }
  }

  /** Append a bounded pass; true only when caught up to the worker's reported file size. */
  private async pull(
    c: NodeClient,
    id: string,
    kind: "log" | "metrics",
    file: string,
  ): Promise<boolean> {
    let offset = existsSync(file) ? statSync(file).size : 0;
    for (let i = 0; i < MAX_CHUNKS_PER_PASS; i++) {
      const r = await c.raw(id, kind, offset, MAX_RAW_CHUNK);
      if (!r) return false;
      // Missing files (including legacy zero-size replies) must not erase retained evidence.
      if (r.exists === false || (r.size === 0 && r.exists === undefined)) return true;
      if (r.size < offset) {
        truncateSync(file, 0);
        offset = 0;
        continue;
      }
      if (r.data.length > 0) {
        appendFileSync(file, r.data);
        offset += r.data.length;
      }
      if (offset >= r.size) return true;
      if (r.data.length === 0) return false;
    }
    return false;
  }

  // ---- records kept on the worker ----

  private runClient(run: Run): NodeClient {
    const entry = this.registry.get(run.node);
    if (!entry) throw new NodeError(`node ${run.node} is not registered`, 404);
    return this.client(entry);
  }

  artifacts(run: Run, path?: string) {
    return this.runClient(run).artifacts(run.id, path);
  }

  trajectory(run: Run, rebuild = false, source?: AtifSource) {
    return this.runClient(run).trajectory(run.id, rebuild, source);
  }
  trajectoryFile(run: Run, rel: string) {
    return this.runClient(run).trajectoryFile(run.id, rel);
  }

  file(run: Run, rel: string): Promise<Response> {
    return this.runClient(run).file(run.id, rel);
  }
}
