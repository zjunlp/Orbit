import { closeSync, lstatSync, mkdirSync } from "node:fs";
import { checkedDataTree, type RunDirs } from "../config/paths.ts";
import type { Run } from "../contracts/index.ts";
import { StorageUnavailable } from "../lib/errors.ts";
import { nowIso } from "../lib/ids.ts";
import { directoryIdentity, openPrivateAppend } from "../lib/safe-fs.ts";
import { logIdentity } from "../records/index.ts";
import type { QueuedOutput, RunContext } from "./context.ts";
import { MANUAL_REASON } from "./placement.ts";

export function queuedRun(
  input: Pick<
    Run,
    "id" | "spec" | "node" | "code" | "origin" | "folder" | "submission" | "inferenceFree"
  >,
): Run {
  return {
    ...input,
    ...(input.spec.manual && { placement: { mode: "manual" } }),
    state: "queued",
    reason: input.spec.manual ? MANUAL_REASON : null,
    exitCode: null,
    image: input.spec.image ?? null,
    containerId: null,
    lease: null,
    proc: null,
    cleanup: "pending",
    checkpoint: null,
    remote: false,
    imageId: null,
    note: "",
    usage: null,
    trajectory: null,
    tokens: null,
    services: [],
    after: null,
    phases: [],
    stopRequested: null,
    sizeBytes: null,
    createdAt: nowIso(),
    startedAt: null,
    endedAt: null,
  };
}

function checkLog(path: string, mode: "create" | "existing"): string {
  const { fd, stat } = openPrivateAppend(path, mode);
  closeSync(fd);
  return logIdentity(stat);
}

/** Reserve the log inode for readers even while a Run waits for resources. */
export function initializeRun(dirs: RunDirs, options: { deferOutput?: boolean } = {}): string {
  const log = checkLog(dirs.log, "create");
  if (!options.deferOutput) prepareRunOutput(dirs);
  return log;
}

/** Reuse restored and requeued output. Never recreate the Run root or truncate its metrics. */
export function prepareRunOutput(dirs: RunDirs, reserved?: QueuedOutput): void {
  const root = directoryIdentity(dirs.root);
  if (!root || (reserved && root !== reserved.root)) throw new Error("Run directory unavailable");
  const log = checkLog(dirs.log, "existing");
  if (reserved && log !== reserved.log) throw new Error("Run log changed while queued");
  for (const dir of [dirs.orbit, dirs.output]) if (!directoryIdentity(dir)) mkdirSync(dir);
  // A checkpoint can intentionally leave read-only evidence for a resumed command.
  const metrics = lstatSync(dirs.metrics, { throwIfNoEntry: false });
  if (!metrics) closeSync(openPrivateAppend(dirs.metrics, "create").fd);
  else if (!metrics.isFile() || metrics.nlink !== 1 || metrics.uid !== process.getuid?.())
    throw new Error("Expected Run metrics to be a private regular file");
}

/** Called only after allocation succeeds and before committing a lease or a remote placement. */
export function prepareDispatch(ctx: RunContext, run: Run): boolean {
  try {
    prepareRunOutput(ctx.dirs(run.id), ctx.queuedOutputs.get(run.id));
    return true;
  } catch {
    const reason =
      "Run output unavailable. Check the original Run directory and log, permissions and free space.";
    if (run.reason !== reason || run.queue) {
      run.reason = reason;
      delete run.queue;
      ctx.save(run, "waiting", reason);
    }
    return false;
  }
}

/** Called in the acceptance transaction for local and worker Runs. */
export function insertRun(
  ctx: RunContext,
  run: Run,
  keep: () => void,
  reserved: QueuedOutput,
  message: string,
): void {
  checkedDataTree(ctx.paths, "runs");
  if (directoryIdentity(ctx.dirs(run.id).root) !== reserved.root)
    throw new StorageUnavailable("Run directory changed during submission");
  ctx.store.putRun(run, "create");
  ctx.store.afterCommit(() => {
    keep();
    ctx.queuedOutputs.set(run.id, reserved);
  });
  ctx.changed(run, ctx.store.addEvent(run.id, "submitted", message));
}
