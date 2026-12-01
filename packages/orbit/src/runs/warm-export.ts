import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import {
  isTerminal,
  type WarmBundleExportHistory,
  type WarmBundleExportHistoryInput,
  WarmBundleExportHistoryQuery,
  type WarmBundleExportInput,
  WarmBundleExportRequest,
  WarmBundleExportResult,
  type WarmBundleRecoveryInput,
  WarmBundleRecoveryRequest,
  type WarmBundleRecoveryResult,
} from "../contracts/index.ts";
import { inspectBundle } from "../lib/bundle.ts";
import { nowIso } from "../lib/ids.ts";
import type { RunContext } from "./context.ts";
import { NotFoundError, UserError } from "./errors.ts";
import { getWarm } from "./warm.ts";

type Context = Pick<RunContext, "dirs" | "mustGet" | "save" | "paths">;
const inside = (root: string, path: string) => path === root || path.startsWith(root + sep);

/** Capture current bytes while no command can be submitted on the daemon's synchronous turn. */
export function exportWarmBundle(
  ctx: Context,
  id: string,
  requestId: string,
  input: WarmBundleExportInput,
): WarmBundleExportResult {
  const request = WarmBundleExportRequest.parse(input);
  const run = getWarm(ctx, id);
  const status = run.warm;
  if (run.remote || !status) throw new UserError("bundle export requires a local warm environment");
  if (run.state === "lost" || status.steps.some((step) => step.state === "lost"))
    throw new UserError("uncertain command execution prevents bundle export");
  if (status.steps.some((step) => step.state === "pending" || step.state === "running"))
    throw new UserError("wait for every warm command to finish before exporting a bundle");
  if (
    isTerminal(run.state)
      ? run.cleanup !== "done"
      : run.state !== "running" ||
        !status.readyAt ||
        !run.containerId ||
        run.stopRequested ||
        status.closing
  )
    throw new UserError(
      "bundle export requires an idle environment or a finished Run with confirmed cleanup",
    );
  const step = status.steps.find((item) => item.requestId === requestId);
  if (!step) throw new NotFoundError("warm command not found");
  if (step.state !== "succeeded")
    throw new UserError("only a successful warm command can export a bundle");

  const output = realpathSync(ctx.dirs(id).output);
  const stepOutput = join(output, "warm", String(step.index).padStart(4, "0"), "output");
  const source = join(stepOutput, request.path);
  let at = output;
  for (const part of relative(output, source).split(sep)) {
    at = join(at, part);
    const stat = lstatSync(at, { throwIfNoEntry: false });
    if (!stat?.isDirectory() || stat.isSymbolicLink())
      throw new UserError(
        "bundle source must be a real directory inside this command's output; symlinks are not allowed",
      );
  }
  let out: string;
  try {
    out = join(realpathSync(dirname(resolve(request.out))), basename(resolve(request.out)));
    if (!lstatSync(dirname(out)).isDirectory()) throw new Error("not a directory");
  } catch {
    throw new UserError("export output parent must be an existing directory on the daemon host");
  }
  for (const protectedPath of [ctx.paths.home, ctx.paths.data]) {
    const root = realpathSync(protectedPath);
    if (inside(root, out)) throw new UserError("export outside Orbit's home and data directories");
  }
  if (lstatSync(out, { throwIfNoEntry: false }))
    throw new UserError("export output already exists; choose a new directory");
  const captured: { file: string; data: Buffer; mode: number }[] = [];
  const inspect = { confined: true, confinedTo: stepOutput, rejectLinks: true };
  let snapshot: ReturnType<typeof inspectBundle>;
  try {
    snapshot = inspectBundle(
      source,
      (file, data, mode) => captured.push({ file, data, mode }),
      inspect,
    );
    if (!snapshot.files) throw new Error("method bundle has no files");
    if (request.expectedDigest && snapshot.digest !== request.expectedDigest)
      throw new Error(
        "method bundle digest differs from expectedDigest; source contents may have changed",
      );
  } catch (error) {
    throw new UserError((error as Error).message);
  }

  const stage = mkdtempSync(join(dirname(out), ".orbit-warm-export-"));
  chmodSync(stage, 0o700);
  const directories = new Set([stage]);
  let reserved: { dev: number; ino: number } | undefined;
  let published = false;
  try {
    const bundle = join(stage, "bundle");
    mkdirSync(bundle, { mode: 0o700 });
    directories.add(bundle);
    for (const { file, data, mode } of captured) {
      const target = join(bundle, file);
      if (!inside(bundle, target)) throw new UserError("unsafe bundle path");
      let dir = bundle;
      for (const part of relative(bundle, dirname(target)).split(sep).filter(Boolean)) {
        dir = join(dir, part);
        if (!directories.has(dir)) {
          mkdirSync(dir, { mode: 0o700 });
          directories.add(dir);
        }
      }
      const permissions = 0o400 | (mode & 0o111);
      writeFileSync(target, data, { mode: permissions, flag: "wx" });
      chmodSync(target, permissions);
    }
    if (inspectBundle(source, undefined, inspect).digest !== snapshot.digest)
      throw new UserError(
        "method bundle changed during capture; retry while the environment is idle",
      );
    if (
      inspectBundle(bundle, undefined, { confined: true, rejectLinks: true }).digest !==
      snapshot.digest
    )
      throw new UserError("captured bundle digest mismatch");
    const result = WarmBundleExportResult.parse({
      version: 1,
      runId: id,
      requestId,
      path: request.path,
      out,
      directory: join(out, "bundle"),
      manifest: join(out, "export.json"),
      bundleDigest: snapshot.digest,
      files: snapshot.files,
      bytes: snapshot.bytes,
      capturedAt: nowIso(),
    });
    writeFileSync(join(stage, "export.json"), `${JSON.stringify(result, null, 2)}\n`, {
      mode: 0o400,
      flag: "wx",
    });
    for (const dir of [...directories].reverse()) chmodSync(dir, 0o500);
    mkdirSync(out, { mode: 0o700 });
    const own = lstatSync(out);
    reserved = { dev: own.dev, ino: own.ino };
    const current = lstatSync(out);
    if (
      !current.isDirectory() ||
      current.dev !== reserved.dev ||
      current.ino !== reserved.ino ||
      readdirSync(out).length
    )
      throw new UserError("export output changed during publication");
    renameSync(stage, out);
    published = true;
    ctx.save(run, "warm_export", JSON.stringify(result));
    return result;
  } catch (error) {
    throw new UserError((error as Error).message);
  } finally {
    if (!published) {
      for (const dir of directories) {
        try {
          chmodSync(dir, 0o700);
        } catch {}
      }
      rmSync(stage, { recursive: true, force: true });
      const current = lstatSync(out, { throwIfNoEntry: false });
      if (
        reserved &&
        current?.isDirectory() &&
        current.dev === reserved.dev &&
        current.ino === reserved.ino &&
        !readdirSync(out).length
      )
        rmdirSync(out);
    }
  }
}

