import {
  accessSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  opendirSync,
  openSync,
  realpathSync,
  rmdirSync,
  rmSync,
  type Stats,
  statSync,
} from "node:fs";
import { homedir, hostname } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { setImmediate } from "node:timers/promises";
import type { DoctorCheck } from "../contracts/index.ts";
import { DaemonStartupError, StorageUnavailable, UserError } from "../lib/errors.ts";
import { isGeneratedId } from "../lib/ids.ts";
import { waitProcessLock } from "../lib/lock.ts";
import { writePrivateJson } from "../lib/private-json.ts";
import {
  directoryIdentity,
  emptyPinnedDirectory,
  ensurePrivateDir,
  pinDirectory,
  readUtf8Record,
  validAbsolutePath,
} from "../lib/safe-fs.ts";

export const DEFAULT_PORT = 7717;

export function parsePort(value: string, name = "--port"): number {
  if (!/^\d+$/.test(value) || Number(value) > 65535)
    throw new Error(`${name} must be an integer from 0 to 65535`);
  return Number(value);
}

/** One inventory for locating existing installations and reporting the managed directories. */
export function dataDirectories(data: string) {
  return {
    runs: join(data, "runs"),
    bench: join(data, "bench"),
    bundles: join(data, "cache", "bundles"),
    manifestTasks: join(data, "cache", "manifest-tasks"),
    downloads: join(data, "datasets"),
    preparations: join(data, "bench-resources"),
    agentVersions: join(data, "agent-versions"),
  };
}

export function hasDataDirectories(root: string): boolean {
  const paths = dataDirectories(root);
  return Object.values(paths).some((path) => {
    // Regenerable task listings never determine which disk owns a Run history.
    if (path === paths.manifestTasks) return false;
    try {
      if (
        path === paths.bundles &&
        !lstatSync(dirname(path), { throwIfNoEntry: false })?.isDirectory()
      )
        return false;
      const st = lstatSync(path, { throwIfNoEntry: false });
      // A dangling mount link can still represent an existing installation.
      return st?.isDirectory() || st?.isSymbolicLink();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOTDIR") return false;
      throw error;
    }
  });
}

/** Discovery and shutdown must keep working even when the next startup config is invalid. */
export function daemonPaths(env: NodeJS.ProcessEnv = process.env) {
  // Reinterpreting a previously literal path here could silently select a different database.
  if (env.ORBIT_HOME === "~" || env.ORBIT_HOME?.startsWith("~/"))
    throw new Error(
      'ORBIT_HOME contains an unexpanded ~. Use "$HOME/..." or prefix a literal directory with "./".',
    );
  const root = env.ORBIT_HOME || (env.HOME ?? homedir());
  if (!env.ORBIT_HOME && !validAbsolutePath(root))
    throw new Error("HOME must be an absolute path. Set ORBIT_HOME to a dedicated directory.");
  const home = env.ORBIT_HOME
    ? resolveStoragePath(root, "ORBIT_HOME")
    : join(resolveStoragePath(root, "HOME"), ".orbit");
  return {
    home,
    daemonFile: join(home, "daemon.json"),
    daemonLog: join(home, "daemon.log"),
    daemonLock: join(home, "daemon.lock"),
    spawnLock: join(home, "daemon.spawn.lock"),
  };
}

export type DaemonPaths = ReturnType<typeof daemonPaths>;

