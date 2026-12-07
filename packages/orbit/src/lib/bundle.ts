import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { realDirs } from "./safe-fs.ts";

export const BUNDLE_MAX_FILES = 2000;
export const BUNDLE_MAX_BYTES = 64 * 1024 * 1024;

/** Hash exactly the paths, executable bits and bytes installed from a method bundle. */
export function inspectBundle(
  directory: string,
  visit?: (file: string, body: Buffer, mode: number) => void,
  options: {
    maxFiles?: number;
    maxBytes?: number;
    confined?: boolean;
    confinedTo?: string;
    rejectLinks?: boolean;
    ignore?: (relativePath: string) => boolean;
  } = {},
) {
  const inside = (root: string, path: string) => {
    const part = relative(root, path);
    return part !== ".." && !part.startsWith(`..${sep}`);
  };
  if (options.rejectLinks && lstatSync(directory).isSymbolicLink())
    throw new Error("method bundle contains a symlink");
  const root = realpathSync(directory);
  if (options.confinedTo && !inside(options.confinedTo, root))
    throw new Error("method bundle root leaves its permitted directory");
  if (!statSync(root).isDirectory()) throw new Error("method bundle must be a directory");
  const hash = createHash("sha256");
  const ancestors = new Set<string>();
  let files = 0,
    bytes = 0,
    entries = 0;
  const walk = (dir: string, depth: number) => {
    if (depth && options.ignore?.(relative(directory, dir))) return;
    if (depth > 64) throw new Error("method bundle exceeds 64 directory levels");
    if (options.rejectLinks && lstatSync(dir).isSymbolicLink())
      throw new Error("method bundle contains a symlink");
    const real = realpathSync(dir);
    if (options.confined && !inside(root, real))
      throw new Error("method bundle contains a link outside its directory");
    if (ancestors.has(real)) throw new Error("method bundle contains a symlink cycle");
    const stat = statSync(real);
    if (stat.isDirectory()) {
      ancestors.add(real);
      for (const name of readdirSync(dir).sort()) {
        if (++entries > 20000) throw new Error("method bundle exceeds 20000 directory entries");
        walk(join(dir, name), depth + 1);
      }
      ancestors.delete(real);
      return;
    }
    if (!stat.isFile()) throw new Error("method bundle contains a non-regular file");
    if (++files > (options.maxFiles ?? BUNDLE_MAX_FILES))
      throw new Error(`method bundle has over ${options.maxFiles ?? BUNDLE_MAX_FILES} files`);
    const fd = openSync(real, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    try {
      const before = fstatSync(fd);
      if (options.confined && !inside(root, realpathSync(`/proc/self/fd/${fd}`)))
        throw new Error("method bundle opened file leaves its directory");
      if (options.rejectLinks && before.nlink !== 1)
        throw new Error("method bundle contains a hard link");
      if (!before.isFile()) throw new Error("method bundle contains a non-regular file");
      if (bytes + before.size > (options.maxBytes ?? BUNDLE_MAX_BYTES))
        throw new Error(
          (options.maxBytes ?? BUNDLE_MAX_BYTES) === BUNDLE_MAX_BYTES
            ? "method bundle is over 64 MiB"
            : "method bundle exceeds its byte limit",
        );
      const body = Buffer.alloc(before.size + 1);
      let offset = 0;
      while (offset < body.length) {
        const count = readSync(fd, body, offset, body.length - offset, offset);
        if (!count) break;
        offset += count;
      }
      const after = fstatSync(fd);
      if (
        offset !== before.size ||
        before.dev !== after.dev ||
        before.ino !== after.ino ||
        before.size !== after.size ||
        before.mtimeMs !== after.mtimeMs ||
        before.ctimeMs !== after.ctimeMs ||
        before.mode !== after.mode ||
        before.nlink !== after.nlink
      )
        throw new Error("method bundle changed during inspection");
      const data = body.subarray(0, offset);
      const file = relative(directory, dir);
      bytes += offset;
      hash
        .update(file)
        .update("\0")
        .update(String(before.mode & 0o111))
        .update("\0")
        .update(String(offset))
        .update("\0")
        .update(data);
      visit?.(file, data, before.mode);
    } finally {
      closeSync(fd);
    }
  };
  walk(directory, 0);
  return { digest: hash.digest("hex"), files, bytes };
}

/** Install only the bytes whose digest was checked; never reopen a changing source to copy it. */
export function copyInspectedBundle(
  source: string,
  destination: string,
  expectedDigest: string,
): void {
  const captured: { file: string; body: Buffer; mode: number }[] = [];
  const snapshot = inspectBundle(source, (file, body, mode) => captured.push({ file, body, mode }));
  if (snapshot.digest !== expectedDigest)
    throw new Error(
      `method bundle digest changed: expected ${expectedDigest}, got ${snapshot.digest}`,
    );
  mkdirSync(destination, { recursive: true });
  for (const { file, body, mode } of captured) {
    const target = join(destination, file);
    realDirs(destination, dirname(target));
    rmSync(target, { recursive: true, force: true });
    writeFileSync(target, body, { flag: "wx", mode: mode & 0o777 });
    chmodSync(target, mode & 0o777);
  }
}
