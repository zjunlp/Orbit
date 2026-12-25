import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, hostname } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { DoctorCheck } from "../contracts/index.ts";
import { waitProcessLock } from "../lib/lock.ts";
import { writePrivateJson } from "../lib/private-json.ts";

export const DEFAULT_PORT = 7717;

/** One inventory for locating existing installations and reporting the managed directories. */
export function dataDirectories(data: string) {
  return {
    runs: join(data, "runs"),
    bench: join(data, "bench"),
    bundles: join(data, "cache", "bundles"),
    downloads: join(data, "datasets"),
    preparations: join(data, "bench-resources"),
    agentVersions: join(data, "agent-versions"),
  };
}

export function hasDataDirectories(root: string): boolean {
  return Object.values(dataDirectories(root)).some((path) => {
    try {
      const st = lstatSync(path, { throwIfNoEntry: false });
      // A dangling mount link can still represent an existing installation.
      return st?.isDirectory() || st?.isSymbolicLink();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOTDIR") return false;
      throw error;
    }
  });
}

export interface OrbitPaths extends ReturnType<typeof dataDirectories> {
  /** Small state: database, profiles, daemon endpoint, config (`ORBIT_HOME`, default `~/.orbit`). */
  home: string;
  /**
   * Large data: run directories, bench staging and code bundles (`ORBIT_DATA`, else `dataDir` in
   * `<home>/config.json`, else `home/data` for new installations).
   */
  data: string;
  /** Where `data` came from. */
  dataSource: "env" | "config" | "default" | "legacy";
  /** `<home>/config.json`: `{ dataDir? }`. */
  config: string;
  /** This node's name in a cluster (`ORBIT_NODE`, default: the hostname). */
  node: string;
  /** GPUs this daemon manages, by index or UUID (`ORBIT_GPUS`, comma-separated); null means all. */
  gpus: string[] | null;
  /** Daemon port on 127.0.0.1 (`ORBIT_PORT`, default 7717). */
  port: number;
  /** True when `ORBIT_PORT` chose the port: then a busy port is an error instead of a fallback. */
  portSet: boolean;
  /** JSON `{ url, token, pid }` written by the running daemon (0600). */
  daemonFile: string;
  daemonLog: string;
  db: string;
  /** Auth profiles with their secrets (0600, daemon-owned). */
  auth: string;
  /** Notification targets (0600). */
  notify: string;
  /** User Agent definitions (agents.json, 0600); built-ins live in the package. */
  agents: string;
  /** Short-lived private files such as `docker run --env-file` inputs (0700). */
  tmp: string;
  /** Registered benchmarks (benchmarks.json). */
  benchmarks: string;
  /** Named datasets / weights: name -> path on this node (datasets.json). */
  datasets: string;
  /** SSH host registrations (0600). */
  nodes: string;
  /** Retired listener config, still protected on upgrades (0600). */
  cluster: string;
}

export interface OrbitConfig {
  /** Absolute path of the data directory. */
  dataDir?: string;
  /** Local Docker Runs holding leases, including startup and unconfirmed cleanup. */
  maxConcurrentDockerRuns?: number;
}

export function readConfig(file: string): OrbitConfig {
  let v: unknown;
  try {
    v = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    if (error instanceof SyntaxError) throw new Error(`${file} is not valid JSON`);
    throw error;
  }
  if (!v || typeof v !== "object" || Array.isArray(v))
    throw new Error(`${file}: expected a JSON object`);
  const { dataDir, maxConcurrentDockerRuns } = v as OrbitConfig;
  if (dataDir !== undefined && (typeof dataDir !== "string" || !isAbsolute(dataDir)))
    throw new Error(`${file}: dataDir must be an absolute path`);
  if (
    maxConcurrentDockerRuns !== undefined &&
    (!Number.isSafeInteger(maxConcurrentDockerRuns) || maxConcurrentDockerRuns < 1)
  )
    throw new Error(`${file}: maxConcurrentDockerRuns must be a positive safe integer`);
  // Keep settings from newer versions when changing a single key.
  return v as OrbitConfig;
}

export function writeConfig(file: string, c: OrbitConfig): void {
  if (lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink())
    throw new Error(`${file}: edit the linked configuration at its source`);
  writePrivateJson(file, c);
}

export function updateConfig(paths: OrbitPaths, change: (config: OrbitConfig) => void): void {
  mkdirSync(paths.home, { recursive: true, mode: 0o700 });
  const unlock = waitProcessLock(`${paths.config}.lock`, 3000);
  try {
    const config = readConfig(paths.config);
    change(config);
    writeConfig(paths.config, config);
  } finally {
    unlock();
  }
}

