import { join } from "node:path";
import type { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import {
  ArtifactQuery,
  AtifSource,
  EnvironmentKind,
  isTerminal,
  LogRevision,
  needsLogRedaction,
  type Run,
  RunEventQuery,
  RunFilter,
  type RunList,
  RunNoteUpdate,
  type RunSessions,
  TRAJECTORY_MEDIA_PATH,
  TRAJECTORY_VERSION_PATH,
} from "../../contracts/index.ts";
import {
  decodePath,
  listArtifacts,
  logFile,
  outputFile,
  readDiff,
  readLog,
  readMetrics,
} from "../../records/index.ts";
import { RunNoteConflict, RunSubmissionConflict } from "../../runs/errors.ts";
import { loadTranscript, projectTranscript } from "../../sessions/index.ts";
import type { AppDeps } from "../app.ts";
import { EvidenceFileError, evidenceSources, outputOnWorker } from "../evidence-sources.ts";
import { must, num, remoteRecords, signed } from "../http.ts";

const MAX_STREAM_BACKLOG = 4 * 1024 * 1024;

export function registerRunsRoutes(api: Hono, deps: AppDeps): void {
  const sources = evidenceSources(deps);
  const { runs, cluster } = deps;
  const waiters = new Map<string, Set<(run: Run) => void>>();
  const subscribers = new Set<(event: string, data: string) => void>();
  runs.on("change", ({ run }) => {
    if (isTerminal(run.state) && run.cleanup !== "pending")
      for (const finish of waiters.get(run.id) ?? []) finish(run);
    if (subscribers.size) {
      const data = JSON.stringify(run);
      for (const send of subscribers) send("run", data);
    }
  });
  runs.on("deleted", (ids) => {
    if (subscribers.size) {
      const data = JSON.stringify({ ids });
      for (const send of subscribers) send("deleted", data);
    }
  });

  api.get("/runs", (c) => {
    if (c.req.query("warm") !== undefined)
      return c.json({ error: "The Warm workflow filter has been retired" }, 400);
    const states = c.req.query("state")?.split(",").filter(Boolean);
    const limit = num(c.req.query("limit"), 500);
    const folder = c.req.query("folder") || undefined;
    const cursor = c.req.query("before");
    const filter = RunFilter.parse({
      states,
      group: c.req.query("group"),
      folder,
      limit,
      before: cursor ? JSON.parse(cursor) : undefined,
    });
    const page = runs.storeList(filter);
    const last = page.at(-1);
    return c.json<RunList>({
      runs: page,
      next:
        last && page.length === Math.max(1, limit)
          ? { createdAt: last.createdAt, id: last.id }
          : null,
    });
  });
  api.on("POST", ["/runs", "/runs/manual"], async (c) => {
    c.header("cache-control", "no-store");
    try {
      const input = await c.req.json();
      if (
        c.req.path.endsWith("/manual") &&
        (input?.requestId === undefined ? input?.manual : input.spec?.manual) !== true
      )
        return c.json({ error: "manual placement requires manual: true" }, 400);
      return c.json(await runs.submit(input, { folder: c.req.query("folder") }), 201);
    } catch (error) {
      if (error instanceof RunSubmissionConflict) return c.json({ error: error.message }, 409);
      throw error;
    }
  });

  api.get("/runs/submissions/:requestId", (c) => {
    c.header("cache-control", "no-store");
    return c.json(runs.submission(c.req.param("requestId")));
  });

  api.post("/runs/check", async (c) => c.json(await runs.check(await c.req.json())));

  api.get("/runs/:id", (c) => c.json(must(runs.get(c.req.param("id")))));
  api.post("/runs/:id/placement/check", async (c) =>
    c.json(await runs.previewPlacement(c.req.param("id"), await c.req.json())),
  );
  api.put("/runs/:id/placement", async (c) =>
    c.json(await runs.place(c.req.param("id"), await c.req.json())),
  );
  api.post("/runs/:id/cancel", async (c) => c.json(await runs.cancel(c.req.param("id"))));
  api.post("/runs/:id/resume", async (c) =>
    c.json(await runs.resume(c.req.param("id"), await c.req.json()), 201),
  );
  api.put("/runs/:id/note", async (c) => {
    const id = c.req.param("id");
    const update = RunNoteUpdate.parse(await c.req.json());
    if ("note" in update) return c.json(runs.setNote(id, update.note));
    try {
      return c.json(runs.setNote(id, update.replacement, update.expected));
    } catch (error) {
      if (error instanceof RunNoteConflict) return c.json({ error: error.message }, 409);
      throw error;
    }
  });

  /** Long-poll until the run is terminal or `timeout` seconds pass; returns the current run. */
  api.get("/runs/:id/wait", async (c) => {
    const id = c.req.param("id");
    const timeoutMs = Math.min(num(c.req.query("timeout"), 30), 120) * 1000;
    const run = must(runs.get(id));
    if (isTerminal(run.state) && run.cleanup !== "pending") return c.json(run);
    const done = await new Promise<Run | undefined>((resolve) => {
      const signal = c.req.raw.signal;
      const own = waiters.get(id) ?? new Set<(run: Run) => void>();
      const t = setTimeout(() => finish(), timeoutMs);
      const onAbort = () => finish(run);
      const finish = (r?: Run) => {
        clearTimeout(t);
        signal.removeEventListener("abort", onAbort);
        own.delete(finish);
        if (own.size === 0) waiters.delete(id);
        resolve(r);
      };
      own.add(finish);
      waiters.set(id, own);
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) onAbort();
    });
    // A failed timeout read belongs to this request, outside the timer callback.
    return c.json(done ?? runs.get(id) ?? run);
  });

  api.get("/runs/:id/events", (c) => {
    const id = c.req.param("id");
    must(runs.get(id));
    const after = num(c.req.query("after"), 0);
    const { limit, offset, through, view } = c.req.query();
    if (limit === undefined && offset === undefined && through === undefined && view === undefined)
      return c.json({ events: runs.events(id, after) });
    const query = RunEventQuery.parse({
      after,
      limit: num(limit, 0),
      offset: num(offset, 0),
      through: through === undefined ? undefined : num(through, 0),
      view,
    });
    return c.json(runs.eventPage(id, query));
  });

  api.get("/runs/:id/logs", async (c) => {
    const run = must(runs.get(c.req.param("id")));
    // A negative offset reads that many bytes before the end of the log.
    const offset = signed(c.req.query("offset"), 0);
    const limit = num(c.req.query("limit"), 256 * 1024);
    const terminal = isTerminal(run.state);
    const expectedRevision = LogRevision.optional().parse(c.req.query("revision"));
    for (let attempt = 0; attempt < 3; attempt++) {
      const generation = runs.logGeneration(run.id);
      const chunk = await readLog(
        runs.recordDirs(run.id, "root").log,
        offset,
        limit,
        terminal && (run.remote ? run.recordSync === "complete" : run.cleanup !== "pending"),
        needsLogRedaction(run) ? runs.redactor(run) : undefined,
        { expectedRevision, generation },
      );
      if (generation === runs.logGeneration(run.id)) return c.json(chunk);
    }
    return c.json({ error: "Log changed during recovery; retry the read." }, 409);
  });

  /** The whole combined log as plain text (for download). */
  api.get("/runs/:id/log.txt", async (c) => {
    const run = must(runs.get(c.req.param("id")));
    const redactor = needsLogRedaction(run) ? runs.redactor(run) : undefined;
    const file = await logFile(runs.recordDirs(run.id, "root").log, c.req.raw.signal, redactor);
    if (!file) return c.text("");
    c.header("content-type", "text/plain; charset=utf-8");
    if (c.req.query("download")) c.header("content-disposition", attachment(`${run.id}.log`));
    if (!redactor) c.header("content-length", String(file.size));
    if (c.req.method === "HEAD") {
      await file.body.cancel();
      return c.body(null);
    }
    return c.body(file.body);
  });

  // Irreversible: the CLI and the Web UI ask for a typed confirmation before calling it.
  api.post("/runs/delete", async (c) => {
    const { ids } = z
      .object({ ids: z.array(z.string()).min(1).max(5000) })
      .parse(await c.req.json());
    return c.json(await runs.delete(ids));
  });

  api.get("/runs/:id/metrics", async (c) => {
    const run = must(runs.get(c.req.param("id")));
    return c.json(
      await readMetrics(runs.recordDirs(run.id, "orbit").metrics, {
        live: !isTerminal(run.state) || run.cleanup === "pending" || run.recordSync === "pending",
        signal: c.req.raw.signal,
      }),
    );
  });

  // Read through the worker unless evaluation retained a verified local output tree.
  api.get("/runs/:id/artifacts", async (c) => {
    const run = must(runs.get(c.req.param("id")));
    const { path } = ArtifactQuery.parse({ path: c.req.query("path") });
    if (outputOnWorker(run))
      return c.json(must(await remoteRecords(() => cluster.artifacts(run, path))));
    return c.json(await listArtifacts(runs.recordDirs(run.id).output, path));
  });

  api.get("/runs/:id/files/*", async (c) => {
    const run = must(runs.get(c.req.param("id")));
    const rel = decodePath(c.req.path, "/files/");
    let body: ReadableStream<Uint8Array> | null;
    let length: string | undefined;
    if (outputOnWorker(run)) {
      const res = await remoteRecords(() => cluster.file(run, rel));
      if (!res || res.status === 404) {
        await res?.body?.cancel();
        return c.json({ error: "not found" }, 404);
      }
      body = res.body;
      length = res.headers.get("content-length") ?? undefined;
    } else {
      const file = await outputFile(runs.recordDirs(run.id).output, rel, c.req.raw.signal);
      if (!file) return c.json({ error: "not found" }, 404);
      body = file.body;
      length = String(file.size);
    }
    // Apply download headers only to verified files, so clients never save JSON errors as artifacts.
    c.header("content-security-policy", ARTIFACT_CSP);
    c.header("x-content-type-options", "nosniff");
    c.header("content-type", contentType(rel));
    if (c.req.query("download")) c.header("content-disposition", attachment(rel));
    c.header("content-length", length);
    if (c.req.method === "HEAD" || !body) {
      await body?.cancel();
      return c.body(null);
    }
    return c.body(body);
  });

  api.get("/runs/:id/diff", async (c) => {
    const run = must(runs.get(c.req.param("id")));
    return c.json(await readDiff(runs.recordDirs(run.id, "root").diff));
  });

  const trajectory = async (run: Run, rebuild = false, source?: AtifSource) => {
    const result = run.remote
      ? await remoteRecords(() => cluster.trajectory(run, rebuild, source))
      : await runs.trajectory(run.id, rebuild, false, source);
    if (run.remote) runs.recordTrajectory(run.id, result);
    return result;
  };
  api.get("/runs/:id/environment", async (c) => {
    const run = must(runs.get(c.req.param("id")));
    const kind = EnvironmentKind.parse(c.req.query("kind"));
    const path = z.string().min(1).parse(c.req.query("path"));
    const sessionRun = must(runs.get(c.req.query("session") ?? run.id));
    try {
      const result = await sources.environment(run, path, kind, sessionRun, {
        signal: c.req.raw.signal,
      });
      c.header("cache-control", "no-store");
      return c.json(result);
    } catch (error) {
      if (error instanceof EvidenceFileError) return c.json({ error: error.message }, error.status);
      throw error;
    }
  });
  api.get("/runs/:id/trajectory", async (c) => {
    c.header("cache-control", "no-store");
    return c.json(await trajectory(must(runs.get(c.req.param("id")))));
  });
  api.post("/runs/:id/trajectory/rebuild", async (c) => {
    c.header("cache-control", "no-store");
    const text = await c.req.text();
    const { source } = z
      .object({ source: AtifSource.optional() })
      .parse(text ? JSON.parse(text) : {});
    return c.json(await trajectory(must(runs.get(c.req.param("id"))), true, source));
  });
  api.get("/runs/:id/trajectory/files/*", async (c) => {
    const run = must(runs.get(c.req.param("id")));
    const rel = decodePath(c.req.path, "/files/");
    if (!TRAJECTORY_MEDIA_PATH.test(rel) && !TRAJECTORY_VERSION_PATH.test(rel))
      return c.json({ error: "not found" }, 404);
    c.header("content-security-policy", ARTIFACT_CSP);
    c.header("x-content-type-options", "nosniff");
    c.header("content-type", contentType(rel));
    c.header("cache-control", "no-store");
    if (run.remote) {
      const res = await remoteRecords(() => cluster.trajectoryFile(run, rel));
      if (res.status === 404) return c.json({ error: "not found" }, 404);
      c.header("content-length", res.headers.get("content-length") ?? undefined);
      if (c.req.method === "HEAD") {
        await res.body?.cancel();
        return c.body(null);
      }
      return c.body(res.body as ReadableStream);
    }
    const file = await outputFile(
      runs.recordDirs(run.id, "orbit").root,
      join("orbit", "trajectory", rel),
      c.req.raw.signal,
    );
    if (!file) return c.json({ error: "not found" }, 404);
    c.header("content-length", String(file.size));
    if (c.req.method === "HEAD") {
      await file.body.cancel();
      return c.body(null);
    }
    return c.body(file.body);
  });

  api.get("/runs/:id/session", async (c) => {
    const run = must(runs.get(c.req.param("id")));
    let submitterError: string | null = null;
    const submitter = run.spec.agent
      ? await loadTranscript(run.spec.agent).catch((error) => {
          submitterError = runs.redactor(run).apply((error as Error).message);
          return null;
        })
      : null;
    let agentError: string | null = null;
    const atif = await trajectory(run).catch((error) => {
      agentError = runs.redactor(run).apply((error as Error).message);
      return null;
    });
    const agent = atif ? projectTranscript(atif) : null;
    // The same redactor is used for stored trajectories and host submitter previews.
    const redact = (t: typeof submitter) => {
      if (!t?.messages.length) return t;
      const redactor = runs.redactor(run);
      return {
        ...t,
        messages: t.messages.map((m) => ({ ...m, text: redactor.apply(m.text) })),
      };
    };
    c.header("cache-control", "no-store");
    return c.json<RunSessions>({
      submitter: redact(submitter),
      submitterError:
        submitterError ??
        (run.spec.agent && !submitter ? "session transcript not found on this node" : null),
      agent,
      agentError,
    });
  });

  /** Server-sent events: `run` with the full Run on every change. */
  api.get("/stream", (c) =>
    streamSSE(c, async (stream) => {
      let queued = 0;
      const send = (event: string, data: string) => {
        if (stream.aborted) return;
        // Bound both large snapshots and many small writes. The workbench reloads on reconnect.
        const size = Math.max(1024, Buffer.byteLength(data));
        if (queued && queued + size > MAX_STREAM_BACKLOG) {
          subscribers.delete(send);
          stream.abort();
          return;
        }
        queued += size;
        void stream
          .writeSSE({ event, data })
          .catch(() => stream.abort())
          .finally(() => {
            queued -= size;
          });
      };
      const signal = c.req.raw.signal;
      const onAbort = () => stream.abort();
      subscribers.add(send);
      const ping = setInterval(() => send("ping", ""), 15_000);
      try {
        await new Promise<void>((resolve) => {
          stream.onAbort(resolve);
          signal.addEventListener("abort", onAbort, { once: true });
          if (signal.aborted || stream.aborted) {
            onAbort();
            resolve();
          }
        });
      } finally {
        clearInterval(ping);
        subscribers.delete(send);
        signal.removeEventListener("abort", onAbort);
      }
    }),
  );
}
const ARTIFACT_CSP = "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'";

/** `Content-Disposition` for a download, with a UTF-8 name and an ASCII fallback. */
function attachment(path: string): string {
  const name = path.split("/").pop() || "download";
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, "_");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

const TYPES: Record<string, string> = {
  wav: "audio/wav",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  aac: "audio/aac",
  ogg: "audio/ogg",
  flac: "audio/flac",
  aiff: "audio/aiff",
  weba: "audio/webm",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  svg: "image/svg+xml",
  webp: "image/webp",
  pdf: "application/pdf",
  json: "application/json",
  jsonl: "text/plain; charset=utf-8",
  html: "text/plain; charset=utf-8",
};

function contentType(file: string): string {
  const ext = file.split(".").pop()?.toLowerCase() ?? "";
  return TYPES[ext] ?? "text/plain; charset=utf-8";
}
