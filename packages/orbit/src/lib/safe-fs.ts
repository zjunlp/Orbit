// Host-side file access below directories a run's container can also write (its output, the Agent
// home). The container may plant symlinks there; the daemon must never follow them out.
import { isUtf8 } from "node:buffer";
import { randomUUID } from "node:crypto";
import {
  type BigIntStats,
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  fchmodSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  opendirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { setImmediate } from "node:timers/promises";
import { StorageUnavailable } from "./errors.ts";

/** In-memory identity only. An absent directory can still be created lazily. */
export function directoryIdentity(path: string | Buffer, follow = false): string | undefined {
  const st = follow
    ? statSync(path, { bigint: true, throwIfNoEntry: false })
    : lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!st) return undefined;
  if (!st.isDirectory()) throw new Error(`${path}: expected a directory`);
  return `${st.dev}:${st.ino}`;
}

function openFileLimit() {
  return new StorageUnavailable(
    "Too many open files. Retry with fewer Runs or increase the daemon's open file limit.",
  );
}

/** Leave room for child directories and client connections after pinning a deletion batch. */
export function requireRemovalCapacity() {
  try {
    const limit = /^Max open files\s+(\d+)/m.exec(readFileSync("/proc/self/limits", "utf8"))?.[1];
    if (!limit || Number(limit) - readdirSync("/proc/self/fd").length >= 16) return;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EMFILE" && code !== "ENFILE") return;
  }
  throw openFileLimit();
}

/** Holding the directory open prevents immediate inode reuse after a removal. */
export function pinDirectory(scope: DisposableStack, path: string | Buffer, allowMissing = false) {
  try {
    const fd = openSync(path, constants.O_DIRECTORY | constants.O_RDONLY | constants.O_NOFOLLOW);
    scope.defer(() => closeSync(fd));
    const st = fstatSync(fd, { bigint: true });
    return { fd, identity: `${st.dev}:${st.ino}` };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (allowMissing && code === "ENOENT") return undefined;
    if (code === "EMFILE" || code === "ENFILE") throw openFileLimit();
    throw new StorageUnavailable(`${path}: cannot open the original directory (${code})`, {
      cause: error,
    });
  }
}

const REMOVAL_BATCH = 128;

/** Release the directory reader before descending when the entries fit in one batch. */
function* removalEntries(base: string) {
  const reader = opendirSync(base, { encoding: "latin1", bufferSize: REMOVAL_BATCH });
  let done = false;
  try {
    while (!done) {
      const batch = [];
      while (batch.length < REMOVAL_BATCH) {
        const entry = reader.readSync();
        if (!entry) {
          done = true;
          reader.closeSync();
          break;
        }
        batch.push(entry);
      }
      yield* batch;
    }
  } finally {
    if (!done) reader.closeSync();
  }
}

// A bind mount on the same disk has the same device number and a different mount ID.
function removalMount(fd: number): string {
  try {
    const info = readFileSync(`/proc/self/fdinfo/${fd}`, "utf8");
    const id = /^mnt_id:\s+(\d+)$/m.exec(info)?.[1];
    if (id) return id;
  } catch {
    // An unverified mount must not trigger the privileged permission fallback.
  }
  throw new StorageUnavailable("Cannot verify the mount during removal");
}

