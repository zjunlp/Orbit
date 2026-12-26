import {
  closeSync,
  constants,
  fstatSync,
  ftruncateSync,
  openSync,
  readSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";
import { z } from "zod";
import { processStart } from "../lib/lock.ts";
import { writePrivateJson } from "../lib/private-json.ts";
import { readPrivateRecord } from "../lib/safe-fs.ts";
import type { DaemonPaths } from "./paths.ts";

const LOG_TAIL = 1024 * 1024;
const LOG_LIMIT = 8n * BigInt(LOG_TAIL);

/** Autostart inherits a shared append descriptor. Renaming the path would leave it writing to the old file. */
export function trimDaemonLog(file: string, output: number): void {
  try {
    const st = fstatSync(output, { bigint: true });
    if (
      !st.isFile() ||
      st.size <= LOG_LIMIT ||
      st.nlink !== 1n ||
      Number(st.uid) !== process.getuid?.()
    )
      return;
    const fd = openSync(file, constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const target = fstatSync(fd, { bigint: true });
      if (target.dev !== st.dev || target.ino !== st.ino || target.ctimeNs !== st.ctimeNs) return;
      const tail = Buffer.alloc(LOG_TAIL);
      if (readSync(fd, tail, 0, LOG_TAIL, st.size - BigInt(LOG_TAIL)) !== LOG_TAIL) return;
      const first = tail.indexOf(10) + 1;
      const recent = Buffer.concat([
        Buffer.from("[orbit] earlier daemon diagnostics omitted\n"),
        first < tail.length ? tail.subarray(first) : tail,
      ]);
      // Keep the original tail intact until the complete replacement has been written.
      if (fstatSync(fd, { bigint: true }).ctimeNs !== st.ctimeNs) return;
      if (writeSync(fd, recent, 0, recent.length, 0) !== recent.length) return;
      const after = fstatSync(fd, { bigint: true });
      if (after.size === st.size && after.nlink === 1n) ftruncateSync(fd, recent.length);
    } finally {
      closeSync(fd);
    }
  } catch {
    // Diagnostic retention is best effort, including when the disk is full or the log moved.
  }
}

export const DaemonInfo = z.object({
  url: z
    .string()
    .regex(/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/)
    .refine((s) => Number(s.split(":").at(-1)) <= 65535),
  token: z.string().min(1),
  pid: z.int().positive(),
  start: z.string().optional(),
});
export type DaemonInfo = z.infer<typeof DaemonInfo>;

const Endpoint = DaemonInfo.extend({ homeId: z.string().optional() });
function homeId(paths: DaemonPaths): string {
  const st = statSync(paths.home, { bigint: true });
  return `${st.dev}:${st.ino}`;
}

export function readDaemonInfo(paths: DaemonPaths): DaemonInfo | null {
  try {
    const { homeId: id, ...endpoint } = Endpoint.parse(
      JSON.parse(readPrivateRecord(paths.daemonFile)),
    );
    // Earlier daemons did not record their home. A copy of a new home must not use the original.
    return id !== undefined && id !== homeId(paths) ? null : endpoint;
  } catch {
    return null;
  }
}

export function writeDaemonInfo(paths: DaemonPaths, info: DaemonInfo): void {
  // Atomically and private: it holds the daemon token.
  writePrivateJson(
    paths.daemonFile,
    { ...info, homeId: homeId(paths), start: processStart(info.pid) ?? undefined },
    0,
  );
}

/** Missing locks are recoverable only when the last published process has actually gone. */
export function checkInactiveEndpoint(paths: DaemonPaths): void {
  const info = readDaemonInfo(paths);
  if (!info) return;
  const start = processStart(info.pid);
  if (start && (!info.start || info.start === start))
    throw new Error(
      `daemon pid ${info.pid} is still alive without its lock. Check ${paths.daemonLog} before restarting.`,
    );
}

export function removeDaemonInfo(paths: DaemonPaths, pid: number, token: string): void {
  const current = readDaemonInfo(paths);
  if (current?.pid === pid && current.token === token) rmSync(paths.daemonFile, { force: true });
}
