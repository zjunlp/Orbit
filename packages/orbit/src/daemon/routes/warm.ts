import type { Hono } from "hono";
import {
  isTerminal,
  WarmBundleExportHistoryQuery,
  WarmBundleExportRequest,
  WarmBundleRecoveryRequest,
  type WarmLog,
  WarmLogQuery,
  WarmStepRequest,
} from "../../contracts/index.ts";
import { readOutputLog } from "../../records/index.ts";
import type { AppDeps } from "../app.ts";

export function registerWarmRoutes(api: Hono, { runs }: AppDeps): void {
  api.get("/runs/:id/warm/steps/:step/log", async (c) => {
    c.header("Cache-Control", "no-store");
    const query = WarmLogQuery.parse({
      ...(c.req.query("offset") === undefined ? {} : { offset: Number(c.req.query("offset")) }),
      ...(c.req.query("limit") === undefined ? {} : { limit: Number(c.req.query("limit")) }),
    });
    const run = runs.warm(c.req.param("id"));
    const step = run.warm?.steps.find((item) => item.requestId === c.req.param("step"));
    if (!step) return c.json({ error: "warm command not found" }, 404);
    const terminal =
      (isTerminal(run.state) && run.cleanup === "done") ||
      step.state === "succeeded" ||
      step.state === "failed" ||
      step.state === "cancelled";
    const chunk = await readOutputLog(
      runs.dirs(run.id).output,
      `${step.output}/log.txt`,
      query.offset,
      query.limit,
      terminal,
      runs.redactor(run),
      c.req.raw.signal,
    );
    if (!chunk)
      return c.json<WarmLog>({
        text: "",
        truncated: false,
        offset: 0,
        next: 0,
        size: 0,
        eof: terminal,
      });
    return c.json<WarmLog>({
      ...chunk,
      truncated: chunk.offset > 0 || chunk.next < chunk.size,
    });
  });
  api.get("/runs/:id/warm", (c) => c.json(runs.warm(c.req.param("id"))));
  api.post("/runs/:id/warm/steps", async (c) =>
    c.json(runs.warmStep(c.req.param("id"), WarmStepRequest.parse(await c.req.json())), 201),
  );
  api.post("/runs/:id/warm/steps/:step/export-bundle", async (c) =>
    c.json(
      runs.exportWarmBundle(
        c.req.param("id"),
        c.req.param("step"),
        WarmBundleExportRequest.parse(await c.req.json()),
      ),
      201,
    ),
  );
  api.get("/runs/:id/warm/exports", (c) =>
    c.json(
      runs.warmBundleExports(
        c.req.param("id"),
        WarmBundleExportHistoryQuery.parse({
          ...(c.req.query("limit") === undefined ? {} : { limit: Number(c.req.query("limit")) }),
          ...(c.req.query("before") === undefined ? {} : { before: Number(c.req.query("before")) }),
        }),
      ),
    ),
  );
  api.post("/runs/:id/warm/steps/:step/recover-bundle", async (c) =>
    c.json(
      runs.recoverWarmBundle(
        c.req.param("id"),
        c.req.param("step"),
        WarmBundleRecoveryRequest.parse(await c.req.json()),
      ),
    ),
  );
  api.post("/runs/:id/warm/close", (c) => c.json(runs.closeWarm(c.req.param("id"))));
  api.post("/runs/:id/warm/steps/:step/cancel", (c) =>
    c.json(runs.cancelWarmStep(c.req.param("id"), c.req.param("step"))),
  );
}
