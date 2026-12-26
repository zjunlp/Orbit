// Readers of saved Run evidence shared by Run routes, trajectory export and evidence queries. Local
// Runs and retained solve outputs read their own directory; other worker evidence is proxied.
import { join } from "node:path";
import { EnvironmentFileChanged, replayLimit } from "../bench/evidence/environment.ts";
import { retainedSolveDigest } from "../bench/portable.ts";
import {
  type Artifacts,
  AtifTrajectory,
  type EnvironmentByKind,
  type EnvironmentKind,
  type Run,
} from "../contracts/index.ts";
import { UserError } from "../lib/errors.ts";
import { listArtifacts, outputFile, readEvidence } from "../records/index.ts";
import { alignEnvironment } from "../sessions/environment.ts";
import { MAX_SESSION_BYTES } from "../sessions/files.ts";
import { trajectoryDigest, versionPath } from "../sessions/trajectory.ts";
import type { AppDeps } from "./app.ts";
import { must, remoteRecords } from "./http.ts";

export const outputOnWorker = (run: Run) => run.remote && !retainedSolveDigest(run);

/** An environment file that cannot be read, with the HTTP status the Run route answers. */
export class EvidenceFileError extends Error {
  readonly status: 400 | 404 | 413 | 422 | 502;
  constructor(status: EvidenceFileError["status"], message: string) {
    super(message);
    this.status = status;
  }
}

export interface EvidenceSources {
  /** The current trajectory or, with a digest, exactly that saved version (null once it is gone). */
  trajectory(run: Run, digest?: string): Promise<AtifTrajectory | null>;
  media(run: Run, path: string, signal?: AbortSignal): Promise<ReadableStream<Uint8Array> | null>;
  artifacts(run: Run): Promise<Artifacts>;
  feedback(run: Run, path: string, signal?: AbortSignal): ReturnType<typeof readEvidence>;
  /**
   * An environment trace from a Run's output, aligned to the session Run's trajectory (`digest`: the
   * pinned version; null: none was saved then, so none is used). A trajectory that cannot be read
   * leaves the trace unaligned and marks it truncated.
   */
  environment<K extends EnvironmentKind>(
    run: Run,
    path: string,
    kind: K,
    session: Run,
    options?: { digest?: string | null; fileDigest?: string; signal?: AbortSignal },
  ): Promise<EnvironmentByKind[K]>;
}

export function evidenceSources(deps: Pick<AppDeps, "runs" | "cluster">): EvidenceSources {
  const { runs, cluster } = deps;
  const sources: EvidenceSources = {
    async trajectory(run, digest) {
      if (!run.remote)
        return digest ? runs.trajectoryVersion(run.id, digest) : runs.trajectory(run.id);
      if (!digest) {
        const value = await remoteRecords(() => cluster.trajectory(run));
        runs.recordTrajectory(run.id, value);
        return value;
      }
      const response = await remoteRecords(() => cluster.trajectoryFile(run, versionPath(digest)));
      if (response.ok) {
        if (Number(response.headers.get("content-length") ?? 0) > MAX_SESSION_BYTES) {
          await response.body?.cancel();
          throw new UserError("worker trajectory version exceeds the read limit");
        }
        const kept = AtifTrajectory.parse(JSON.parse(await response.text()));
        return trajectoryDigest(kept) === digest ? kept : null;
      }
      await response.body?.cancel();
      // Never replaced since it was pinned: the current document is still that version.
      const current = await remoteRecords(() => cluster.trajectory(run));
      return current && trajectoryDigest(current) === digest ? current : null;
    },
    async media(run, path, signal) {
      if (run.remote) {
        const response = await remoteRecords(() => cluster.trajectoryFile(run, path));
        if (!response.ok) {
          await response.body?.cancel();
          throw new UserError("worker trajectory media unavailable");
        }
        return response.body;
      }
      return (
        (
          await outputFile(
            runs.recordDirs(run.id, "orbit").root,
            join("orbit", "trajectory", path),
            signal,
          )
        )?.body ?? null
      );
    },
    async feedback(run, path, signal) {
      const file = outputOnWorker(run)
        ? await remoteRecords(() => cluster.file(run, path))
        : await outputFile(runs.recordDirs(run.id).output, path, signal);
      if (file && "ok" in file && !file.ok) {
        await file.body?.cancel();
        throw new UserError("solve feedback unavailable");
      }
      if (!file?.body) throw new UserError("solve feedback unavailable");
      return readEvidence(file.body);
    },
    async artifacts(run) {
      if (outputOnWorker(run)) return must(await remoteRecords(() => cluster.artifacts(run)));
      return listArtifacts(runs.recordDirs(run.id).output);
    },
    async environment(run, path, kind, session, options = {}) {
      const limit = replayLimit(kind);
      let body: ReadableStream<Uint8Array> | null;
      let size: number;
      if (outputOnWorker(run)) {
        const response = await remoteRecords(() => cluster.file(run, path));
        if (!response.ok) {
          await response.body?.cancel();
          throw new EvidenceFileError(
            response.status === 404 ? 404 : 502,
            "environment file unavailable",
          );
        }
        size = Number(response.headers.get("content-length") ?? 0);
        body = response.body;
      } else {
        const file = await outputFile(runs.recordDirs(run.id).output, path, options.signal);
        if (!file) throw new EvidenceFileError(404, "not found");
        size = file.size;
        body = file.body;
      }
      if (!body) throw new EvidenceFileError(422, "empty environment file");
      const tooLarge = () =>
        options.fileDigest
          ? new EnvironmentFileChanged("the environment recording was replaced")
          : new EvidenceFileError(413, "environment preview exceeds limit");
      if (size > limit) {
        await body.cancel();
        throw tooLarge();
      }
      const { data, digest } = await readEvidence(body, limit).catch((error) => {
        if (error instanceof RangeError) throw tooLarge();
        throw error;
      });
      if (options.fileDigest && digest !== options.fileDigest)
        throw new EnvironmentFileChanged("the environment recording was replaced");
      let evidence: unknown;
      try {
        evidence = JSON.parse(data.toString("utf8"));
      } catch {
        throw new EvidenceFileError(400, "invalid environment JSON");
      }
      let failed = false;
      const atif =
        options.digest === null
          ? null
          : await sources.trajectory(session, options.digest).catch(() => {
              failed = true;
              return null;
            });
      const result = alignEnvironment(kind, evidence, atif, session.id);
      if (failed || (options.digest && !atif)) result.completeness = "truncated";
      return result;
    },
  };
  return sources;
}
