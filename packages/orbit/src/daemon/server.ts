import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import { type ServerType, serve } from "@hono/node-server";
import { AuthStore } from "../auth/index.ts";
import { BenchmarkRegistry } from "../bench/library/registry.ts";
import { BenchService } from "../bench/service.ts";
import { type ClusterDeps, ClusterService } from "../cluster/service.ts";
import {
  checkInactiveEndpoint,
  removeDaemonInfo,
  trimDaemonLog,
  writeDaemonInfo,
} from "../config/daemon-info.ts";
import {
  bindDataDirectory,
  bindStateHome,
  checkDataRoot,
  checkedRecordDirectory,
  checkNewHistory,
  dataDirectoryIssue,
  dataStartupError,
  ensureDataDirectory,
  type OrbitPaths,
  physicalPath,
  stateDirectoryIssue,
  stateWriteIssue,
  tightenPrivateState,
} from "../config/paths.ts";
import {
  loadSampling,
  readSampling,
  type SamplingConfig,
  samplingFile,
} from "../config/sampling.ts";
import {
  API_PREFIX,
  isTerminal,
  type NodeProfile,
  type NodeResources,
} from "../contracts/index.ts";
import { FeishuBots } from "../feishu/index.ts";
import { AgentRegistry } from "../harness/registry.ts";
import { DaemonStartupError } from "../lib/errors.ts";
import { acquireProcessLock } from "../lib/lock.ts";
import { packageLayout } from "../lib/package.ts";
import { Notifier, NotifyStore } from "../notify/index.ts";
import { readLog, readMetrics } from "../records/index.ts";
import { probeNode } from "../resources/probe.ts";
import { AUTH_TEST_GROUP, RunService } from "../runs/service.ts";
import { type StorageHistory, Store } from "../store/index.ts";
import { DatasetRegistry } from "../workspace/datasets.ts";
import { AgentVersionService } from "./agent-versions.ts";
import { createApp } from "./app.ts";

export interface StartedDaemon {
  url: string;
  token: string;
  server: ServerType;
  runs: RunService;
  cluster: ClusterService;
  stop(): Promise<void>;
}

export function findWebDir(moduleFile?: string): string | null {
  const { web } = packageLayout(moduleFile);
  try {
    if (!lstatSync(web).isDirectory() || !lstatSync(join(web, "assets")).isDirectory()) return null;
    const index = lstatSync(join(web, "index.html"));
    return index.isFile() && index.size ? web : null;
  } catch {
    // A damaged or unbuilt UI must not prevent the daemon from serving the CLI.
    return null;
  }
}

export interface DaemonOptions {
  port?: number;
  /** Identity of the home where the CLI acquired the startup lock. */
  expectedHome?: string;
  onMigration?: () => void;
  tickMs?: number;
  /** Resource sampling period of running runs (tests shorten it). */
  usageMs?: number;
  /**
   * Command running this orbit binary (default: detected), for the process-run docker shim and the
   * built-in bench adapters.
   */
  self?: string[];
  /** Explicit test transport for two in-process daemons. */
  link?: ClusterDeps["link"];
  /** Worker heartbeat and remote-run sync periods (tests shorten them). */
  heartbeatMs?: number;
  syncMs?: number;
  /** Resource probe (default: this machine); tests pin resources so results do not depend on the host. */
  probe?: () => Promise<NodeResources>;
}

/** `node [execArgv] <entry>` when this process is the orbit CLI (not e.g. a test runner). */
function detectSelf(): string[] | undefined {
  const entry = process.argv[1];
  if (!entry || !/^(bin\.ts|cli\.mjs|[a-f0-9]{64}-worker\.mjs|orbit)$/.test(basename(entry)))
    return undefined;
  return [process.execPath, ...process.execArgv, entry];
}