export function orbitPaths(env: NodeJS.ProcessEnv = process.env): OrbitPaths {
  const home = env.ORBIT_HOME ? resolve(env.ORBIT_HOME) : join(homedir(), ".orbit");
  const config = join(home, "config.json");
  if (env.ORBIT_DATA && !isAbsolute(env.ORBIT_DATA))
    throw new Error("ORBIT_DATA must be an absolute path");
  const configured = readConfig(config).dataDir;
  const explicit = env.ORBIT_DATA || configured;
  const legacy = !explicit && hasDataDirectories(home);
  const data = explicit || (legacy ? home : join(home, "data"));
  const dataSource = env.ORBIT_DATA ? "env" : configured ? "config" : legacy ? "legacy" : "default";
  const gpus = (env.ORBIT_GPUS ?? "")
    .split(",")
    .map((g) => g.trim())
    .filter(Boolean);
  return {
    home,
    data,
    dataSource,
    config,
    node: env.ORBIT_NODE || hostname(),
    gpus: gpus.length > 0 ? gpus : null,
    port: Number(env.ORBIT_PORT) || DEFAULT_PORT,
    portSet: Boolean(Number(env.ORBIT_PORT)),
    daemonFile: join(home, "daemon.json"),
    daemonLog: join(home, "daemon.log"),
    db: join(home, "orbit.db"),
    ...dataDirectories(data),
    auth: join(home, "auth.json"),
    notify: join(home, "notify.json"),
    agents: join(home, "agents.json"),
    tmp: join(home, "tmp"),
    benchmarks: join(home, "benchmarks.json"),
    datasets: join(home, "datasets.json"),
    nodes: join(home, "nodes.json"),
    cluster: join(home, "cluster.json"),
  };
}

export function checkDataRoot(paths: OrbitPaths): void {
  if (paths.dataSource === "legacy" && hasDataDirectories(join(paths.home, "data")))
    throw new Error(
      `Orbit data exists in both ${paths.home} and ${join(paths.home, "data")}. Choose the existing root with ORBIT_DATA or orbit config data <dir>.`,
    );
}

/** Only the two roots are needed at daemon startup for state and disk probes. */
export function ensureHome(paths: OrbitPaths): void {
  checkDataRoot(paths);
  mkdirSync(paths.home, { recursive: true, mode: 0o700 });
  if (paths.dataSource === "default") ensurePrivateDir(paths.data);
  else mkdirSync(paths.data, { recursive: true, mode: 0o700 });
}

export function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  if (!st.isDirectory() || st.uid !== process.getuid?.())
    throw new Error(`${dir}: expected a private directory owned by the current user`);
}

function privatePaths(paths: OrbitPaths): { path: string; mode: number }[] {
  return [
    ...[
      paths.home,
      ...(paths.dataSource === "default" ? [paths.data] : []),
      paths.runs,
      dirname(paths.bundles),
      paths.bundles,
      paths.bench,
      paths.tmp,
    ].map((path) => ({ path, mode: 0o700 })),
    ...[
      paths.db,
      `${paths.db}-wal`,
      `${paths.db}-shm`,
      paths.config,
      paths.agents,
      join(paths.home, "sampling.json"),
      paths.auth,
      paths.notify,
      paths.nodes,
      paths.cluster,
      paths.datasets,
      paths.benchmarks,
      join(paths.home, "policies.json"),
      paths.daemonFile,
      paths.daemonLog,
      join(paths.home, "daemon.lock"),
    ].map((path) => ({ path, mode: 0o600 })),
  ];
}

class UnsafePrivatePath extends Error {}

/** Trust an owned home symlink, but never traverse a symlink inside Orbit's state roots. */
function privateTarget(paths: OrbitPaths, path: string): string {
  const home = resolve(paths.home);
  const withinHome = relative(home, resolve(path));
  const inHome = withinHome === "" || (!withinHome.startsWith("../") && withinHome !== "..");
  let root = inHome ? home : resolve(paths.data);
  const suffix = relative(root, resolve(path));
  const st = lstatSync(root);
  if (st.isSymbolicLink()) {
    if (!inHome || st.uid !== process.getuid?.())
      throw new UnsafePrivatePath(`${root}: symlink or owned by another user`);
    root = realpathSync(root);
    const target = lstatSync(root);
    if (!target.isDirectory() || target.uid !== process.getuid?.())
      throw new UnsafePrivatePath(`${root}: not an owned directory`);
  }
  let parent = root;
  for (const part of suffix.split("/").filter(Boolean).slice(0, -1)) {
    parent = join(parent, part);
    if (lstatSync(parent).isSymbolicLink())
      throw new UnsafePrivatePath(`${parent}: symlink below the state root`);
  }
  return join(root, suffix);
}

