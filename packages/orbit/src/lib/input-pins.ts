import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import { lstat, readdir, readlink } from "node:fs/promises";
import { join } from "node:path";
import { fileSha256 } from "./content-digest.ts";

import { fileHashCutoff, PATH_DIGEST_MAX_BYTES, PATH_DIGEST_MAX_FILES } from "./path-digest.ts";

const cached = new Map<string, { stamp: string; digest: string }>();
const REVIEW_BATCH = 8;
type Entry = [relative: string, kindOrDigest: string, mode: number, inode?: string];

/** Hash declared local inputs without buffering a dataset or following links outside it. */
export async function pinInput(
  path: string,
  budget = { entries: 0, bytes: 0 },
  options: {
    rejectHardLinks?: boolean;
    preserveTree?: boolean;
    fresh?: boolean;
    maxEntries?: number;
    maxBytes?: number;
  } = {},
) {
  const cutoff = fileHashCutoff();
  // Stream the same JSON array used by persisted input pins, in depth-first order.
  const hash = createHash("sha256").update("[");
  const firstLink = new Map<string, string>();
  const maxEntries = options.maxEntries ?? PATH_DIGEST_MAX_FILES;
  const maxBytes = options.maxBytes ?? PATH_DIGEST_MAX_BYTES;
  async function review(relative: string): Promise<Entry> {
    const file = relative ? join(path, relative) : path;
    const stat = await lstat(file, { bigint: true });
    budget.bytes += stat.isFile() ? Number(stat.size) : 0;
    if (++budget.entries > maxEntries || budget.bytes > maxBytes)
      throw new Error("declared inputs exceed the content review limit");
    const mode = Number(stat.mode & 0o7777n);
    if (stat.isDirectory()) return [relative, "directory", options.preserveTree ? mode : 0];
    if (options.preserveTree && stat.isSymbolicLink()) {
      const target = await readlink(file, { encoding: "buffer" });
      return [relative, `link:${target.toString("base64")}`, mode];
    }
    if (!stat.isFile()) throw new Error("input contains a symbolic link or special file");
    if (options.rejectHardLinks && stat.nlink !== 1n) throw new Error("input contains a hard link");
    const stamp = [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join(":");
    const old = options.fresh ? undefined : cached.get(file);
    let digest = old?.stamp === stamp ? old.digest : undefined;
    if (!digest) {
      digest = await fileSha256(file, stat);
      if (!options.fresh && stat.ctimeMs < cutoff) {
        if (cached.size >= 100000) cached.clear();
        cached.set(file, { stamp, digest });
      }
    }
    if (options.preserveTree && stat.nlink > 1n)
      return [relative, digest, mode, `${stat.dev}:${stat.ino}`];
    return [relative, digest, options.preserveTree ? mode : mode & 0o111];
  }
  async function visit([relative, value, mode, inode]: Entry) {
    if (inode) {
      const first = firstLink.get(inode);
      if (first === undefined) firstLink.set(inode, relative);
      else value = `hardlink:${first}`;
    }
    if (relative) hash.update(",");
    hash.update(JSON.stringify([relative, value, mode]));
    if (value !== "directory") return;
    const names = await readdir(join(path, relative), { encoding: "buffer" });
    if (budget.entries + names.length > maxEntries)
      throw new Error("declared inputs exceed the content review limit");
    const sorted = names
      .map((name) => {
        if (!isUtf8(name)) throw new Error("input contains a non-UTF-8 filename");
        return name.toString();
      })
      .sort();
    // Finish siblings before descending. This bounds file handles and preserves the old tree order.
    for (let i = 0; i < sorted.length; i += REVIEW_BATCH) {
      const batch = sorted.slice(i, i + REVIEW_BATCH);
      const results = await Promise.allSettled(
        batch.map((name) => review(relative ? `${relative}/${name}` : name)),
      );
      for (const result of results) if (result.status === "rejected") throw result.reason;
      for (const result of results) if (result.status === "fulfilled") await visit(result.value);
    }
  }
  await visit(await review(""));
  return { path, digest: `sha256:${hash.update("]").digest("hex")}` };
}

export async function verifyInputs(
  pins?: readonly Awaited<ReturnType<typeof pinInput>>[],
): Promise<void> {
  const budget = { entries: 0, bytes: 0 };
  for (const pin of pins ?? []) {
    const actual = await pinInput(pin.path, budget).catch(() => null);
    if (actual?.digest !== pin.digest)
      throw new Error(
        "input content changed since submission or is unavailable; review before retrying",
      );
  }
}
