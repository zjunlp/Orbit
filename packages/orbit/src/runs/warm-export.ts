import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import {
  isTerminal,
  type WarmBundleExportInput,
  WarmBundleExportRequest,
  WarmBundleExportResult,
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
    ctx.save(
      run,
      "warm_export",
      `captured ${requestId}/${request.path} at ${result.capturedAt}; bundle ${result.bundleDigest}; ${result.directory}; development capture, not gate or editor evidence`,
    );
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
