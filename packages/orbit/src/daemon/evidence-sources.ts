// Readers of saved Run evidence shared by trajectory export and evidence queries. Local Runs read
// their own directory; worker Runs go through the existing cluster record APIs.
import { join } from "node:path";
import { AtifTrajectory, type Run } from "../contracts/index.ts";
import { UserError } from "../lib/errors.ts";
import { outputFile } from "../records/index.ts";
import { MAX_SESSION_BYTES } from "../sessions/files.ts";
import { trajectoryDigest, versionPath } from "../sessions/trajectory.ts";
import type { AppDeps } from "./app.ts";
import { remoteRecords } from "./http.ts";

export interface EvidenceSources {
  /** The current trajectory or, with a digest, exactly that saved version (null once it is gone). */
  trajectory(run: Run, digest?: string): Promise<AtifTrajectory | null>;
  media(run: Run, path: string, signal?: AbortSignal): Promise<ReadableStream<Uint8Array> | null>;
}

export function evidenceSources(deps: Pick<AppDeps, "runs" | "cluster">): EvidenceSources {
  const { runs, cluster } = deps;
  return {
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
        (await outputFile(runs.dirs(run.id).root, join("orbit", "trajectory", path), signal))
          ?.body ?? null
      );
    },
  };
}
