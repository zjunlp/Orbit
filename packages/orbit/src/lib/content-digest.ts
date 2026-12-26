import { createHash } from "node:crypto";
import { type BigIntStats, constants } from "node:fs";
import { lstat, open } from "node:fs/promises";

export function contentDigest(value: unknown): string {
  function ordered(v: unknown): unknown {
    if (Array.isArray(v)) return v.map(ordered);
    if (v && typeof v === "object")
      return Object.fromEntries(
        Object.entries(v)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([k, x]) => [k, ordered(x)]),
      );
    return v;
  }
  return `sha256:${createHash("sha256")
    .update(JSON.stringify(ordered(value)))
    .digest("hex")}`;
}

/** Stable JSON: object keys sorted, so the same basis always hashes the same. */
function canonical(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .sort()
    .filter((k) => o[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
    .join(",")}}`;
}

/** Short (12 hex) digest of stable JSON; persisted in method revisions, so never change it. */
export function stableDigest(value: unknown): string {
  return createHash("sha256").update(canonical(value)).digest("hex").slice(0, 12);
}

// Concurrent submissions and bundle transfers share a single file descriptor budget.
const MAX_HASH_STREAMS = 16;
const pending: (() => void)[] = [];
let active = 0;

function checkVersion(expected: BigIntStats, actual: BigIntStats) {
  if (
    !actual.isFile() ||
    expected.dev !== actual.dev ||
    expected.ino !== actual.ino ||
    expected.size !== actual.size ||
    expected.ctimeNs !== actual.ctimeNs ||
    expected.mtimeNs !== actual.mtimeNs
  )
    throw new Error("input changed while reading");
}

/** If a caller budgeted a regular file, never stream past the size it reviewed. */
export async function fileSha256(path: string, expected?: BigIntStats): Promise<string> {
  if (active >= MAX_HASH_STREAMS) await new Promise<void>((resume) => pending.push(resume));
  else active++;
  try {
    const flags = expected
      ? constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
      : constants.O_RDONLY;
    await using file = await open(path, flags);
    if (expected) checkVersion(expected, await file.stat({ bigint: true }));
    const hash = createHash("sha256");
    let remaining = expected ? Number(expected.size) : Infinity;
    const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, remaining));
    while (remaining > 0) {
      const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, remaining));
      if (!bytesRead) {
        if (expected) throw new Error("input changed while reading");
        break;
      }
      hash.update(buffer.subarray(0, bytesRead));
      remaining -= bytesRead;
    }
    if (expected) checkVersion(expected, await lstat(path, { bigint: true }));
    return hash.digest("hex");
  } finally {
    const next = pending.shift();
    if (next) next();
    else active--;
  }
}
