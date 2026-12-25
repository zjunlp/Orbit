// Host-side file access below directories a run's container can also write (its output, the Agent
// home). The container may plant symlinks there; the daemon must never follow them out.
import {
  chmodSync,
  copyFileSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, relative, sep } from "node:path";

export function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  if (!st.isDirectory() || st.uid !== process.getuid?.())
    throw new Error(`${dir}: expected a private directory owned by the current user`);
}

/**
 * Make `dir` and every directory between `root` and it a real directory: a symlink or file planted
 * on the way is removed instead of followed.
 */
export function realDirs(root: string, dir: string): void {
  const rel = relative(root, dir);
  if (rel === ".." || rel.startsWith(`..${sep}`)) throw new Error(`${dir} leaves ${root}`);
  let at = root;
  for (const part of ["", ...(rel ? rel.split(sep) : [])]) {
    at = join(at, part);
    const st = lstatSync(at, { throwIfNoEntry: false });
    if (st && !st.isDirectory()) rmSync(at, { force: true });
    if (!st?.isDirectory()) mkdirSync(at);
  }
}

/** A regular file's text; "" when missing, not regular or over the optional size limit. */
export function readRegular(file: string, maxBytes = Infinity): string {
  const st = lstatSync(file, { throwIfNoEntry: false });
  return st?.isFile() && st.size <= maxBytes ? readFileSync(file, "utf8") : "";
}

/** Replace `file` with a private (0600) file; a symlink at `file` is replaced, not written through. */
export function writePrivateFile(file: string, text: string): void {
  const tmp = `${file}.${process.pid}.tmp`;
  rmSync(tmp, { force: true });
  try {
    writeFileSync(tmp, text, { mode: 0o600, flag: "wx" });
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

/**
 * Copy `src` (trusted; its links are followed) into `dest`, replacing links planted in `dest` instead
 * of writing through them.
 */
export function copyTreeInto(src: string, dest: string): void {
  mkdirSync(dest, { recursive: true });
  for (const name of readdirSync(src)) {
    const from = join(src, name);
    const to = join(dest, name);
    const st = statSync(from);
    const there = lstatSync(to, { throwIfNoEntry: false });
    if (st.isDirectory()) {
      if (there && !there.isDirectory()) rmSync(to, { force: true });
      copyTreeInto(from, to);
    } else if (st.isFile()) {
      if (there) rmSync(to, { recursive: true, force: true });
      copyFileSync(from, to);
    }
  }
}