type ReadContext = Pick<RunContext, "mustGet" | "store" | "paths">;

function localWarm(ctx: ReadContext, id: string) {
  const run = ctx.mustGet(id);
  if (!run.spec.warm || run.remote)
    throw new UserError("candidate history and recovery require a local warm environment");
  return run;
}

function eventReceipt(message: string, id: string): WarmBundleExportResult | null {
  try {
    const result = WarmBundleExportResult.safeParse(JSON.parse(message));
    return result.success && result.data.runId === id ? result.data : null;
  } catch {
    return null;
  }
}

/** Events index captures; listing them never reads the exported host directories. */
export function warmBundleExports(
  ctx: ReadContext,
  id: string,
  input: WarmBundleExportHistoryInput = {},
): WarmBundleExportHistory {
  localWarm(ctx, id);
  const query = WarmBundleExportHistoryQuery.parse(input);
  const rows = ctx.store.eventsPage(id, {
    kind: "warm_export",
    before: query.before,
    limit: query.limit + 1,
  });
  const entries = rows.slice(0, query.limit).map((event) => ({
    seq: event.seq,
    at: event.at,
    message: event.message,
    receipt: eventReceipt(event.message, id),
  }));
  return { entries, nextBefore: rows.length > query.limit ? (entries.at(-1)?.seq ?? null) : null };
}

function sameFile(a: ReturnType<typeof fstatSync>, b: ReturnType<typeof fstatSync>) {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mode === b.mode &&
    a.mtimeMs === b.mtimeMs &&
    a.ctimeMs === b.ctimeMs &&
    a.nlink === b.nlink
  );
}