export interface OrbitPaths extends ReturnType<typeof dataDirectories>, DaemonPaths {
  /**
   * Large data: run directories, bench staging and code bundles (`ORBIT_DATA`, else `dataDir` in
   * `<home>/config.json`, else `home/data` for new installations).
   */
  data: string;
  /** Set only on the running daemon's copy. Never persisted across restarts. */
  openedHome?: string;
  openedTmp?: string;
  openedData?: { data: string; runs?: string; bench?: string };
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
    const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      if (!fstatSync(fd).isFile()) throw new Error(`${file}: expected a regular file`);
      v = JSON.parse(readUtf8Record(fd, file));
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      if (lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink())
        throw new Error(`${file}: linked configuration is missing`);
      return {};
    }
    if (error instanceof SyntaxError) throw new Error(`${file} is not valid JSON`);
    throw error;
  }
  if (!v || typeof v !== "object" || Array.isArray(v))
    throw new Error(`${file}: expected a JSON object`);
  const { dataDir, maxConcurrentDockerRuns } = v as OrbitConfig;
  if (dataDir !== undefined && (typeof dataDir !== "string" || !validAbsolutePath(dataDir)))
    throw new Error(`${file}: dataDir must be a valid absolute path without NUL characters`);
  if (
    maxConcurrentDockerRuns !== undefined &&
    (!Number.isSafeInteger(maxConcurrentDockerRuns) || maxConcurrentDockerRuns < 1)
  )
    throw new Error(`${file}: maxConcurrentDockerRuns must be a positive safe integer`);
  // Keep settings from newer versions when changing a single key.
  return v as OrbitConfig;
}

function checkConfigTarget(file: string): void {
  if (lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink())
    throw new Error(`${file}: edit the linked configuration at its source`);
}

export function writeConfig(file: string, c: OrbitConfig, beforeRename?: () => void): void {
  checkConfigTarget(file);
  writePrivateJson(file, c, 2, beforeRename);
}

export function updateConfig(
  paths: OrbitPaths,
  change: (config: OrbitConfig) => void,
  prepare?: () => void,
): void {
  const saved = paths.dataSource === "env" ? readConfig(paths.config).dataDir : undefined;
  checkConfigHome(paths, saved);
  const home = ensureStateHome(paths);
  const blocked = stateWriteIssue(paths);
  if (blocked) throw new Error(blocked);
  // Keep the lock, config and unlock in one directory even if its name is replaced.
  const fd = openSync(home, constants.O_DIRECTORY | constants.O_RDONLY | constants.O_NOFOLLOW);
  const pinned = `/proc/self/fd/${fd}`;
  const file = stateFiles(pinned).config;
  try {
    using scope = new DisposableStack();
    scope.defer(() => closeSync(fd));
    const original = directoryIdentity(pinned, true);
    const verify = () => {
      if (!original || directoryIdentity(paths.home, true) !== original)
        throw new Error("ORBIT_HOME changed while updating configuration. Retry.");
    };
    scope.defer(waitProcessLock(`${file}.lock`, 3000));
    verify();
    checkConfigTarget(file);
    const config = readConfig(file);
    checkConfigHome(paths, config.dataDir);
    const previous = JSON.stringify(config);
    change(config);
    const ready = () => {
      verify();
      prepare?.();
    };
    if (JSON.stringify(config) === previous) {
      const st = lstatSync(file, { throwIfNoEntry: false });
      if (
        !st ||
        (st.isFile() &&
          st.nlink === 1 &&
          st.uid === process.getuid?.() &&
          (st.mode & 0o7777) === 0o600)
      ) {
        ready();
        return;
      }
    }
    writeConfig(file, config, ready);
  } catch (error) {
    if (error instanceof Error && error.message.includes(file))
      error.message = error.message.replaceAll(file, () => paths.config);
    throw error;
  }
}

