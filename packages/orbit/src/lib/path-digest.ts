// Content identity of a file or directory, independent of where it lives on the host: relative
// paths, the executable bit, file bytes and link targets within the tree. A
// tree over the limits gets a metadata digest marked inexact instead of a slow or partial content
// digest that would claim more than it checked.
import { createHash } from "node:crypto";
import {
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  type Stats,
} from "node:fs";
import { join } from "node:path";

export interface PathDigest {
  digest: string;
  /** False when limits forced a metadata-only digest (paths, sizes, modification times). */
  exact: boolean;
}

export const PATH_DIGEST_MAX_FILES = 200_000;
export const PATH_DIGEST_MAX_BYTES = 8 * 1024 ** 3;

// Equal-size rewrites can share a timestamp. Allow 20 ms for coarse local Linux ticks
// before caching. Second-resolution or clock-skewed mounts can exceed this window.
export const fileHashCutoff = () => Date.now() - 20;

const fileHashes = new Map<string, string>();

function fileHash(path: string, st: Stats, cutoff: number): string {
  const key = `${path}\0${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
  let hash = fileHashes.get(key);
  if (!hash) {
    hash = createHash("sha256").update(readFileSync(path)).digest("hex");
    if (st.ctimeMs < cutoff) {
      if (fileHashes.size > 100_000) fileHashes.clear();
      fileHashes.set(key, hash);
    }
  }
  return hash;
}

export function pathDigest(
  path: string,
  limits: { maxFiles?: number; maxBytes?: number } = {},
): PathDigest {
  const cutoff = fileHashCutoff();
  const maxFiles = limits.maxFiles ?? PATH_DIGEST_MAX_FILES;
  const maxBytes = limits.maxBytes ?? PATH_DIGEST_MAX_BYTES;
  const entries: [string, Stats, string][] = [];
  let files = 0;
  let bytes = 0;
  let over = false;
  const walk = (abs: string, rel: string) => {
    const st = lstatSync(abs);
    entries.push([rel, st, abs]);
    if (st.isDirectory()) {
      for (const name of readdirSync(abs).sort())
        walk(join(abs, name), rel ? `${rel}/${name}` : name);
    } else if (st.isFile()) {
      files++;
      bytes += st.size;
      if (files > maxFiles || bytes > maxBytes) over = true;
    }
  };
  // A bind mount follows its source root. Links below it are entries in the mounted tree.
  walk(realpathSync(path), "");
  const hash = createHash("sha256");
  for (const [rel, st, abs] of entries) {
    const kind = st.isDirectory() ? "d" : st.isFile() ? "f" : st.isSymbolicLink() ? "l" : "o";
    const exec = st.isFile() && st.mode & 0o111 ? "x" : "-";
    const body =
      kind === "f"
        ? over
          ? `${st.size}:${st.mtimeMs}`
          : fileHash(abs, st, cutoff)
        : kind === "l"
          ? readlinkSync(abs)
          : "";
    hash.update(`${kind}${exec} ${rel}\0${body}\n`);
  }
  return { digest: `sha256:${hash.digest("hex")}`, exact: !over };
}