function readReceipt(file: string) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const before = fstatSync(fd);
    if (!before.isFile() || before.nlink !== 1 || before.size > 32 * 1024)
      throw new UserError(
        "candidate receipt must be a regular file of at most 32 KiB without links",
      );
    if (realpathSync(`/proc/self/fd/${fd}`) !== file)
      throw new UserError("candidate receipt path changed while opening");
    const buffer = Buffer.alloc(before.size + 1);
    let used = 0;
    while (used < buffer.length) {
      const count = readSync(fd, buffer, used, buffer.length - used, used);
      if (!count) break;
      used += count;
    }
    if (used !== before.size || !sameFile(before, fstatSync(fd)))
      throw new UserError("candidate receipt changed while reading");
    try {
      const receipt = WarmBundleExportResult.parse(
        JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, used))),
      );
      return { receipt, stat: before };
    } catch {
      throw new UserError("candidate receipt is not a valid Orbit export receipt");
    }
  } finally {
    closeSync(fd);
  }
}

function captureEvent(ctx: ReadContext, id: string, out: string, eventSeq?: number) {
  if (eventSeq !== undefined) {
    const event = ctx.store.eventsPage(id, {
      kind: "warm_export",
      before: eventSeq + 1,
      limit: 1,
    })[0];
    if (!event || event.seq !== eventSeq)
      throw new NotFoundError("candidate capture event not found");
    const receipt = eventReceipt(event.message, id);
    if (!receipt)
      throw new UserError(
        "legacy capture event has no structured receipt; recover using its directory",
      );
    return { seq: event.seq, receipt };
  }
  let before: number | undefined;
  for (let page = 0; page < 100; page++) {
    const events = ctx.store.eventsPage(id, { kind: "warm_export", before, limit: 100 });
    for (const event of events) {
      const receipt = eventReceipt(event.message, id);
      if (receipt?.out === out) return { seq: event.seq, receipt };
    }
    if (events.length < 100) return null;
    before = events.at(-1)?.seq;
  }
  throw new UserError("too many capture events to match this directory; select a history entry");
}

/** Validate an existing independent copy, even if its original environment later became busy or lost. */
export function recoverWarmBundle(
  ctx: ReadContext,
  id: string,
  requestId: string,
  input: WarmBundleRecoveryInput,
): WarmBundleRecoveryResult {
  const request = WarmBundleRecoveryRequest.parse(input);
  const run = localWarm(ctx, id);
  const step = run.warm?.steps.find((item) => item.requestId === requestId);
  if (!step) throw new NotFoundError("warm command not found");
  if (step.state !== "succeeded")
    throw new UserError("candidate receipt must belong to a successful warm command");
  try {
    const out = request.out;
    if (resolve(out) !== out || realpathSync(out) !== out)
      throw new UserError("candidate directory must be canonical and have no symlinks");
    const directoryStat = lstatSync(out);
    if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink())
      throw new UserError("candidate directory must be a real directory");
    for (const protectedPath of [ctx.paths.home, ctx.paths.data])
      if (inside(realpathSync(protectedPath), out))
        throw new UserError("recover candidates outside Orbit's home and data directories");
    const manifest = join(out, "export.json");
    const { receipt, stat } = readReceipt(manifest);
    if (receipt.runId !== id || receipt.requestId !== requestId || receipt.out !== out)
      throw new UserError("candidate receipt does not match this Run, command or directory");
    const event = captureEvent(ctx, id, out, request.eventSeq);
    if (event && JSON.stringify(event.receipt) !== JSON.stringify(receipt))
      throw new UserError("candidate receipt differs from its recorded capture event");
    const actual = inspectBundle(receipt.directory, undefined, {
      confined: true,
      confinedTo: out,
      rejectLinks: true,
    });
    if (
      actual.digest !== receipt.bundleDigest ||
      actual.files !== receipt.files ||
      actual.bytes !== receipt.bytes
    )
      throw new UserError(
        "saved candidate content differs from its receipt (digest, file count or bytes)",
      );
    if (!sameFile(stat, lstatSync(manifest)) || !sameFile(directoryStat, lstatSync(out)))
      throw new UserError("candidate directory or receipt changed during verification");
    return { receipt, eventSeq: event?.seq ?? null, checkedAt: nowIso() };
  } catch (error) {
    if (error instanceof UserError || error instanceof NotFoundError) throw error;
    throw new UserError(`cannot verify candidate receipt: ${(error as Error).message}`);
  }
}