/** Start the daemon on 127.0.0.1: open the store, recover runs, serve the API, publish endpoint + token. */
export async function startDaemon(
  selected: OrbitPaths,
  opts: DaemonOptions = {},
): Promise<StartedDaemon> {
  checkDataRoot(selected, "start");
  const paths = bindStateHome(selected, opts.expectedHome);
  const blocked = stateWriteIssue(paths);
  if (blocked) throw new DaemonStartupError(blocked);
  const unlock = acquireProcessLock(paths.daemonLock);
  const release = () => {
    if (!stateDirectoryIssue(paths)) unlock();
  };
  let store: Store | undefined;
  try {
    checkInactiveEndpoint(paths);
    if (opts.expectedHome) trimDaemonLog(paths.daemonLog, process.stderr.fd);
    const file = samplingFile(paths.home);
    let sampling: SamplingConfig | null;
    try {
      sampling = readSampling(file, process.env.ORBIT_SAMPLING_FILE !== undefined);
    } catch (cause) {
      throw new DaemonStartupError(
        `Cannot read sampling settings at ${file}. Check access and run orbit config sampling.`,
        { cause },
      );
    }
    tightenPrivateState(paths, console.error, "state");
    const data = physicalPath(paths.data);
    const statePath = paths.home;
    const original = existsSync(paths.data) ? bindDataDirectory(paths) : undefined;
    const verifyStorage = () => {
      const issue = stateDirectoryIssue(paths) ?? (original && dataDirectoryIssue(original));
      if (issue) throw new DaemonStartupError(issue);
      try {
        if (
          realpathSync(selected.home) === statePath &&
          physicalPath(paths.data) === data &&
          (original || !lstatSync(paths.data, { throwIfNoEntry: false }))
        )
          return;
      } catch {
        // An inaccessible replacement must also abort an upgrade.
      }
      throw new DaemonStartupError(
        "The Orbit state or data directory changed during startup. Check ORBIT_HOME and the data disk mount before retrying.",
      );
    };
    let ownerPath = statePath;
    let changed = true;
    store = new Store(paths.db, {
      beforeCreate: () => checkNewHistory(paths),
      checkStorage: (previous, startingUpgrade) => {
        verifyStorage();
        const missing = checkStorageHistory(paths, data, previous);
        // Before the binding existed, a live resource belonged to the original lexical home.
        // Keep its label until cleanup. A copied database cannot assume another home's leases.
        if (previous.leased) {
          if (previous.statePath && previous.statePath !== statePath)
            throw new DaemonStartupError(
              `Active leases belong to ${previous.statePath}. Restore the original ORBIT_HOME before recovery.`,
            );
          ownerPath = previous.ownerPath ?? selected.home;
          if (!isAbsolute(ownerPath) || physicalPath(ownerPath) !== statePath)
            throw new DaemonStartupError(
              `Restore the original ORBIT_HOME link at ${ownerPath} before recovering active leases.`,
            );
        }
        changed =
          previous.path !== data ||
          previous.statePath !== statePath ||
          previous.ownerPath !== ownerPath;
        // Reserve only after validating the entire history. The pre-commit check is strict.
        for (const id of missing)
          mkdirSync(checkedRecordDirectory(original ?? paths, "bench", id), { mode: 0o700 });
        if (startingUpgrade) opts.onMigration?.();
      },
    });
    if (store.migrationBackup)
      console.error(`orbit: database upgraded; pre-migration backup at ${store.migrationBackup}`);
    verifyStorage();
    try {
      ensureDataDirectory(paths);
      if (realpathSync(paths.data) !== data) throw new Error("Data directory changed");
    } catch (cause) {
      throw dataStartupError(paths, cause);
    }
    const opened = original ?? bindDataDirectory(paths);
    tightenPrivateState(opened);
    return await startLockedDaemon(
      opened,
      opts,
      store,
      release,
      { data, statePath, ownerPath, changed },
      sampling ?? loadSampling(paths.home, true),
    );
  } catch (e) {
    store?.close();
    release();
    throw e;
  }
}

