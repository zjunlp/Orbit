import type { Hono } from "hono";
import { exportSamples, queryEvidence, queryReport } from "../../bench/evidence/query.ts";
import { exportReports, selectTrajectories } from "../../bench/evidence/trajectories.ts";
import { EvidenceQuery, TrajectoryExportRequest } from "../../contracts/index.ts";
import { UserError } from "../../lib/errors.ts";
import { exportTrajectories } from "../../sessions/export/package.ts";
import { TrajectoryExportError } from "../../sessions/export/security.ts";
import type { AppDeps } from "../app.ts";
import { evidenceSources } from "../evidence-sources.ts";

/** Report-pinned evidence: paged queries and portable trajectory exports over one selection rule. */
export function registerEvidenceRoutes(api: Hono, deps: AppDeps): void {
  const sources = evidenceSources(deps);
  const { runs, paths } = deps;
  api.post("/evidence/query", async (c) => {
    const query = EvidenceQuery.parse(await c.req.json());
    // A named revision is immutable: read it alone. The latest goes through the job's report reads.
    const pinned =
      query.reportRevision === undefined
        ? null
        : deps.store.report(query.job, query.reportRevision);
    const report = pinned ?? queryReport(deps.bench.reports(query.job), query);
    c.header("cache-control", "no-store");
    return c.json(
      await queryEvidence(
        deps.store,
        report,
        query,
        { ...sources, redactor: (run) => runs.redactor(run) },
        c.req.raw.signal,
      ),
    );
  });
  api.post("/trajectory/export", async (c) => {
    const request = TrajectoryExportRequest.parse(await c.req.json());
    try {
      const selected = request.include.includes("agent_trajectory")
        ? selectTrajectories(deps.store, request)
        : [];
      const samples = request.include.some((kind) => kind !== "agent_trajectory")
        ? await exportSamples(
            deps.store,
            exportReports(deps.store, request),
            request,
            { ...sources, redactor: (run) => runs.redactor(run) },
            c.req.raw.signal,
          )
        : undefined;
      const result = await exportTrajectories(request, {
        selected,
        ...(samples ? { samples } : {}),
        protectedRoots: [paths.home, paths.data],
        signal: c.req.raw.signal,
        redactor: (run) => runs.redactor(run),
        trajectory: (run, digest) => sources.trajectory(run, digest),
        media: (run, path) => sources.media(run, path, c.req.raw.signal),
      });
      return c.json(result);
    } catch (error) {
      if (
        error instanceof Error &&
        (error instanceof TrajectoryExportError ||
          ["ENOENT", "EEXIST", "ENOTDIR", "EACCES", "EPERM", "ENOSPC"].includes(
            (error as NodeJS.ErrnoException).code ?? "",
          ))
      )
        throw new UserError(error.message);
      throw error;
    }
  });
}