/** Visit arbitrary filename bytes through the original open directory. */
export async function emptyPinnedDirectory(fd: number, present: () => boolean, parent: string) {
  let mount: string;
  {
    using scope = new DisposableStack();
    const pin = pinDirectory(scope, parent);
    if (!pin) throw new StorageUnavailable("Parent directory disappeared during removal");
    mount = removalMount(pin.fd);
  }
  let count = 0;
  async function pause(fd: number, current: () => boolean) {
    const stamp = fstatSync(fd, { bigint: true }).ctimeNs;
    await setImmediate();
    if (!current() || fstatSync(fd, { bigint: true }).ctimeNs !== stamp)
      throw new StorageUnavailable("Directory changed during removal");
  }
  async function walk(fd: number, current: () => boolean): Promise<void> {
    const base = `/proc/self/fd/${fd}`;
    if (removalMount(fd) !== mount) throw new StorageUnavailable("Mount changed during removal");
    using restore = new DisposableStack();
    const stat = fstatSync(fd);
    const mode = stat.mode & 0o7777;
    if (stat.uid === process.geteuid?.() && (mode & 0o300) !== 0o300) {
      if (!current()) throw new StorageUnavailable("Directory changed during removal");
      // Only the directory being emptied needs write and search. Its name may move before rmdir.
      fchmodSync(fd, mode | 0o300);
      restore.defer(() => {
        const after = fstatSync(fd);
        if (after.uid === stat.uid && (after.mode & 0o7777) === (mode | 0o300))
          fchmodSync(fd, mode);
      });
    }
    for (const entry of removalEntries(base)) {
      const path = Buffer.from(`${base}/${entry.name}`, "latin1");
      // Never resume from an unverified name. Unlink files now and pin directories before yielding.
      if (!entry.isDirectory()) {
        unlinkSync(path);
        if (++count % REMOVAL_BATCH === 0) await pause(fd, current);
        continue;
      }
      using scope = new DisposableStack();
      const child = pinDirectory(scope, path, true);
      if (!child) continue;
      const matches = () => directoryIdentity(path) === child.identity;
      const valid = () => current() && matches();
      if (++count % REMOVAL_BATCH === 0) await pause(fd, valid);
      await walk(child.fd, valid);
      if (!matches()) throw new StorageUnavailable("Child directory changed during removal");
      rmdirSync(path);
    }
  }
  await walk(fd, present);
}

export function holdDirectory(scope: DisposableStack, path: string, allowMissing = false) {
  const pin = pinDirectory(scope, path, allowMissing);
  return (current = path) => {
    try {
      if (directoryIdentity(current) === pin?.identity) return pin;
    } catch {
      // A link or a file in place of the original directory also blocks publication.
    }
    throw new StorageUnavailable(`${current}: directory changed during synchronization`);
  };
}

/** Discard an unpublished transfer using its original handle, including read-only subtrees. */
export async function discardStaging(path: string, check: () => ReturnType<typeof pinDirectory>) {
  const pin = check();
  if (!pin) return;
  if (directoryIdentity(`/proc/self/fd/${pin.fd}`, true) !== pin.identity) {
    await rm(path, { recursive: true, force: true });
    return;
  }
  const current = () => check()?.identity === pin.identity;
  await emptyPinnedDirectory(pin.fd, current, dirname(path));
  if (current()) rmdirSync(path);
}

export function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  if (!st.isDirectory() || st.uid !== process.getuid?.())
    throw new Error(`${dir}: expected a private directory owned by the current user`);
}

/** Open without truncation, then verify the descriptor before a log writer can use it. */
export function openPrivateAppend(file: string, mode: "append" | "existing" | "create" = "append") {
  const flags =
    constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const create = mode === "existing" ? 0 : constants.O_CREAT;
  const fd = openSync(file, flags | create | (mode === "create" ? constants.O_EXCL : 0), 0o600);
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || Number(stat.uid) !== process.getuid?.())
      throw new Error(`${file}: expected a private regular file`);
    return { fd, stat };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

/** Stage a complete record before claiming a missing name. A lock may retry after stale-owner removal. */
export function preparePrivateRecord(
  scope: DisposableStack,
  file: string,
  text: string,
  nonce: string = randomUUID(),
): () => boolean {
  const tmp = `${file}.${nonce}`;
  const { fd, stat } = openPrivateAppend(tmp, "create");
  function ownsCandidate() {
    const current = lstatSync(tmp, { bigint: true, throwIfNoEntry: false });
    return current?.dev === stat.dev && current.ino === stat.ino;
  }
  scope.defer(() => {
    if (ownsCandidate()) unlinkSync(tmp);
  });
  try {
    writeFileSync(fd, text);
  } finally {
    closeSync(fd);
  }
  return () => {
    if (!ownsCandidate()) throw new Error(`${tmp}: record changed before publication`);
    try {
      linkSync(tmp, file);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    }
  };
}

/** JSON escapes can encode a lone surrogate even in an otherwise valid UTF-8 file. */
export function validAbsolutePath(value: string): boolean {
  return isAbsolute(value) && value.isWellFormed() && !value.includes("\0");
}