function checkStorageHistory(paths: OrbitPaths, data: string, previous: StorageHistory): string[] {
  if (!previous.runs && !previous.jobs && !previous.leased) return [];
  if (previous.path && previous.path !== data)
    throw new DaemonStartupError(
      `This Orbit database uses ${previous.path}, but the selected data directory is ${paths.data}. ` +
        "Restore the original path with ORBIT_DATA or orbit config data. Use a separate ORBIT_HOME for a new history.",
    );
  const invalid = (path: string): never => {
    throw new DaemonStartupError(
      `This Orbit database has existing records but ${path} is missing, linked or does not match them. ` +
        "Check the data disk mount and ORBIT_DATA before restarting.",
    );
  };
  const validId = (id: string) => id.length > 0 && basename(id) === id && id !== "." && id !== "..";
  const hasRun = (id: string) =>
    validId(id) &&
    lstatSync(join(paths.runs, id), { throwIfNoEntry: false })?.isDirectory() === true;
  if (!existsSync(paths.data)) invalid(paths.data);
  // A replacement mount can have the same path. Individual historical Runs may be missing.
  if (previous.runs && !lstatSync(paths.runs, { throwIfNoEntry: false })?.isDirectory())
    invalid(paths.runs);

  // Completed evaluations can outlive their staging directories.
  const bench = lstatSync(paths.bench, { throwIfNoEntry: false });
  if (previous.jobs && bench && !bench.isDirectory()) invalid(paths.bench);
  const missing: string[] = [];
  for (const id of previous.openJobIds) {
    const path = join(paths.bench, id);
    if (!validId(id)) invalid(path);
    const entry = lstatSync(path, { throwIfNoEntry: false });
    if (entry?.isDirectory()) continue;
    // Legacy Orbit always created bench/. Without Run history only the original flat layout
    // identifies the disk. Never replace an existing file or a dangling link.
    if (
      entry ||
      !bench ||
      (!previous.runs && data !== paths.home) ||
      !previous.canReserveStaging?.(id, hasRun)
    )
      invalid(path);
    missing.push(id);
  }
  if (!previous.runs) return missing;
  for (const id of previous.storageRunIds) if (hasRun(id)) return missing;
  return invalid(paths.runs);
}

