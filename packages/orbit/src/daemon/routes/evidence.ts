import type { Hono } from "hono";
import { queryEvidence, queryReport } from "../../bench/evidence/query.ts";
import { selectTrajectories } from "../../bench/evidence/trajectories.ts";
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
    const report = queryReport(deps.bench.reports(query.job), query);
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
      const selected = selectTrajectories(deps.store, request);
      const result = await exportTrajectories(request, {
        selected,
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
