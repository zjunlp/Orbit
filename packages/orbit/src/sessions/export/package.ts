// Trajectory export packages: the selected Runs' ATIF trajectories, redacted and checked for secrets,
// with a manifest, license notice and media, written atomically to the destination.
import { createHash } from "node:crypto";
import {
  type BigIntStats,
  closeSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFile,
} from "node:fs";
import { realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import {
  type AtifTrajectory,
  type EvidenceSample,
  type ExportTrialContext,
  type Run,
  TrajectoryExportManifest,
  type TrajectoryExportRequest,
  type TrajectoryExportResult,
} from "../../contracts/index.ts";
import { StorageUnavailable, UserError } from "../../lib/errors.ts";
import type { Redactor } from "../../lib/redact.ts";
import { directoryIdentity, holdDirectory, openPrivateAppend } from "../../lib/safe-fs.ts";
import { VERSION } from "../../lib/version.ts";
import { trajectoryTokens } from "../tokens.ts";
import { trajectoryDigest } from "../trajectory.ts";
import { chatTrajectories, trajectoryCounts, trajectoryMedia } from "./convert.ts";
import { deliverTrajectory } from "./deliver.ts";
import { assertNoSecrets, redactExport } from "./security.ts";

export const TRAJECTORY_LICENSE_NOTICE =
  "Trajectories may contain upstream benchmark content and model-generated content. Check applicable licenses before redistribution.";
const MAX_EXPORT_BYTES = 1024 * 1024 * 1024;
const MAX_MEDIA_BYTES = 32 * 1024 * 1024;
const write = promisify(writeFile);
interface ExportDeps {
  /** `trajectory`: the digest a report pinned (null: none was saved), absent for the current one. */
  selected: { run: Run; contexts: ExportTrialContext[]; trajectory?: string | null }[];
  protectedRoots: string[];
  trajectory: (run: Run, digest?: string) => Promise<AtifTrajectory | null>;
  media: (run: Run, path: string) => Promise<ReadableStream<Uint8Array> | null>;
  redactor: (run?: Run) => Redactor;
  /** `samples.jsonl` rows in report order, when scores or other evidence kinds were included. */
  samples?: AsyncIterable<EvidenceSample[]>;
  signal?: AbortSignal;
}

/** Pin the roots. Stamps for closed files and folders keep descriptor use independent of Run count. */
function createStage(scope: DisposableStack, out: string, checkParent: () => void) {
  function holdNew(path: string) {
    const identity = directoryIdentity(path);
    try {
      return holdDirectory(scope, path);
    } catch (error) {
      // A descriptor limit can be reached after mkdir succeeds.
      checkParent();
      if (identity && directoryIdentity(path) === identity) rmdirSync(path);
      throw error;
    }
  }
  checkParent();
  if (lstatSync(out, { throwIfNoEntry: false }))
    throw new UserError("export output already exists; choose a new directory");
  const stage = mkdtempSync(join(dirname(out), ".orbit-trajectory-export-"));
  const checkStage = holdNew(stage);
  const entries = new Map<string, { stamp: string; directory: boolean }>();
  const stamp = (st: BigIntStats) => `${st.dev}:${st.ino}:${st.ctimeNs}`;
  function record(path: string, st = lstatSync(path, { bigint: true })) {
    entries.set(path, { stamp: stamp(st), directory: st.isDirectory() });
  }
  record(stage);
  function check(path: string) {
    const st = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (!st || stamp(st) !== entries.get(path)?.stamp)
      throw new StorageUnavailable(`${path}: export changed during transfer`);
  }
  function verify() {
    checkParent();
    checkStage();
    // Parents precede their children, including earlier Runs that have already been closed.
    for (const path of entries.keys()) check(path);
  }
  function createWriter(files: DisposableStack, path: string) {
    checkParent();
    checkStage();
    check(stage);
    let dir = stage;
    for (const part of path.split("/").slice(0, -1)) {
      const next = join(dir, part);
      if (entries.has(next)) check(next);
      else {
        mkdirSync(next, { mode: 0o700 });
        record(dir);
        record(next);
      }
      dir = next;
    }
    const file = join(stage, path);
    const { fd, stat } = openPrivateAppend(file, "create");
    files.defer(() => closeSync(fd));
    record(dir);
    record(file, stat);
    return async (data: Buffer) => {
      checkParent();
      checkStage();
      check(file);
      try {
        await write(fd, data);
      } finally {
        record(file, fstatSync(fd, { bigint: true }));
      }
    };
  }
  let published = false;
  function publish() {
    verify();
    mkdirSync(out, { mode: 0o700 });
    const checkReservation = holdNew(out);
    try {
      checkParent();
      checkStage();
      checkReservation();
      renameSync(stage, out);
      published = true;
    } finally {
      if (!published) {
        checkParent();
        checkReservation();
        rmdirSync(out);
      }
    }
    checkParent();
    checkStage(out);
  }
  function discard() {
    if (published) return;
    try {
      verify();
    } catch {
      // Preserve the original failure and leave any replacement tree untouched.
      return;
    }
    for (const [path, entry] of [...entries].reverse()) {
      if (entry.directory) rmdirSync(path);
      else unlinkSync(path);
    }
  }
  return { createWriter, publish, discard };
}

/** Daemon-owned export, using the same trajectory and media loaders for local and worker Runs. */
export async function exportTrajectories(
  request: TrajectoryExportRequest,
  deps: ExportDeps,
): Promise<TrajectoryExportResult> {
  if (!isAbsolute(request.out))
    throw new UserError("export output must be an absolute path on the daemon host");
  const target = resolve(request.out);
  const out = join(realpathSync(dirname(target)), basename(target));
  using scope = new DisposableStack();
  const checkParent = holdDirectory(scope, dirname(out));
  for (const root of deps.protectedRoots) {
    const actual = await realpath(root).catch(() => resolve(root));
    if (out === actual || out.startsWith(actual + sep))
      throw new UserError("export outside Orbit's home and data directories");
  }
  deps.signal?.throwIfAborted();
  const stage = createStage(scope, out, checkParent);
  let total = 0;
  const files: TrajectoryExportManifest["files"] = [];
  const entries: TrajectoryExportManifest["entries"] = [];
  const redactions: string[] = [];
  const { out: _out, ...originalFilters } = request;
  let filters: unknown = originalFilters;
  const budget = (bytes: number) => {
    total += bytes;
    if (total > MAX_EXPORT_BYTES) throw new UserError("export exceeds 1 GiB; narrow the selection");
    deps.signal?.throwIfAborted();
  };
  const createWriter = (file: DisposableStack, path: string) => {
    const writePayload = stage.createWriter(file, path);
    const hash = createHash("sha256");
    let bytes = 0;
    file.defer(() => files.push({ path, bytes, sha256: hash.digest("hex") }));
    return async (data: Buffer) => {
      budget(data.length);
      await writePayload(data);
      hash.update(data);
      bytes += data.length;
    };
  };
  const save = async (path: string, data: Buffer) => {
    using file = new DisposableStack();
    const write = createWriter(file, path);
    await write(data);
  };
  const json = (value: unknown, path: string, redactor: Redactor) => {
    const clean = redactExport(value, redactor);
    assertNoSecrets(clean, path);
    return `${JSON.stringify(clean)}\n`;
  };
  let sampleCount = 0;
  try {
    using datasetFile = new DisposableStack();
    const writeDataset =
      request.format === "chat-jsonl" && deps.selected.length
        ? createWriter(datasetFile, "dataset.jsonl")
        : null;
    for (const [index, { run, contexts, trajectory: pin }] of deps.selected.entries()) {
      deps.signal?.throwIfAborted();
      const redactor = deps.redactor(run);
      if (pin === null)
        throw new UserError(`Run ${run.id} had no Agent trajectory when the report was published`);
      const source = await deps.trajectory(run, pin);
      if (!source)
        throw new UserError(
          pin
            ? `Run ${run.id} no longer has the trajectory version its report pinned`
            : `Run ${run.id} has no Agent trajectory`,
        );
      const trajectory = deliverTrajectory(
        source,
        request,
        redactor,
        `entries[${index}].trajectory`,
        redactions,
      );
      const directory = `runs/${index + 1}`;
      for (const path of trajectoryMedia(trajectory)) {
        const body = await deps.media(run, path);
        if (!body) throw new UserError(`Run ${run.id} media unavailable`);
        const reader = body.getReader();
        const chunks: Uint8Array[] = [];
        let bytes = 0;
        try {
          for (;;) {
            deps.signal?.throwIfAborted();
            const chunk = await reader.read();
            if (chunk.done) break;
            bytes += chunk.value.length;
            if (bytes > MAX_MEDIA_BYTES || total + bytes > MAX_EXPORT_BYTES)
              throw new UserError("trajectory media exceeds export limit");
            chunks.push(chunk.value);
          }
        } finally {
          await reader.cancel().catch(() => {});
          reader.releaseLock();
        }
        const data = Buffer.concat(chunks);
        const text = data.toString("utf8");
        if (redactor.apply(text) !== text)
          throw new UserError(`secret in media at entries[${index}].${path}`);
        assertNoSecrets(text, `entries[${index}].${path}`);
        if (createHash("sha256").update(data).digest("hex") !== basename(path).split(".")[0])
          throw new UserError(`media hash mismatch at entries[${index}].${path}`);
        await save(`${directory}/${path}`, data);
      }
      const path = request.format === "atif" ? `${directory}/trajectory.json` : "dataset.jsonl";
      if (writeDataset) {
        for (const row of chatTrajectories(trajectory, run.id, directory)) {
          const line = Buffer.from(json(row, `entries[${index}].messages`, redactor));
          await writeDataset(line);
        }
      } else await save(path, Buffer.from(json(trajectory, path, redactor)));
      filters = redactExport(filters, redactor);
      const entry: TrajectoryExportManifest["entries"][number] = {
        run: run.id,
        path,
        execution: run.state,
        cleanup: run.cleanup,
        exitCode: run.exitCode,
        contexts,
        tokens: run.spec.warm ? null : trajectoryTokens(source),
        completeness: source.extra?.orbit?.completeness ?? null,
        digest: pin ?? trajectoryDigest(source),
        pinned: pin !== undefined,
        ...trajectoryCounts(trajectory),
      };
      entries.push(redactExport(entry, redactor) as typeof entry);
    }
    datasetFile.dispose();
    if (deps.samples) {
      using file = new DisposableStack();
      const writeSamples = createWriter(file, "samples.jsonl");
      for await (const page of deps.samples) {
        let redactor: Redactor | undefined;
        const lines = page.map((row) => {
          redactor ??= deps.redactor();
          return Buffer.from(json(row, `samples[${sampleCount++}]`, redactor));
        });
        await writeSamples(Buffer.concat(lines));
      }
    }
    if (!deps.selected.length && !sampleCount)
      throw new UserError("no samples match the selection");
    const manifest = TrajectoryExportManifest.parse(
      redactExport(
        {
          version: 1,
          exporter: { name: "orbit", version: VERSION },
          createdAt: new Date().toISOString(),
          format: request.format,
          reasoning: request.reasoning,
          filters,
          licenseNotice: TRAJECTORY_LICENSE_NOTICE,
          ...(request.sensitiveText === "redact" ? { redactions } : {}),
          ...(deps.samples ? { samples: { path: "samples.jsonl", count: sampleCount } } : {}),
          entries,
          files,
        },
        deps.redactor(),
      ),
    );
    await save("manifest.json", Buffer.from(json(manifest, "manifest.json", deps.redactor())));
    deps.signal?.throwIfAborted();
    stage.publish();
    return {
      out,
      manifest: join(out, "manifest.json"),
      runs: entries.length,
      ...(deps.samples ? { samples: sampleCount } : {}),
      files: files.length,
      ...(request.sensitiveText === "redact" ? { redactions: redactions.length } : {}),
    };
  } finally {
    stage.discard();
  }
}