async function startLockedDaemon(
  paths: OrbitPaths,
  opts: DaemonOptions,
  store: Store,
  release: () => void,
  binding: { data: string; statePath: string; ownerPath: string; changed: boolean },
  sampling: SamplingConfig,
): Promise<StartedDaemon> {
  const token = randomBytes(24).toString("hex");
  const auth = new AuthStore(paths.auth);
  const agents = new AgentRegistry(paths.agents, process.env, paths.agentVersions);
  const datasets = new DatasetRegistry(paths.datasets);
  const self = opts.self ?? detectSelf();
  const runs = new RunService({
    store,
    paths,
    ownerPath: binding.ownerPath,
    auth,
    agents,
    datasets,
    probe: opts.probe ?? (() => probeNode(paths.data, { node: paths.node, gpus: paths.gpus })),
    tickMs: opts.tickMs,
    sampling,
    usageMs: opts.usageMs,
    shim: self,
  });
  const cluster = new ClusterService({
    store,
    runs,
    datasets,
    profiles: () =>
      Promise.all(
        auth.list().map(async (p): Promise<NodeProfile> => {
          const def = agents.get(p.harness);
          return {
            name: p.name,
            harness: p.harness,
            // An Agent that installs in the run needs nothing from this node.
            cli: def ? def.install.kind !== "host" || Boolean(await agents.host(def)) : false,
          };
        }),
      ),
    files: { nodes: paths.nodes, bundles: paths.bundles },
    link: opts.link,
    heartbeatMs: opts.heartbeatMs,
    syncMs: opts.syncMs,
  });
  runs.setRemote(cluster);
  const agentVersions = new AgentVersionService({ agents, runs, paths, self: self ?? [] });
  const benchmarks = new BenchmarkRegistry(paths.benchmarks);
  const bench = new BenchService({
    agents,
    store,
    runs,
    registry: benchmarks,
    paths,
    auth,
    self,
    log: (msg) => console.error(`orbit ${msg}`),
  });
  let webUrl: string | undefined;
  const notifyStore = new NotifyStore(paths.notify);
  const notifier = new Notifier({
    store: notifyStore,
    groupRuns: (group) => store.finishedGroup(group),
    logTail: async (id) => {
      const run = runs.get(id);
      if (!run) return "";
      const bytes = 16 * 1024;
      const chunk = await readLog(
        runs.recordDirs(id, "root").log,
        -bytes,
        bytes,
        true,
        runs.redactor(run),
      );
      return chunk.text.trimEnd().split("\n").slice(-15).join("\n");
    },
    metrics: async (id) => {
      const run = runs.get(id);
      return readMetrics(runs.recordDirs(id, "orbit").metrics, {
        live:
          run !== null &&
          (!isTerminal(run.state) || run.cleanup === "pending" || run.recordSync === "pending"),
      });
    },
    log: (msg) => console.error(`orbit ${msg}`),
    webUrl: () => webUrl,
  });
  // Bots answer through the daemon's own API (in process, no socket), like any other client.
  let app: ReturnType<typeof createApp> | undefined;
  const feishu = new FeishuBots({
    store: notifyStore,
    api: async <T>(path: string): Promise<T> => {
      if (!app) throw new Error("daemon is starting");
      const res = await app.request(`${API_PREFIX}${path}`, {
        headers: { authorization: `Bearer ${token}` },
      });
      const body = (await res.json()) as T & { error?: string };
      if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
      return body;
    },
    feishu: (t) => notifier.feishu(t),
    log: (msg) => console.error(`orbit ${msg}`),
  });
  runs.on("change", ({ run, event }) => {
    // The terminal event is saved once, before cleanup; auth checks stay quiet, and runs sent here
    // by a primary notify there.
    if (
      event?.kind !== run.state ||
      !isTerminal(run.state) ||
      run.spec.group === AUTH_TEST_GROUP ||
      run.origin
    )
      return;
    void notifier
      .onTerminal(run)
      .catch(() => console.error("orbit: could not prepare Run notification"));
  });
  app = createApp(
    {
      token,
      startedAt: new Date().toISOString(),
      runs,
      auth,
      agents,
      agentVersions,
      notifyStore,
      notifier,
      feishu,
      bench,
      benchmarks,
      cluster,
      datasets,
      store,
      paths,
      webDir: findWebDir(),
    },
    cluster.workerApp(),
  );

  const listen = (port: number) =>
    new Promise<ServerType>((resolve, reject) => {
      const s = serve({ fetch: app.fetch, hostname: "127.0.0.1", port }, () => resolve(s));
      s.once("error", reject);
    });
  const wanted = opts.port ?? paths.port;
  const server = await listen(wanted).catch((e: NodeJS.ErrnoException) => {
    // Another user's daemon on the default port: take any free one. Clients find the daemon
    // through daemon.json, never by the port.
    if (e.code !== "EADDRINUSE" || opts.port !== undefined || paths.portSet) throw e;
    console.error(`orbit: port ${wanted} is in use (another user's daemon?); using a free port`);
    return listen(0);
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : (opts.port ?? paths.port);
  const url = `http://127.0.0.1:${port}`;
  webUrl = url;
  // Stop accepting requests first. A read-only state directory must not keep the daemon alive.
  const services = new AsyncDisposableStack();
  if (opts.expectedHome) {
    const timer = setInterval(
      () => trimDaemonLog(paths.daemonLog, process.stderr.fd),
      300_000,
    ).unref();
    services.defer(() => clearInterval(timer));
  }
  services.defer(() => agents.stop());
  services.defer(() => runs.stop());
  services.defer(() => cluster.stop());
  services.defer(() => bench.stop());
  services.defer(() => feishu.stop());
  services.defer(
    () =>
      new Promise<void>((done) => {
        server.close(() => done());
        if ("closeAllConnections" in server) server.closeAllConnections();
      }),
  );
  try {
    // Persist ownership before recovery can start, cancel or adopt any resource.
    if (binding.changed)
      store.recordStorageRoot(binding.data, binding.statePath, binding.ownerPath);
    await bench.enforceCalibrationBudgets();
    await runs.start();
    await cluster.start();
    bench.start();
    void feishu.sync();
    const issue = stateDirectoryIssue(paths);
    if (issue) throw new DaemonStartupError(issue);
    writeDaemonInfo(paths, { url, token, pid: process.pid });
  } catch (e) {
    await services.disposeAsync();
    if (!stateDirectoryIssue(paths)) removeDaemonInfo(paths, process.pid, token);
    throw e;
  }

  let stopping: Promise<void> | undefined;
  const shutdown = async () => {
    await services.disposeAsync();
    try {
      if (store.db.isOpen) store.close();
      if (!stateDirectoryIssue(paths)) removeDaemonInfo(paths, process.pid, token);
      release();
    } catch (cause) {
      // The host can restore access and retry without stopping the same services twice.
      stopping = undefined;
      throw new Error(
        `Orbit stopped serving but could not finish closing ORBIT_HOME at ${paths.home}. Restore access and retry.`,
        { cause },
      );
    }
  };
  const stop = () => (stopping ??= shutdown());
  return { url, token, server, runs, cluster, stop };
}