function stateFiles(home: string) {
  return {
    config: join(home, "config.json"),
    db: join(home, "orbit.db"),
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

/** Check new selections before resolve() folds link/.. into the link's lexical parent. */
export function resolveStoragePath(
  value: string,
  source: "config data" | "ORBIT_DATA" | "ORBIT_HOME" | "HOME",
): string {
  if (!value) throw new Error(`${source} requires a path`);
  if (!value.isWellFormed() || value.includes("\0"))
    throw new Error(`${source} contains an invalid path`);
  for (const step of value.matchAll(/\/\.\.(?=\/|$)/g)) {
    const child = resolve(value.slice(0, step.index + 1));
    if (
      lstatSync(child, { throwIfNoEntry: false })?.isSymbolicLink() &&
      directoryIdentity(`${child}/..`, true) !== directoryIdentity(dirname(child), true)
    )
      throw new Error(
        `${source} crosses a symbolic link with "..". Use the intended directory's absolute path. For an existing installation, keep the original location.`,
      );
  }
  return resolve(value);
}

export function orbitPaths(env: NodeJS.ProcessEnv = process.env): OrbitPaths {
  const daemon = daemonPaths(env);
  const { home } = daemon;
  const files = stateFiles(home);
  if (env.ORBIT_DATA && !validAbsolutePath(env.ORBIT_DATA))
    throw new Error("ORBIT_DATA must be an absolute path");
  const configured = readConfig(files.config).dataDir;
  const explicit = env.ORBIT_DATA
    ? resolveStoragePath(env.ORBIT_DATA, "ORBIT_DATA")
    : configured && resolve(configured);
  const legacy = !explicit && hasDataDirectories(home);
  const data = explicit ?? (legacy ? home : join(home, "data"));
  const dataSource = env.ORBIT_DATA ? "env" : configured ? "config" : legacy ? "legacy" : "default";
  const gpus = (env.ORBIT_GPUS ?? "")
    .split(",")
    .map((g) => g.trim())
    .filter(Boolean);
  return {
    ...daemon,
    data,
    dataSource,
    ...files,
    node: env.ORBIT_NODE || hostname(),
    gpus: gpus.length > 0 ? gpus : null,
    port: env.ORBIT_PORT ? parsePort(env.ORBIT_PORT, "ORBIT_PORT") : DEFAULT_PORT,
    portSet: Boolean(env.ORBIT_PORT),
    ...dataDirectories(data),
  };
}

/** Resolve links even when only part of a requested directory exists. */
export function physicalPath(path: string): string {
  let parent = path;
  for (;;) {
    try {
      return join(realpathSync(parent), relative(parent, path));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if ((code !== "ENOENT" && code !== "ENOTDIR") || parent === dirname(parent)) throw error;
      parent = dirname(parent);
    }
  }
}

// Run, Job and installed Agent directories may be removed as complete trees.
function checkTree(base: string, path: string, setting: string): void {
  const child = relative(base, path).split(sep)[0];
  if (child === "runs" || child === "bench" || child === "agent-versions")
    throw new Error(
      `${join(base, child)} is reserved for Orbit-managed files. Choose a separate ${setting}.`,
    );
}

function checkPreviousRoots(roots: Set<string>, target: string, physical: string, setting: string) {
  for (const root of roots) {
    if (root === target) continue;
    checkTree(root, target, setting);
    try {
      checkTree(physicalPath(root), physical, setting);
    } catch (error) {
      // The target was resolved separately. An old disk may no longer be accessible.
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EACCES" && code !== "EPERM") throw error;
    }
  }
}

function checkConfigHome(paths: OrbitPaths, saved?: string): void {
  const roots = new Set([paths.data]);
  if (saved) roots.add(resolve(saved));
  checkPreviousRoots(roots, paths.home, physicalPath(paths.home), "ORBIT_HOME");
}

function checkManagedLocation(
  paths: OrbitPaths,
  target: string,
  physical: string,
  setting: string,
  saved?: string,
) {
  const reserved = [
    ...privateFiles(paths),
    paths.spawnLock,
    `${paths.config}.lock`,
    paths.tmp,
    `${paths.db}.backups`,
  ];
  for (const [home, data] of [
    [paths.home, target],
    [physicalPath(paths.home), physical],
  ] as const) {
    if (data === dirname(data))
      throw new Error(`choose a dedicated ${setting} below the filesystem root`);
    checkTree(data, home, "ORBIT_HOME");
    const first = relative(home, data).split(sep)[0];
    if (first && reserved.includes(join(paths.home, first)))
      throw new Error(
        `${join(paths.home, first)} is reserved for Orbit state. Choose another ${setting}.`,
      );
  }
  const roots = new Set([paths.home, join(paths.home, "data"), paths.data]);
  if (saved) roots.add(resolve(saved));
  checkPreviousRoots(roots, target, physical, setting);
}

/** Downloads need a dedicated destination. Allow arbitrary siblings on a shared data disk. */
export function checkDownloadDirectory(
  paths: OrbitPaths,
  target: string,
  kind: "downloads" | "preparations",
): string {
  const physical = physicalPath(target);
  try {
    const saved = paths.dataSource === "env" ? readConfig(paths.config).dataDir : undefined;
    checkManagedLocation(paths, target, physical, "download directory", saved);
  } catch (error) {
    throw new UserError((error as Error).message);
  }
  const active = physicalPath(paths.data);
  for (const [home, data, directory] of [
    [paths.home, paths.data, target],
    [physicalPath(paths.home), active, physical],
  ] as const) {
    // Keep the alternate layout empty without overriding an explicit nested ORBIT_DATA.
    for (const root of new Set([data, home, join(home, "data")])) {
      if (data.startsWith(`${root}${sep}`) && directory.startsWith(`${data}${sep}`)) continue;
      const trees = dataDirectories(root);
      const other = kind === "downloads" ? trees.preparations : trees.downloads;
      if (
        [root, dirname(trees.bundles), trees[kind], other].includes(directory) ||
        directory.startsWith(`${other}${sep}`) ||
        [trees.bundles, trees.manifestTasks].some(
          (cache) => directory === cache || directory.startsWith(`${cache}${sep}`),
        ) ||
        (directory.startsWith(`${trees[kind]}${sep}`) &&
          root !== data &&
          physicalPath(root) !== active)
      )
        throw new UserError(
          `${directory} is reserved for Orbit. Choose a separate download directory.`,
        );
    }
  }
  return physical;
}

/** Validate without creating files. Return the nearest existing directory for access checks. */
export function checkDataDirectory(paths: OrbitPaths, directory: string, saved?: string): string {
  const target = resolve(directory);
  checkManagedLocation(paths, target, physicalPath(target), "data directory", saved);
  for (let parent = target; ; parent = dirname(parent)) {
    try {
      const st = lstatSync(parent, { throwIfNoEntry: false });
      if (!st) continue;
      if (
        st.isDirectory() ||
        (st.isSymbolicLink() && statSync(parent, { throwIfNoEntry: false })?.isDirectory())
      ) {
        // Check the proposed root before saving a setting or starting a database upgrade.
        if (parent === target) {
          const { runs, bench } = dataDirectories(target);
          directoryIdentity(runs);
          directoryIdentity(bench);
        }
        return parent;
      }
      throw new Error(`${parent} is not a directory. Choose a data directory or check its mount.`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOTDIR") throw error;
    }
  }
}

export function dataStartupError(paths: OrbitPaths, cause: unknown): DaemonStartupError {
  return new DaemonStartupError(
    `Cannot prepare the data directory at ${paths.data}. Check directory permissions and the data disk mount before retrying.`,
    { cause },
  );
}

export function checkDataRoot(paths: OrbitPaths, mode: "inspect" | "start" = "inspect"): void {
  const saved = paths.dataSource === "env" ? readConfig(paths.config).dataDir : undefined;
  if (saved) checkConfigHome(paths, saved);
  const parent = checkDataDirectory(paths, paths.data, saved);
  // Existing data can be read-only. The home has its own write check and diagnostic.
  if (mode === "start" && parent !== paths.data && parent !== paths.home) {
    try {
      accessSync(parent, constants.W_OK | constants.X_OK);
    } catch (cause) {
      throw dataStartupError(paths, cause);
    }
  }
  if (
    paths.dataSource === "default" &&
    lstatSync(paths.data, { throwIfNoEntry: false })?.isSymbolicLink()
  )
    throw new Error(`${paths.data}: expected a private directory, not a symbolic link`);
  if (paths.dataSource === "legacy" && hasDataDirectories(join(paths.home, "data")))
    throw new Error(
      `Orbit data exists in both ${paths.home} and ${join(paths.home, "data")}. Choose the existing root with ORBIT_DATA or orbit config data <dir>.`,
    );
}

export function ensureStateHome(paths: DaemonPaths, create = true): string {
  if (create) mkdirSync(paths.home, { recursive: true, mode: 0o700 });
  const home = lstatSync(paths.home);
  const real = realpathSync(paths.home);
  if (real === dirname(real))
    throw new Error("choose a dedicated Orbit home below the filesystem root");
  const target = home.isSymbolicLink() ? lstatSync(real) : home;
  if (!target.isDirectory() || [home, target].some((s) => s.uid !== process.getuid?.()))
    throw new Error(`${paths.home}: Orbit home must be a directory owned by the current user`);
  return real;
}

/** Pin the home before taking the daemon lock. Independent data links must still be monitored. */
export function bindStateHome(paths: OrbitPaths, expectedHome?: string): OrbitPaths {
  const home = ensureStateHome(paths, !expectedHome);
  const openedHome = directoryIdentity(home);
  if (expectedHome && openedHome !== expectedHome)
    throw new DaemonStartupError("ORBIT_HOME changed during daemon startup. Retry.");
  if (!openedHome) throw new Error(`${home}: state directory is missing`);
  let openedTmp: string | undefined;
  try {
    openedTmp = directoryIdentity(join(home, "tmp"));
  } catch {
    // A broken temporary directory must not prevent recovery of unrelated Runs.
  }
  if (home === paths.home) return { ...paths, openedHome, openedTmp };
  const data =
    paths.data === paths.home || paths.data.startsWith(paths.home + sep)
      ? join(home, relative(paths.home, paths.data))
      : paths.data;
  return {
    ...paths,
    ...daemonPaths({ ORBIT_HOME: home }),
    ...stateFiles(home),
    openedHome,
    openedTmp,
    data,
    ...dataDirectories(data),
  };
}

export function stateDirectoryIssue(paths: Pick<OrbitPaths, "home" | "openedHome">): string | null {
  if (!paths.openedHome) return null;
  try {
    if (directoryIdentity(paths.home) === paths.openedHome) return null;
  } catch {
    // Include broken links and inaccessible replacement paths.
  }
  return `${paths.home} changed or is unavailable. Restore the original ORBIT_HOME directory and retry.`;
}

/** A cached capacity reading cannot tell us whether the daemon can still create state files. */
export function stateWriteIssue(paths: OrbitPaths): string | null {
  const issue = stateDirectoryIssue(paths);
  if (issue) return issue;
  try {
    accessSync(paths.home, constants.W_OK | constants.X_OK);
    return null;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return `Orbit state disk (ORBIT_HOME: ${paths.home}): cannot create state files${code ? ` (${code})` : ""}. Check directory permissions and the disk mount, then retry.`;
  }
}

/** Only the two roots are needed at daemon startup for state and disk probes. */
export function ensureDataDirectory(paths: OrbitPaths): void {
  if (paths.dataSource === "default") ensurePrivateDir(paths.data);
  else mkdirSync(paths.data, { recursive: true, mode: 0o700 });
}

export function bindDataDirectory(paths: OrbitPaths): OrbitPaths {
  const data = directoryIdentity(paths.data, true);
  if (!data) throw new Error(`${paths.data}: data directory is missing`);
  return {
    ...paths,
    openedData: {
      data,
      runs: directoryIdentity(paths.runs),
      bench: directoryIdentity(paths.bench),
    },
  };
}

/** A replacement mount can pass a free-space check and have an identical pathname. */
export function dataDirectoryIssue(paths: OrbitPaths, kind?: "runs" | "bench"): string | null {
  const opened = paths.openedData;
  if (!opened) return null;
  let checking = paths.data;
  try {
    if (directoryIdentity(paths.data, true) === opened.data) {
      for (const tree of kind ? [kind] : (["runs", "bench"] as const)) {
        checking = paths[tree];
        if (directoryIdentity(checking) !== opened[tree]) return unavailable(checking);
      }
      return null;
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EACCES" || code === "EPERM")
      return `Cannot access ${checking}. Check directory permissions (${code}) and the data disk mount, then retry.`;
  }
  return unavailable(checking);
}

function unavailable(path: string): string {
  return `${path} changed or is unavailable. Restore the original data disk and retry.`;
}

/** Probe the parent that would receive the next record, without creating the tree. */
export function dataWriteTarget(paths: OrbitPaths, kind: "runs" | "bench") {
  let path = paths[kind];
  const issue = dataDirectoryIssue(paths, kind);
  if (issue) return { path, issue };
  try {
    const tree = lstatSync(path, { throwIfNoEntry: false });
    if (tree && (!tree.isDirectory() || tree.uid !== process.getuid?.()))
      return { path, issue: `${path} must be a directory owned by the current user.` };
    if (!tree) path = paths.data;
    accessSync(path, constants.W_OK | constants.X_OK);
    return { path, issue: null };
  } catch {
    return {
      path,
      issue: `${path} is not a writable directory. Check permissions and the data disk mount, then retry.`,
    };
  }
}

/** Check before committing records and again after asynchronous work before removing a tree. */
export function checkedDataTree(paths: OrbitPaths, kind: "runs" | "bench"): string {
  const issue = dataDirectoryIssue(paths, kind);
  if (issue) throw new StorageUnavailable(issue);
  return paths[kind];
}

function recordIdentity(path: string): string | undefined {
  try {
    return directoryIdentity(path);
  } catch {
    throw new StorageUnavailable(`${path}: expected an accessible directory without symlinks`);
  }
}

function recordPath(parent: string, id: string): string {
  if (!id || id === "." || id === ".." || id.includes(sep))
    throw new StorageUnavailable("Invalid record directory name");
  return join(parent, id);
}

/** Missing records can be empty. Never follow a redirected run, job or evidence directory. */
export function checkedRecordDirectory(
  paths: OrbitPaths,
  kind: "runs" | "bench",
  id: string,
  ...children: string[]
): string {
  let dir = checkedDataTree(paths, kind);
  for (const part of [id, ...children]) {
    dir = recordPath(dir, part);
    recordIdentity(dir);
  }
  return dir;
}

/** Snapshot every target before committing deletion. Cleanup may wait for other runs or Docker. */
export function recordRemoval(
  scope: DisposableStack,
  paths: OrbitPaths,
  kind: "runs" | "bench",
  id: string,
) {
  const path = recordPath(checkedDataTree(paths, kind), id);
  const original = recordIdentity(path);
  const hold = original ? scope.use(new DisposableStack()) : undefined;
  const pinned = hold ? pinDirectory(hold, path) : undefined;
  const changed = () => new StorageUnavailable(`${path}: directory replaced during deletion`);
  if (pinned?.identity !== original) throw changed();
  function present() {
    checkedDataTree(paths, kind);
    const current = recordIdentity(path);
    if (!current) return false;
    if (current !== original) throw changed();
    return true;
  }
  return {
    path,
    present,
    [Symbol.dispose]() {
      hold?.dispose();
    },
    async remove() {
      await setImmediate();
      if (!present() || !pinned) return;
      // Anchor asynchronous child removals to the open directory. Only remove the original name
      // with a final, non-recursive operation after checking it again.
      const root = `/proc/self/fd/${pinned.fd}`;
      if (directoryIdentity(root, true) !== original) {
        rmSync(path, { recursive: true, force: true });
        return;
      }
      await emptyPinnedDirectory(pinned.fd, present, dirname(path));
      if (present()) rmdirSync(path);
    },
  };
}

/** Only adopt a new tree if this daemon created it. */
export function ensureDataTree(paths: OrbitPaths, kind: "runs" | "bench"): string {
  const state = stateWriteIssue(paths);
  if (state) throw new StorageUnavailable(state);
  const { issue } = dataWriteTarget(paths, kind);
  if (issue) throw new StorageUnavailable(issue);
  const parent = paths[kind];
  if (paths.openedData && !paths.openedData[kind]) {
    mkdirSync(parent, { mode: 0o700 });
    paths.openedData[kind] = directoryIdentity(parent);
  } else ensurePrivateDir(parent);
  return parent;
}

function containsTrial(root: string, id: string): boolean {
  using entries = opendirSync(root);
  for (let entry = entries.readSync(); entry; entry = entries.readSync()) {
    if (!entry.isDirectory()) continue;
    const name = entry.name.replace(/^\.inputs-/, "");
    if (name.startsWith(`${id}.`) && /^\d{5,}$/.test(name.slice(id.length + 1))) return true;
  }
  return false;
}

/** A configured disk can contain unrelated files or empty directories on first launch. */
export function checkNewHistory(paths: OrbitPaths): void {
  const file = (path: string) => lstatSync(path, { throwIfNoEntry: false })?.isFile();
  const directory = (path: string) => lstatSync(path, { throwIfNoEntry: false })?.isDirectory();
  for (const kind of ["runs", "bench"] as const) {
    const parent = paths[kind];
    if (!directoryIdentity(parent)) continue;
    using entries = opendirSync(parent);
    for (let entry = entries.readSync(); entry; entry = entries.readSync()) {
      if (!entry.isDirectory() || !isGeneratedId(entry.name)) continue;
      const root = join(parent, entry.name);
      if (kind === "runs") {
        const dirs = runDirs(paths, entry.name);
        const output = directory(dirs.orbit) && (file(dirs.metrics) || directory(dirs.output));
        if (!file(dirs.log) && !output) continue;
      } else if (!file(join(root, "tasks.txt")) && !containsTrial(root, entry.name)) continue;
      throw new DaemonStartupError(
        `Orbit found existing records in ${parent} but ${paths.db} is missing or empty. Check ORBIT_HOME and the data disk. Restore the matching database or choose a separate data directory for new work.`,
      );
    }
  }
}

export function ensureHome(paths: OrbitPaths): void {
  checkDataRoot(paths, "start");
  ensureStateHome(paths);
  ensureDataDirectory(paths);
}

function privateFiles(paths: OrbitPaths): string[] {
  return [
    paths.db,
    `${paths.db}-wal`,
    `${paths.db}-shm`,
    `${paths.db}-journal`,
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
    paths.daemonLock,
  ];
}

function managedCache(paths: OrbitPaths): boolean {
  if (paths.dataSource === "default" || paths.home === paths.data) return true;
  try {
    const bundles = privateTarget(paths, paths.bundles);
    return unsafeState(lstatSync(bundles), 0o700) === null;
  } catch {
    // Check bundles separately so a conflict stays visible without claiming the parent cache.
    return false;
  }
}

function privatePaths(
  paths: OrbitPaths,
  scope: "state" | "all" = "all",
): { path: string; mode: number }[] {
  const data =
    scope === "state"
      ? []
      : [
          ...(paths.dataSource === "default" ? [paths.data] : []),
          paths.runs,
          ...(managedCache(paths) ? [dirname(paths.bundles), paths.manifestTasks] : []),
          paths.bundles,
          paths.bench,
        ];
  return [
    ...[paths.home, ...data, paths.tmp, `${paths.db}.backups`].map((path) => ({
      path,
      mode: 0o700,
    })),
    ...privateFiles(paths).map((path) => ({ path, mode: 0o600 })),
  ];
}

class UnsafePrivatePath extends Error {}

function unsafeState(st: Stats, mode: number): string | null {
  if (st.isSymbolicLink() || st.uid !== process.getuid?.())
    return "symlink or owned by another user";
  if (mode === 0o700) return st.isDirectory() ? null : "expected a directory";
  return st.isFile() && st.nlink === 1 ? null : "expected a regular file with no other links";
}

function checkPrivateParents(root: string, suffix: string): void {
  let parent = root;
  for (const part of suffix.split(sep).filter(Boolean).slice(0, -1)) {
    parent = join(parent, part);
    if (lstatSync(parent).isSymbolicLink())
      throw new UnsafePrivatePath(`${parent}: symlink below the state root`);
  }
}

/** Only the home and a bound, explicitly selected data root may be links. */
function privateTarget(paths: OrbitPaths, path: string): string {
  const { home, data } = paths;
  const inHome = path === home || path.startsWith(home + sep);
  const separate =
    !inHome ||
    (paths.dataSource !== "default" && data.startsWith(home + sep) && path.startsWith(data + sep));
  if (inHome && separate) checkPrivateParents(home, relative(home, data));
  let root = separate ? data : home;
  const suffix = relative(root, path);
  const st = lstatSync(root);
  if (st.isSymbolicLink()) {
    if ((separate && !paths.openedData) || st.uid !== process.getuid?.())
      throw new UnsafePrivatePath(`${root}: symlink or owned by another user`);
    root = realpathSync(root);
    const target = lstatSync(root);
    if (!target.isDirectory() || target.uid !== process.getuid?.())
      throw new UnsafePrivatePath(`${root}: not an owned directory`);
  }
  if (separate && paths.openedData && directoryIdentity(root) !== paths.openedData.data)
    throw new UnsafePrivatePath(unavailable(data));
  checkPrivateParents(root, suffix);
  return join(root, suffix);
}

/** Only Orbit's own top-level state paths, never the contents of runs or a shared data root. */
export function tightenPrivateState(
  paths: OrbitPaths,
  log = console.error,
  scope: "state" | "all" = "all",
): void {
  for (const { path, mode } of privatePaths(paths, scope)) {
    try {
      const target = privateTarget(paths, path);
      const st = lstatSync(target);
      const problem = unsafeState(st, mode);
      if (problem) {
        log(`orbit permissions: skipped ${path} (${problem}); run orbit doctor`);
        continue;
      }
      const before = st.mode & 0o7777;
      if (before === mode) continue;
      const fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const opened = fstatSync(fd);
        if (unsafeState(opened, mode) || opened.ino !== st.ino || opened.dev !== st.dev) {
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
      if (code === "ENOENT" || code === "ENOTDIR") continue;
      if (code !== "EPERM" && code !== "EACCES" && code !== "ELOOP") throw e;
      log(`orbit permissions: cannot tighten ${path} (${code}); run orbit doctor`);
    }
  }
}

export function privateStateCheck(paths: OrbitPaths): DoctorCheck {
  const issue = stateDirectoryIssue(paths);
  if (issue) return { name: "private state", ok: false, warn: false, detail: issue };
  const warnings: string[] = [];
  function inspect(path: string, mode: number) {
    try {
      const st = lstatSync(privateTarget(paths, path));
      const problem = unsafeState(st, mode);
      if (problem) warnings.push(`${path}: ${problem}`);
      else if ((st.mode & 0o7777) !== mode)
        warnings.push(
          `${path}: mode ${(st.mode & 0o7777).toString(8)}, expected ${mode.toString(8)}`,
        );
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT")
        warnings.push(`${path}: ${(e as Error).message}`);
      return false;
    }
  }
  const targets = privatePaths(paths);
  for (const { path, mode } of targets) inspect(path, mode);
  // An optional listing cache may conflict with user files on an external disk.
  if (
    !targets.some(({ path }) => path === paths.manifestTasks) &&
    inspect(paths.manifestTasks, 0o700)
  )
    inspect(dirname(paths.manifestTasks), 0o700);
  return {
    name: "private state",
    ok: true,
    warn: warnings.length > 0,
    detail: warnings.join("; ") || "Orbit directories are 0700; private state files are 0600",
  };
}

export interface RunDirs {
  root: string;
  /** Private input for an Orbit-managed process, outside its mounted output. */
  processPlan: string;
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
    processPlan: join(root, "process-plan.json"),
    workspace: join(root, "workspace"),
    orbit,
    output,
    metrics: join(orbit, "metrics.jsonl"),
    log: join(root, "log.txt"),
    diff: join(root, "code.diff"),
    agent: runAgentDir(output),
  };
}

/** Whether a directory is on the same filesystem as `/` (where a full disk takes the system down). */
export function onSystemDisk(dir: string): boolean {
  try {
    return statSync(dir).dev === statSync("/").dev;
  } catch {
    return false;
  }
}
