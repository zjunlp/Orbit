import type { Hono } from "hono";
import {
  WarmBundleExportHistoryQuery,
  WarmBundleExportRequest,
  WarmBundleRecoveryRequest,
  type WarmLog,
  WarmStepRequest,
} from "../../contracts/index.ts";
import { outputFile } from "../../records/index.ts";
import type { AppDeps } from "../app.ts";

export function registerWarmRoutes(api: Hono, { runs }: AppDeps): void {
  api.get("/runs/:id/warm/steps/:step/log", async (c) => {
    const run = runs.warm(c.req.param("id"));
    const step = run.warm?.steps.find((item) => item.requestId === c.req.param("step"));
    if (!step) return c.json({ error: "warm command not found" }, 404);
    const file = await outputFile(
      runs.dirs(run.id).output,
      `${step.output}/log.txt`,
      c.req.raw.signal,
    );
    if (!file) return c.json<WarmLog>({ text: "", truncated: false });
    const limit = 64 * 1024;
    const bytes = new Uint8Array(limit);
    let used = 0;
    const reader = file.body.getReader();
    try {
      while (used < limit) {
        const part = await reader.read();
        if (part.done) break;
        const chunk = part.value.subarray(0, limit - used);
        bytes.set(chunk, used);
        used += chunk.byteLength;
      }
    } finally {
      await reader.cancel();
      reader.releaseLock();
    }
    return c.json<WarmLog>({
      text: runs.redactor(run).apply(new TextDecoder().decode(bytes.subarray(0, used))),
      truncated: file.size > limit,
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
