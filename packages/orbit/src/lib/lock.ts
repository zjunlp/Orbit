import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync, unlinkSync } from "node:fs";
import { preparePrivateRecord, readPrivateRecord } from "./safe-fs.ts";

interface Owner {
  pid: number;
  start: string;
  nonce: string;
}

export class ProcessLockError extends Error {}

/** A process by PID and start time, so a reused PID is not mistaken for it. */
export interface ProcessRef {
  pid: number;
  start: string;
}

/** This process, or null when its start time cannot be read. */
export function currentProcess(): ProcessRef | null {
  const start = processStart(process.pid);
  return start ? { pid: process.pid, start } : null;
}

export function isRunning(p: ProcessRef): boolean {
  return processStart(p.pid) === p.start;
}

/** Wait (blocking) for the lock; for short critical sections of light processes such as the docker shim. */
export function waitProcessLock(file: string, timeoutMs: number): () => void {
  const deadline = Date.now() + timeoutMs;
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    try {
      return acquireProcessLock(file);
    } catch (e) {
      if (!(e instanceof ProcessLockError) || Date.now() >= deadline) throw e;
      Atomics.wait(pause, 0, 0, 50);
    }
  }
}

export function processStart(pid: number): string | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    if (fields[0] === "Z" || fields[0] === "X") return null;
    const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    return `${boot}:${fields[19]}`;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

function readOwner(file: string): Owner | null {
  try {
    const v = JSON.parse(readPrivateRecord(file)) as Owner;
    if (
      !v ||
      !Number.isSafeInteger(v.pid) ||
      v.pid <= 0 ||
      typeof v.start !== "string" ||
      !v.start ||
      typeof v.nonce !== "string" ||
      !v.nonce
    )
      throw new Error(`invalid process lock: ${file}`);
    return v;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

export function activeProcessLock(file: string): Owner | null {
  const owner = readOwner(file);
  return owner && isRunning(owner) ? owner : null;
}

// A process can exit between linking its lock and discarding the private staging name.
const lockNonce = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function unlinkStaleLock(file: string, owner: Owner): void {
  const st = lstatSync(file, { bigint: true });
  if (
    st.isFile() &&
    st.nlink === 2n &&
    Number(st.uid) === process.getuid?.() &&
    (st.mode & 0o7777n) === 0o600n &&
    lockNonce.test(owner.nonce)
  ) {
    const candidate = `${file}.${owner.nonce}`;
    const other = lstatSync(candidate, { bigint: true, throwIfNoEntry: false });
    if (other?.dev === st.dev && other.ino === st.ino && other.ctimeNs === st.ctimeNs)
      unlinkSync(candidate);
  }
  unlinkSync(file);
}

/** Exclusive local process lock; a completed owner record is published atomically. */
export function acquireProcessLock(file: string): () => void {
  const check = () => {
    const current = readOwner(file);
    if (current && processStart(current.pid) === current.start)
      throw new ProcessLockError(
        `${file} is held by running process PID ${current.pid} (start ${current.start})`,
      );
    return current;
  };
  // Poll an existing owner without staging a new file on every retry. The link still decides races.
  check();
  const start = processStart(process.pid);
  if (!start) throw new Error("cannot determine process start time");
  const owner: Owner = { pid: process.pid, start, nonce: randomUUID() };
  using scope = new DisposableStack();
  const claim = preparePrivateRecord(scope, file, JSON.stringify(owner), owner.nonce);
  if (!claim()) {
    check();
    // Serialize stale-owner removal so a contender cannot unlink a newly acquired lock.
    // This lock uses the same recovery if a previous reclaimer itself died.
    const release = acquireProcessLock(`${file}.reclaim`);
    try {
      const stale = check();
      if (stale) unlinkStaleLock(file, stale);
      if (!claim()) {
        const current = readOwner(file);
        throw new ProcessLockError(`${file} was acquired by process PID ${current?.pid}; retry`);
      }
    } finally {
      release();
    }
  }
  return () => {
    if (readOwner(file)?.nonce === owner.nonce) unlinkSync(file);
  };
}
