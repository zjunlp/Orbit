import { spawn } from "node:child_process";
import { closeSync, existsSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { type OrbitClient, tryConnect } from "../client/index.ts";
import { checkInactiveEndpoint, readDaemonInfo } from "../config/daemon-info.ts";
import {
  bindStateHome,
  checkDataRoot,
  type DaemonPaths,
  daemonPaths,
  type OrbitPaths,
  orbitPaths,
  stateDirectoryIssue,
  stateWriteIssue,
} from "../config/paths.ts";
import { DaemonStartupError } from "../lib/errors.ts";
import { acquireProcessLock, activeProcessLock, ProcessLockError } from "../lib/lock.ts";
import { directoryIdentity, openPrivateAppend } from "../lib/safe-fs.ts";

const START_TIMEOUT = 10_000;
const UPGRADE_TIMEOUT = 120_000;
const STOP_TIMEOUT = 30_000;

function launch(paths: OrbitPaths, selectedHome: string) {
  const entry = process.argv[1];
  if (!entry) throw new Error("cannot locate the orbit entrypoint to start the daemon");
  const { fd: log } = openPrivateAppend(paths.daemonLog);
  try {
    const child = spawn(process.execPath, [...process.execArgv, entry, "daemon"], {
      detached: true,
      stdio: ["ignore", log, log, "ipc"],
      // Existing leases can still use the original spelling for their Docker labels.
      env: { ...process.env, ORBIT_HOME: selectedHome, ORBIT_AUTOSTART_HOME_ID: paths.openedHome },
    });
    let failure: Error | undefined;
    let migrating = false;
    child.on("message", (value: unknown) => {
      if (!value || typeof value !== "object") return;
      if ("migrating" in value && value.migrating === true) migrating = true;
      if (!("startupError" in value)) return;
      const hint = value.startupError;
      if (DaemonStartupError.isHint(hint)) failure = new Error(hint);
    });
    child.once("error", (e: NodeJS.ErrnoException) => {
      const code = e.code && /^[A-Z0-9_]+$/.test(e.code) ? ` (${e.code})` : "";
      failure ??= new Error(
        `cannot launch the daemon${code}; run "orbit daemon" in the foreground`,
      );
    });
    child.once("exit", (code, signal) => {
      failure ??= new Error(
        `daemon exited (${signal ?? code}) during startup; see ${paths.daemonLog} or run "orbit daemon" in the foreground`,
      );
    });
    child.unref();
    child.channel?.unref();
    return {
      upgrading: (pid: number) => migrating && pid === child.pid,
      failure: () => failure,
      disconnect: () => {
        if (child.connected) child.disconnect();
      },
    };
  } finally {
    closeSync(log);
  }
}

/** Only one CLI may start the daemon. A live lock with no endpoint means startup or shutdown. */
export async function connect(provided?: OrbitPaths): Promise<OrbitClient> {
  const requested = provided ?? daemonPaths();
  const original = directoryIdentity(requested.home, true);
  if (original) {
    const existing = await tryConnect(requested);
    if (directoryIdentity(requested.home, true) !== original)
      throw new Error("ORBIT_HOME changed while connecting. Retry.");
    if (existing) return existing;
  }
  const selected = provided ?? orbitPaths();
  checkDataRoot(selected, "start");
  const paths = bindStateHome(selected, original);
  const blocked = stateWriteIssue(paths);
  if (blocked) throw new Error(blocked);
  const verify = () => {
    const issue = stateDirectoryIssue(paths);
    if (issue) throw new Error(issue);
    if (selected.home !== paths.home && directoryIdentity(selected.home, true) !== paths.openedHome)
      throw new Error("ORBIT_HOME changed during daemon startup. Retry.");
  };
  const started = Date.now();
  let deadline = started + START_TIMEOUT;
  let release: (() => void) | undefined;
  let startup: ReturnType<typeof launch> | undefined;
  try {
    while (Date.now() < deadline) {
      verify();
      if (!release) {
        try {
          release = acquireProcessLock(paths.spawnLock);
        } catch (e) {
          if (!(e instanceof ProcessLockError)) throw e;
        }
      }
      const client = await tryConnect(paths);
      verify();
      if (client) return client;
      const owner = activeProcessLock(paths.daemonLock);
      // Copying and checking a large SQLite snapshot can outlast an ordinary launch.
      if (owner && startup?.upgrading(owner.pid)) deadline = started + UPGRADE_TIMEOUT;
      if (release && !owner) {
        if (!startup) {
          checkInactiveEndpoint(paths);
          startup = launch(paths, selected.home);
        }
        const error = startup.failure();
        if (error) throw error;
      }
      await sleep(100);
    }
    verify();
    const failure = startup?.failure();
    if (failure) throw failure;
    if (activeProcessLock(paths.daemonLock) || (!release && activeProcessLock(paths.spawnLock)))
      throw new Error(
        `The daemon is still busy. An upgrade, startup or shutdown may be in progress. Keep the files in place and retry later. See ${paths.daemonLog}`,
      );
    throw new Error(`daemon did not become ready; see ${paths.daemonLog}`);
  } finally {
    startup?.disconnect();
    if (release && !stateDirectoryIssue(paths)) release();
  }
}

export async function stopDaemon(paths: DaemonPaths): Promise<void> {
  const owner = activeProcessLock(paths.daemonLock);
  if (!owner) {
    if (activeProcessLock(paths.spawnLock))
      throw new Error("daemon startup is in progress. Retry --stop when it is ready.");
    checkInactiveEndpoint(paths);
    return console.log("daemon is not running");
  }
  const deadline = Date.now() + STOP_TIMEOUT;
  let signalled = false;
  while (Date.now() < deadline) {
    const client = signalled ? null : await tryConnect(paths);
    const current = activeProcessLock(paths.daemonLock);
    if (!current) {
      if (existsSync(paths.daemonLock) || existsSync(paths.daemonFile))
        throw new Error(
          `daemon exited without releasing its state. Check ${paths.daemonLog} and restore write access to ORBIT_HOME before restarting.`,
        );
      return console.log(`stopped daemon pid ${owner.pid}`);
    }
    if (current.nonce !== owner.nonce)
      throw new Error("daemon changed while stopping; check the running instance");
    if (client) {
      if (client.info.pid !== owner.pid || owner.pid === process.pid)
        throw new Error("cannot verify the daemon process");
      process.kill(owner.pid, "SIGTERM");
      signalled = true;
    } else if (!signalled && existsSync(paths.daemonFile) && !readDaemonInfo(paths)) {
      throw new Error(`cannot verify the daemon for ${paths.home}; see ${paths.daemonLog}`);
    }
    await sleep(signalled ? 50 : 250);
  }
  throw new Error(`daemon pid ${owner.pid} has not released its lock; see ${paths.daemonLog}`);
}
