// Errors every module may raise; the daemon maps them to HTTP 400 and 404 (daemon/http.ts).
export class UserError extends Error {}

/** Accepted Trials can retry after storage recovers without recording an invalid outcome. */
export class StorageUnavailable extends UserError {}

// SQLite primary codes BUSY, LOCKED, READONLY, IOERR, FULL and CANTOPEN.
const storageCodes = new Set([5, 6, 8, 10, 13, 14]);

/** Admission checks can pass just before SQLite or the filesystem rejects a write. */
export function isStorageFailure(error: unknown): boolean {
  if (error instanceof StorageUnavailable) return true;
  const e = error as { code?: string; errcode?: number } | null;
  if (!e?.code) return false;
  if (e.code === "ERR_SQLITE_ERROR" && typeof e.errcode === "number")
    return storageCodes.has(e.errcode & 0xff);
  return ["ENOSPC", "EDQUOT", "EIO", "EROFS", "EMFILE", "ENFILE", "EBUSY"].includes(e.code);
}

export class NotFoundError extends Error {}

/** Polling clients still receive every failure. Keep one stack per distinct error per minute. */
export function httpErrorReporter(label: string) {
  const seen = new Set<string>();
  let until = 0;
  let omitted = 0;
  return (error: Error) => {
    const now = performance.now();
    if (now >= until) {
      seen.clear();
      until = now + 60_000;
    }
    const key = JSON.stringify([error.name.slice(0, 64), error.message.slice(0, 512)]);
    if (seen.size >= 64 || seen.has(key)) {
      omitted++;
      return;
    }
    seen.add(key);
    const previous = omitted ? ` (${omitted} earlier errors omitted)` : "";
    omitted = 0;
    console.error(`${label}${previous}:`, error);
  };
}

/** Only startup hints safe to show to the launching CLI. Never wrap arbitrary exceptions. */
export class DaemonStartupError extends Error {
  static isHint(value: unknown): value is string {
    return (
      typeof value === "string" &&
      value.length > 0 &&
      value.length <= 4096 &&
      !/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/u.test(value)
    );
  }
}
