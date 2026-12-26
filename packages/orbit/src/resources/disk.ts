import type { StatsFs } from "node:fs";
import { statfs } from "node:fs/promises";
import { type OrbitPaths, onSystemDisk, stateWriteIssue } from "../config/paths.ts";
import type { DoctorCheck, StorageStatus } from "../contracts/index.ts";
import { StorageUnavailable } from "../lib/errors.ts";

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;
/** Leave room for SQLite WAL, checkpoints and cleanup records even when outputs live elsewhere. */
const MIN_STATE_FREE_MIB = 256;
const STATE_PROBE_TTL_MS = 2_000;

interface StateProbe {
  result: Promise<DoctorCheck>;
  expires?: number;
}

const stateProbes = new WeakMap<OrbitPaths, StateProbe>();

export async function requireStateDisk(paths: OrbitPaths, refresh = false): Promise<void> {
  const check = await stateDiskCheck(paths, refresh);
  if (!check.ok) throw new StorageUnavailable(check.detail);
}

/** One asynchronous check per daemon and window, shared by submissions and queue passes. */
export function stateDiskCheck(paths: OrbitPaths, refresh = false): Promise<DoctorCheck> {
  const issue = stateWriteIssue(paths);
  if (issue) {
    stateProbes.delete(paths);
    return Promise.resolve({ name: "orbit home", ok: false, warn: false, detail: issue });
  }
  const current = stateProbes.get(paths);
  if (
    current &&
    (current.expires === undefined || (!refresh && performance.now() < current.expires))
  )
    return current.result;
  const next: StateProbe = {
    result: readStateDisk(paths.home).then((check) => {
      const changed = stateWriteIssue(paths);
      if (changed) {
        if (stateProbes.get(paths) === next) stateProbes.delete(paths);
        return { name: "orbit home", ok: false, warn: false, detail: changed };
      }
      next.expires = performance.now() + STATE_PROBE_TTL_MS;
      return check;
    }),
  };
  stateProbes.set(paths, next);
  return next.result;
}

async function readStateDisk(home: string): Promise<DoctorCheck> {
  const check = (ok: boolean, message: string) => ({
    name: "orbit home",
    ok,
    warn: false,
    detail: `Orbit state disk (ORBIT_HOME: ${home}): ${message}`,
  });
  try {
    const fs = await statfs(home);
    const unit = fs.frsize || fs.bsize;
    const free = Math.floor((Math.max(0, fs.bavail) * unit) / MIB);
    if (fs.blocks <= 0 || unit <= 0 || !Number.isFinite(free))
      return check(false, "cannot determine available space for the database");
    if (fs.files > 0 && fs.ffree === 0)
      return check(false, "no free inodes for database files. Free space on this disk and retry.");
    if (free < MIN_STATE_FREE_MIB)
      return check(
        false,
        `${free} MiB free. Orbit requires at least ${MIN_STATE_FREE_MIB} MiB free for database updates. Free space on this disk and retry.`,
      );
    return check(true, `${free} MiB free for the database`);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return check(
      false,
      `cannot check available space${code ? ` (${code})` : ""}. Check access to this directory and retry.`,
    );
  }
}

/** Free space below which a disk is reported: 10% of it, but at least 50 GB and at most 500 GB. */
export const lowFreeGB = (totalGB: number) => Math.max(50, Math.min(totalGB * 0.1, 500));

/** Keep the reported precision without rounding a last partial block up to the admission floor. */
export function diskCapacity(fs: StatsFs) {
  const unit = fs.frsize || fs.bsize;
  return {
    freeGB: Math.floor((Math.max(0, fs.bavail) * unit * 10) / GIB) / 10,
    totalGB: fs.blocks > 0 ? Math.max(0.1, Math.round((fs.blocks * unit * 10) / GIB) / 10) : 0,
    ...(fs.files > 0 && Number.isSafeInteger(fs.ffree) && fs.ffree >= 0
      ? { freeInodes: fs.ffree }
      : {}),
  };
}

/** Free space of a directory's disk, and whether it is low or the system disk. */
export async function diskCheck(
  name: string,
  dir: string,
  systemDiskHint?: string,
  startFloorGB = 0,
): Promise<DoctorCheck> {
  return (await diskReport(name, dir, systemDiskHint, startFloorGB)).check;
}

/** Derive display capacity and diagnostics from the same filesystem reading. */
export async function diskReport(
  name: string,
  dir: string,
  systemDiskHint?: string,
  startFloorGB = 0,
): Promise<{ disk: StorageStatus["disk"]; check: DoctorCheck }> {
  let fs: StatsFs;
  try {
    fs = await statfs(dir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    const detail =
      code === "ENOENT"
        ? `${dir} not found`
        : `${dir} capacity unavailable${code ? ` (${code})` : ""}. Check directory access and the disk mount, then retry.`;
    return { disk: null, check: { name, ok: false, warn: false, detail } };
  }
  const disk = { path: dir, ...diskCapacity(fs) };
  const { freeGB: free, totalGB: total } = disk;
  const available = total > 0 ? `${dir}  ${free}/${total} GB free` : `${dir}  capacity unavailable`;
  if (disk.freeInodes === 0)
    return {
      disk,
      check: {
        name,
        ok: false,
        warn: false,
        detail: `${available}. No free inodes for new files. Check file counts on this disk and retry.`,
      },
    };
  if (total > 0 && free < startFloorGB)
    return {
      disk,
      check: {
        name,
        ok: false,
        warn: false,
        detail: `${available}. New local Runs wait until at least ${startFloorGB} GB is free. Free space on this disk and retry.`,
      },
    };
  const notes: string[] = [];
  if (systemDiskHint && onSystemDisk(dir)) notes.push(`on the system disk. ${systemDiskHint}`);
  if (total > 0 && free < lowFreeGB(total)) notes.push("low on space");
  return {
    disk,
    check: {
      name,
      ok: true,
      warn: !total || notes.length > 0,
      detail: `${available}${notes.length ? ` (${notes.join("; ")})` : ""}`,
    },
  };
}
