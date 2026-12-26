import {
  type BigIntStats,
  closeSync,
  fstatSync,
  ftruncateSync,
  lstatSync,
  writeFileSync,
} from "node:fs";
import { StorageUnavailable } from "../lib/errors.ts";
import { directoryIdentity, holdDirectory, openPrivateAppend } from "../lib/safe-fs.ts";
import type { RunService } from "../runs/service.ts";

function revision(stat?: BigIntStats) {
  return stat && [stat.dev, stat.ino, stat.birthtimeNs, stat.size, stat.mtimeNs].join(":");
}

/** The worker may take minutes to return a byte range. Never apply it to a different file. */
function mirrorFile(path: string, checkParent: () => void) {
  const inspect = () => {
    const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.nlink !== 1n || Number(stat.uid) !== process.getuid?.()))
      throw new Error(`${path}: expected a private regular file`);
    return stat;
  };
  let previous = inspect();
  const changed = () => new Error(`${path}: record changed during synchronization`);
  function check() {
    checkParent();
    if (revision(inspect()) !== revision(previous)) throw changed();
  }
  return (scope: DisposableStack) => {
    function acquire() {
      const { fd, stat } = openPrivateAppend(path, previous ? "existing" : "create");
      scope.defer(() => closeSync(fd));
      if (previous && revision(stat) !== revision(previous)) throw changed();
      return fd;
    }
    check();
    let held = previous ? acquire() : undefined;
    function update(bytes?: Buffer) {
      check();
      if (!bytes && !previous?.size) return;
      held ??= acquire();
      const fd = held;
      const before = previous?.size ?? 0n;
      try {
        if (bytes) writeFileSync(fd, bytes);
        else ftruncateSync(fd, 0);
      } finally {
        // A partial write can still advance the correct resume offset.
        previous = fstatSync(fd, { bigint: true });
      }
      if (previous.size !== (bytes ? before + BigInt(bytes.length) : 0n)) throw changed();
    }
    return {
      check,
      get size() {
        return Number(previous?.size ?? 0);
      },
      reset: () => update(),
      append: (bytes: Buffer) => update(bytes),
    };
  };
}

export function mirrorRecords(runs: RunService, id: string) {
  const dirs = runs.recordDirs(id, "orbit");
  const root = directoryIdentity(dirs.root);
  const orbit = directoryIdentity(dirs.orbit);
  if (!root || !orbit) throw new Error(`${id}: missing Run directory`);
  function checkParent() {
    runs.recordDirs(id, "orbit");
    if (directoryIdentity(dirs.root) !== root || directoryIdentity(dirs.orbit) !== orbit)
      throw new StorageUnavailable(`${id}: Run directory changed during synchronization`);
  }
  const openLog = mirrorFile(dirs.log, checkParent);
  const openMetrics = mirrorFile(dirs.metrics, checkParent);
  return (scope: DisposableStack) => {
    checkParent();
    holdDirectory(scope, dirs.root);
    holdDirectory(scope, dirs.orbit);
    const log = openLog(scope);
    const metrics = openMetrics(scope);
    return {
      log,
      metrics,
      output: dirs.output,
      checkParent,
      check() {
        log.check();
        metrics.check();
      },
    };
  };
}

export type MirrorRecords = ReturnType<ReturnType<typeof mirrorRecords>>;
export type MirrorFile = MirrorRecords["log"];
