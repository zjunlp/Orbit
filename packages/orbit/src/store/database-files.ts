import { randomUUID } from "node:crypto";
import {
  type BigIntStats,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  unlinkSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DaemonStartupError } from "../lib/errors.ts";
import { ensurePrivateDir, holdDirectory, openPrivateAppend } from "../lib/safe-fs.ts";

const companions = ["-wal", "-shm", "-journal"];
// The first migration backups used a UUID suffix before switching to one per version.
const savedBackup =
  /^v[1-9]\d*(?:-[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12})?\.sqlite(?:-(?:wal|shm|journal))?$/;

function privateFile(file: string) {
  const st = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (st && (!st.isFile() || st.nlink !== 1n || Number(st.uid) !== process.getuid?.()))
    throw new DaemonStartupError(
      `${file}: expected a private regular file owned by the current user`,
    );
  return st;
}

// Opening even an empty WAL database through SQLite can create or replace its sidecars.
function headerVersion(file: string, st: BigIntStats): number | null {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const current = fstatSync(fd, { bigint: true });
    const header = Buffer.alloc(64);
    if (
      current.dev !== st.dev ||
      current.ino !== st.ino ||
      readSync(fd, header, 0, header.length, 0) !== header.length ||
      header.toString("latin1", 0, 16) !== "SQLite format 3\0"
    )
      return null;
    return header.readInt32BE(60);
  } finally {
    closeSync(fd);
  }
}

// Early releases enabled WAL before the first migration. Its commit can exist only in the WAL.
function hasInitialCommit(file: string): boolean {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return Number(db.prepare("PRAGMA user_version").get()?.user_version) > 0;
  } finally {
    db.close();
  }
}

/** Check surviving history before SQLite can initialize a new database. */
export function prepareDatabase(file: string, beforeCreate?: () => void): void {
  const main = privateFile(file);
  const sidecars = companions.map((suffix) => ({ suffix, st: privateFile(file + suffix) }));
  if (main?.size) {
    const version = headerVersion(file, main);
    if (version === null)
      throw new DaemonStartupError(
        `Orbit could not open or upgrade ${file}. Preserve the database, its SQLite sidecars and backups together.`,
      );
    if (version !== 0) return;
    const wal = sidecars.find(({ suffix }) => suffix === "-wal")?.st;
    if (wal && wal.size >= 512n && hasInitialCommit(file)) return;
  }
  const survivor = sidecars.find(({ st }) => st);
  if (survivor)
    throw new DaemonStartupError(
      `${file} is missing or empty but ${survivor.suffix} remains. Keep all SQLite files together and restore the matching database before starting Orbit.`,
    );
  const directory = `${file}.backups`;
  const st = lstatSync(directory, { throwIfNoEntry: false });
  if (st && (!st.isDirectory() || readdirSync(directory).some((name) => savedBackup.test(name))))
    throw new DaemonStartupError(
      `${file} is missing or empty. Check the migration backups at ${directory} and restore the matching Orbit home before starting.`,
    );
  beforeCreate?.();
  if (!main) closeSync(openSync(file, "wx", 0o600));
}

function conflict(backup: string, cause?: unknown) {
  return new DaemonStartupError(
    `Cannot replace migration backup ${backup}. Close database viewers and move the existing backup and any -wal, -shm or -journal files together to a separate directory before retrying.`,
    { cause },
  );
}

function backupVersion(backup: string, version: number) {
  if (companions.some((suffix) => lstatSync(backup + suffix, { throwIfNoEntry: false })))
    throw conflict(backup);
  const st = lstatSync(backup, { bigint: true, throwIfNoEntry: false });
  if (!st) return;
  if (!st.isFile() || st.size < 512n || st.nlink !== 1n || Number(st.uid) !== process.getuid?.())
    throw conflict(backup);
  try {
    if (headerVersion(backup, st) === version) return `${st.dev}:${st.ino}:${st.ctimeNs}`;
  } catch (cause) {
    throw conflict(backup, cause);
  }
  throw conflict(backup);
}

// A killed VACUUM can leave an incomplete snapshot and its journal. Only retire this
// version's private staging files after a new, validated backup has been published.
const partialName =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.partial$/;

function discardInterrupted(directory: string, version: number, checkDirectory: () => void) {
  const prefix = `v${version}.sqlite.`;
  for (const name of readdirSync(directory)) {
    if (!name.startsWith(prefix) || !partialName.test(name.slice(prefix.length))) continue;
    checkDirectory();
    const base = join(directory, name);
    const group = [...companions.map((suffix) => base + suffix), base];
    const files = group.map((path) => ({ path, st: lstatSync(path, { throwIfNoEntry: false }) }));
    if (
      files.some(
        ({ st }) => st && (!st.isFile() || st.nlink !== 1 || st.uid !== process.getuid?.()),
      )
    )
      continue;
    for (const { path, st } of files) {
      if (!st) continue;
      checkDirectory();
      const current = lstatSync(path, { throwIfNoEntry: false });
      if (current?.dev !== st.dev || current.ino !== st.ino || current.ctimeMs !== st.ctimeMs)
        break;
      unlinkSync(path);
    }
  }
}

export function migrationBackup(db: DatabaseSync, file: string, version: number): string {
  const directory = `${file}.backups`;
  try {
    ensurePrivateDir(directory);
  } catch (cause) {
    throw new DaemonStartupError(
      `Cannot prepare migration backups at ${directory}. Use a writable private directory owned by your account and check available space.`,
      { cause },
    );
  }
  using scope = new DisposableStack();
  const checkDirectory = holdDirectory(scope, directory);
  const pin = checkDirectory();
  if (!pin) throw new DaemonStartupError(`${directory}: migration backup directory unavailable`);
  fchmodSync(pin.fd, 0o700);
  const backup = join(directory, `v${version}.sqlite`);
  const previous = backupVersion(backup, version);
  const partial = `${backup}.${randomUUID()}.partial`;
  const { fd, stat } = openPrivateAppend(partial, "create");
  scope.defer(() => closeSync(fd));
  const original = () => {
    checkDirectory();
    const st = lstatSync(partial, { bigint: true, throwIfNoEntry: false });
    return st?.dev === stat.dev && st.ino === stat.ino && st.nlink === 1n;
  };
  let published = false;
  scope.defer(() => {
    if (!published && original()) unlinkSync(partial);
  });
  // VACUUM captures committed WAL pages. Copying only the main file would miss them.
  db.prepare("VACUUM INTO ?").run(partial);
  if (!original()) throw conflict(backup);
  fchmodSync(fd, 0o600);
  fsyncSync(fd);
  const written = fstatSync(fd, { bigint: true });
  const restored = new DatabaseSync(partial, { readOnly: true });
  try {
    const integrity = restored.prepare("PRAGMA integrity_check").all();
    if (
      integrity.length !== 1 ||
      integrity[0]?.integrity_check !== "ok" ||
      restored.prepare("PRAGMA user_version").get()?.user_version !== version
    )
      throw new DaemonStartupError(
        "Migration backup failed restore validation. Check storage before retrying.",
      );
  } finally {
    restored.close();
  }
  if (
    !original() ||
    fstatSync(fd, { bigint: true }).ctimeNs !== written.ctimeNs ||
    backupVersion(backup, version) !== previous
  )
    throw conflict(backup);
  renameSync(partial, backup);
  published = true;
  discardInterrupted(directory, version, checkDirectory);
  return backup;
}