/** Only Orbit's own top-level state paths, never the contents of runs or a shared data root. */
export function tightenPrivateState(paths: OrbitPaths, log = console.error): void {
  for (const { path, mode } of privatePaths(paths)) {
    try {
      const target = privateTarget(paths, path);
      const st = lstatSync(target);
      if (st.isSymbolicLink() || st.uid !== process.getuid?.()) {
        log(
          `orbit permissions: skipped ${path} (symlink or owned by another user); run orbit doctor`,
        );
        continue;
      }
      const before = st.mode & 0o7777;
      if (before === mode) continue;
      const fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const opened = fstatSync(fd);
        if (opened.uid !== st.uid || opened.ino !== st.ino || opened.dev !== st.dev) {
          log(`orbit permissions: skipped ${path} (changed while checking); run orbit doctor`);
          continue;
        }
        fchmodSync(fd, mode);
      } finally {
        closeSync(fd);
      }
      log(`orbit permissions: ${path} ${before.toString(8)} -> ${mode.toString(8)}`);
    } catch (e) {
      if (e instanceof UnsafePrivatePath) {
        log(`orbit permissions: skipped ${path} (${e.message}); run orbit doctor`);
        continue;
      }
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "ENOENT") continue;
      if (code !== "EPERM" && code !== "EACCES" && code !== "ELOOP") throw e;
      log(`orbit permissions: cannot tighten ${path} (${code}); run orbit doctor`);
    }
  }
}

export function privateStateCheck(paths: OrbitPaths): DoctorCheck {
  const warnings: string[] = [];
  for (const { path, mode } of privatePaths(paths)) {
    try {
      const st = lstatSync(privateTarget(paths, path));
      if (st.isSymbolicLink() || st.uid !== process.getuid?.())
        warnings.push(`${path}: symlink or owned by another user`);
      else if ((st.mode & 0o7777) !== mode)
        warnings.push(
          `${path}: mode ${(st.mode & 0o7777).toString(8)}, expected ${mode.toString(8)}`,
        );
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT")
        warnings.push(`${path}: ${(e as Error).message}`);
    }
  }
  return {
    name: "private state",
    ok: true,
    warn: warnings.length > 0,
    detail: warnings.join("; ") || "Orbit directories are 0700; private state files are 0600",
  };
}

export interface RunDirs {
  root: string;
  /** Code snapshot, mounted at /workspace. */
  workspace: string;
  /** Mounted at /orbit; holds output/ and metrics.jsonl. */
  orbit: string;
  output: string;
  metrics: string;
  log: string;
  diff: string;
  /** Agent CLI homes (`CODEX_HOME`, `CLAUDE_CONFIG_DIR`) under /orbit/agent; kept with the run. */
  agent: string;
}

/** The Agent home of a run, from its output directory (both under `<run>/orbit/`). */
export function runAgentDir(output: string): string {
  return join(dirname(output), "agent");
}

export function runDirs(paths: OrbitPaths, runId: string): RunDirs {
  const root = join(paths.runs, runId);
  const orbit = join(root, "orbit");
  const output = join(orbit, "output");
  return {
    root,
    workspace: join(root, "workspace"),
    orbit,
    output,
    metrics: join(orbit, "metrics.jsonl"),
    log: join(root, "log.txt"),
    diff: join(root, "code.diff"),
    agent: runAgentDir(output),
  };
}

/** Protect the parent on shared disks, retaining the mount permissions inside each Run. */
export function createRunDirs(paths: OrbitPaths, id: string): RunDirs {
  ensurePrivateDir(paths.runs);
  const dirs = runDirs(paths, id);
  mkdirSync(dirs.output, { recursive: true });
  writeFileSync(dirs.metrics, "");
  writeFileSync(dirs.log, "");
  return dirs;
}

/** Whether a directory is on the same filesystem as `/` (where a full disk takes the system down). */
export function onSystemDisk(dir: string): boolean {
  try {
    return statSync(dir).dev === statSync("/").dev;
  } catch {
    return false;
  }
}