export class InvalidUtf8Error extends Error {}

/** Never replace undecodable bytes when updating another setting. */
export function readUtf8Record(fd: number, file: string): string {
  const bytes = readFileSync(fd);
  if (!isUtf8(bytes)) throw new InvalidUtf8Error(`${file}: expected valid UTF-8`);
  return bytes.toString("utf8");
}

/** Coordination and registry files must never block the daemon on a pipe or follow a link. */
export function readPrivateRecord(file: string, kind: "record" | "registry" = "record"): string {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.uid !== process.getuid?.())
      throw new Error(`${file}: expected a regular file owned by the current user`);
    // The process lock briefly has two names while it is being acquired.
    if (kind === "record" && st.size > 65536) throw new Error(`${file}: record exceeds 64 KiB`);
    if (kind === "registry" && st.nlink !== 1)
      throw new Error(`${file}: expected a registry with no other links`);
    return readUtf8Record(fd, file);
  } finally {
    closeSync(fd);
  }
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

/** Pin the destination while a writer prepares a complete file in the same directory. */
export function stageFile(scope: DisposableStack, file: string) {
  const parent = dirname(file);
  // Resolve the selected directory alias (including an existing /proc/self/fd handle).
  const pinned = pinDirectory(scope, `${parent}/.`);
  if (!pinned) throw new StorageUnavailable(`${parent}: directory unavailable`);
  const sameParent = () => directoryIdentity(parent, true) === pinned.identity;
  const handle = `/proc/self/fd/${pinned.fd}`;
  const anchored = existsSync(handle) && directoryIdentity(handle, true) === pinned.identity;
  const target = anchored ? join(handle, basename(file)) : file;
  const tmp = `${dirname(target)}/.orbit-${randomUUID()}.tmp`;
  const version = () => lstatSync(target, { bigint: true, throwIfNoEntry: false });
  const original = version();
  let owner: BigIntStats | undefined;
  let written: BigIntStats | undefined;
  const candidate = () => {
    const st = lstatSync(tmp, { bigint: true, throwIfNoEntry: false });
    if (!st || st.dev !== owner?.dev || st.ino !== owner.ino) return;
    // After close the filesystem can immediately reuse the inode for a different file.
    if (written && (st.ctimeNs !== written.ctimeNs || st.size !== written.size)) return;
    return st;
  };
  scope.defer(() => {
    if (owner && (anchored || sameParent()) && candidate()) unlinkSync(tmp);
  });
  function verify(mode: "create" | "replace") {
    const current = sameParent() ? candidate() : undefined;
    const dest = mode === "replace" ? version() : undefined;
    if (
      !written ||
      current?.nlink !== 1n ||
      (mode === "replace" &&
        (dest?.dev !== original?.dev ||
          dest?.ino !== original?.ino ||
          dest?.ctimeNs !== original?.ctimeNs))
    )
      throw new StorageUnavailable(`${file}: file or directory changed before publication`);
  }
  function publish(mode: "create" | "replace") {
    verify(mode);
    if (mode === "create") {
      linkSync(tmp, target);
      // Linking changes ctime. Only remove the temporary name of the published inode.
      written = undefined;
    } else {
      renameSync(tmp, target);
      owner = undefined;
    }
  }
  return {
    tmp,
    original,
    track(fd: number, stat = fstatSync(fd, { bigint: true })) {
      owner = stat;
      return {
        [Symbol.dispose]() {
          written = fstatSync(fd, { bigint: true });
        },
      };
    },
    verify,
    publish,
  };
}

/** Replace `file` with a private (0600) file; a symlink at `file` is replaced, not written through. */
export function writePrivateFile(file: string, text: string, beforeRename?: () => void): void {
  using scope = new DisposableStack();
  const stage = stageFile(scope, file);
  const { fd, stat } = openPrivateAppend(stage.tmp, "create");
  try {
    {
      using _writing = stage.track(fd, stat);
      writeFileSync(fd, text);
      fchmodSync(fd, 0o600);
    }
    if (beforeRename) {
      // Keep the inode pinned if the callback replaces the temporary name.
      stage.verify("replace");
      beforeRename();
    }
  } finally {
    closeSync(fd);
  }
  stage.publish("replace");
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
