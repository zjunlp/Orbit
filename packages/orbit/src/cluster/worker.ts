// The worker API reached through the authenticated SSH tunnel. It only reaches runs that
// arrived from a primary, and code bundles; local runs and secrets are not exposed.

import { existsSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { type Context, Hono } from "hono";
import { z } from "zod";
import {
  AtifSource,
  CLUSTER_PREFIX,
  CLUSTER_PROTOCOL,
  isTerminal,
  type NodeInfo,
  type NodeProfile,
  needsLogRedaction,
  RemoteSubmit,
  type Run,
  RunEventQuery,
  TRAJECTORY_MEDIA_PATH,
  TRAJECTORY_VERSION_PATH,
} from "../contracts/index.ts";
import { httpErrorReporter, NotFoundError, StorageUnavailable, UserError } from "../lib/errors.ts";
import { tokenMatches } from "../lib/tokens.ts";
import { VERSION } from "../lib/version.ts";
import { decodePath, listArtifacts, openRecordFile, outputFile } from "../records/index.ts";
import type { RunService } from "../runs/service.ts";
import {
  cachedBundle,
  isBundleHash,
  MAX_BUNDLE_BYTES,
  packBundle,
  receiveBundle,
  treeHash,
} from "../workspace/bundle.ts";
import type { DatasetRegistry } from "../workspace/datasets.ts";
import { inspectSolveOutput } from "./solve-output.ts";

export const MAX_RAW_CHUNK = 4 * 1024 * 1024;
const cursor = z.coerce.number().int().nonnegative().default(0);
const rawLimit = z.coerce.number().int().positive().default(MAX_RAW_CHUNK);

export interface WorkerDeps {
  runs: RunService;
  datasets: DatasetRegistry;
  profiles: () => Promise<NodeProfile[]>;
  bundles: string;
  /** Current cluster token (read per request, so rotation applies at once). */
  token: () => string;
}

export async function nodeInfo(deps: Omit<WorkerDeps, "bundles" | "token">): Promise<NodeInfo> {
  return {
    name: deps.runs.nodeName,
    version: VERSION,
    protocol: CLUSTER_PROTOCOL,
    ...(await deps.runs.workerLoad()),
    datasets: deps.datasets
      .list()
      .filter((d) => existsSync(d.path))
      .map((d) => d.name),
    profiles: await deps.profiles(),
  };
}

export function createWorkerApp(deps: WorkerDeps): Hono {
  const { runs } = deps;
  const app = new Hono();
  const api = new Hono();

  api.use("*", async (c, next) => {
    if (!tokenMatches(c.req.header("authorization"), deps.token()))
      return c.json({ error: "unauthorized" }, 401);
    await next();
  });

  /** A run that came from a primary. */
  const own = (c: Context): Run => {
    const run = runs.get(c.req.param("id") as string);
    if (!run?.origin) throw new NotFoundError("run not found");
    return run;
  };

  api.get("/info", async (c) => c.json(await nodeInfo(deps)));

  api.get("/bundles/:hash", (c) => {
    const hash = c.req.param("hash");
    if (!isBundleHash(hash)) return c.body(null, 404);
    runs.checkBundleStorage();
    return c.body(null, cachedBundle(deps.bundles, hash) ? 200 : 404);
  });
  api.put("/bundles/:hash", async (c) => {
    const body = c.req.raw.body;
    if (!body) throw new UserError("empty bundle");
    try {
      await receiveBundle(
        deps.bundles,
        c.req.param("hash"),
        body,
        MAX_BUNDLE_BYTES,
        c.req.raw.signal,
        () => runs.checkBundleStorage(),
      );
      runs.checkBundleStorage();
    } catch (e) {
      if (e instanceof StorageUnavailable) throw e;
      if ((e as NodeJS.ErrnoException)?.syscall)
        throw new StorageUnavailable("worker bundle storage unavailable", { cause: e });
      throw new UserError((e as Error).message);
    }
    return c.json({ ok: true });
  });

  api.post("/runs", async (c) =>
    c.json(await runs.submitRemote(RemoteSubmit.parse(await c.req.json()))),
  );
  api.get("/runs/:id", async (c) => {
    const run = await runs.receivedRun(c.req.param("id"));
    if (!run?.origin) throw new NotFoundError("run not found");
    return c.json(run);
  });
  api.post("/runs/:id/cancel", async (c) => c.json(await runs.cancel(own(c).id)));
  api.get("/runs/:id/events", (c) => {
    const id = own(c).id;
    const after = cursor.parse(c.req.query("after"));
    const limit = c.req.query("limit");
    if (limit === undefined) return c.json({ events: runs.events(id, after) });
    return c.json(runs.eventPage(id, RunEventQuery.parse({ after, limit: Number(limit) })));
  });

  api.get("/runs/:id/raw/:kind", async (c) => {
    const run = own(c);
    const kind = z.enum(["log", "metrics"]).parse(c.req.param("kind"));
    if (kind === "log" && needsLogRedaction(run))
      return c.json({ error: "Process log cleanup is incomplete" }, 409);
    const offset = cursor.parse(c.req.query("offset"));
    const limit = Math.min(MAX_RAW_CHUNK, rawLimit.parse(c.req.query("limit")));
    const file =
      kind === "log"
        ? runs.recordDirs(run.id, "root").log
        : runs.recordDirs(run.id, "orbit").metrics;
    const record = await openRecordFile(file, kind);
    if (!record) {
      c.header("x-orbit-file-exists", "0");
      c.header("x-orbit-size", "0");
      return c.body(new Uint8Array(0));
    }
    const { handle: fh, size } = record;
    try {
      const len = Math.max(0, Math.min(limit, size - offset));
      const buf = Buffer.alloc(len);
      const bytesRead = len > 0 ? (await fh.read(buf, 0, len, offset)).bytesRead : 0;
      c.header("x-orbit-file-exists", "1");
      c.header("x-orbit-size", String(size));
      c.header("content-type", "application/octet-stream");
      return c.body(new Uint8Array(buf.subarray(0, bytesRead)));
    } finally {
      await fh.close();
    }
  });

  api.get("/runs/:id/trajectory", async (c) => c.json(await runs.trajectory(own(c).id)));
  api.post("/runs/:id/trajectory/rebuild", async (c) => {
    const text = await c.req.text();
    const { source } = z
      .object({ source: AtifSource.optional() })
      .parse(text ? JSON.parse(text) : {});
    return c.json(await runs.trajectory(own(c).id, true, false, source));
  });
  api.get("/runs/:id/trajectory/files/*", async (c) => {
    const run = own(c);
    const rel = decodePath(c.req.path, "/files/");
    if (!TRAJECTORY_MEDIA_PATH.test(rel) && !TRAJECTORY_VERSION_PATH.test(rel))
      return c.json({ error: "not found" }, 404);
    const f = await outputFile(
      runs.recordDirs(run.id, "orbit").root,
      join("orbit", "trajectory", rel),
      c.req.raw.signal,
    );
    if (!f) return c.json({ error: "not found" }, 404);
    c.header("content-length", String(f.size));
    if (c.req.method === "HEAD") {
      await f.body.cancel();
      return c.body(null);
    }
    return c.body(f.body);
  });

  api.get("/runs/:id/solve-output", async (c) => {
    const run = own(c);
    if (!run.spec.solveInputs || !isTerminal(run.state) || run.cleanup !== "done")
      return c.json({ error: "solve output is not ready" }, 409);
    const output = runs.recordDirs(run.id).output;
    try {
      await inspectSolveOutput(output);
      c.header("x-orbit-tree", await treeHash(output));
    } catch {
      return c.json({ error: "solve output cannot be retained" }, 422);
    }
    c.header("content-type", "application/gzip");
    return c.body(Readable.toWeb(packBundle(output)) as ReadableStream);
  });

  api.get("/runs/:id/artifacts", async (c) =>
    c.json(await listArtifacts(runs.recordDirs(own(c).id).output, c.req.query("path"))),
  );
  api.get("/runs/:id/files/*", async (c) => {
    const run = own(c);
    const f = await outputFile(
      runs.recordDirs(run.id).output,
      decodePath(c.req.path, "/files/"),
      c.req.raw.signal,
    );
    if (!f) return c.json({ error: "not found" }, 404);
    c.header("content-length", String(f.size));
    if (c.req.method === "HEAD") {
      await f.body.cancel();
      return c.body(null);
    }
    return c.body(f.body);
  });

  app.route(CLUSTER_PREFIX, api);
  app.notFound((c) => c.json({ error: "not found" }, 404));
  const report = httpErrorReporter("orbit cluster");
  app.onError((err, c) => {
    if (err instanceof NotFoundError) return c.json({ error: err.message }, 404);
    if (err instanceof StorageUnavailable) return c.json({ error: err.message }, 503);
    if (err instanceof UserError) return c.json({ error: err.message }, 400);
    if (err instanceof z.ZodError) return c.json({ error: z.prettifyError(err) }, 400);
    if (err instanceof SyntaxError) return c.json({ error: `invalid JSON: ${err.message}` }, 400);
    if (err instanceof URIError) return c.json({ error: err.message }, 400);
    report(err);
    return c.json({ error: err.message }, 500);
  });
  return app;
}
