// SQLite reads and JSON encoding must not block the scheduler's event loop.
import { parentPort, workerData } from "node:worker_threads";
import { z } from "zod";
import { type OrbitPaths, runDirs } from "../config/paths.ts";
import type { ScheduleTraceRequest } from "../contracts/index.ts";
import { NotFoundError, UserError } from "../lib/errors.ts";
import { Store } from "../store/index.ts";
import { scheduleTrace } from "./schedule-trace.ts";

async function read(paths: OrbitPaths, input: ScheduleTraceRequest) {
  const store = new Store(paths.db, { readOnly: true });
  try {
    store.db.exec("BEGIN");
    store.db.prepare("SELECT 1 FROM bench_jobs LIMIT 1").get();
    const trace = await scheduleTrace(input, {
      store,
      runs: {
        storeList: (filter) => store.listRuns(filter),
        events: (id) => store.events(id),
        dirs: (id) => runDirs(paths, id),
      },
      recordsRead: () => store.db.exec("ROLLBACK"),
    });
    return new TextEncoder().encode(JSON.stringify(trace));
  } finally {
    store.close();
  }
}

const port = parentPort;
if (!port) throw new Error("Schedule reader requires a worker");
const request: { paths: OrbitPaths; input: ScheduleTraceRequest } = workerData;
try {
  const bytes = await read(request.paths, request.input);
  port.postMessage({ bytes }, [bytes.buffer]);
} catch (error) {
  if (error instanceof NotFoundError || error instanceof UserError)
    port.postMessage({ error: error.message, missing: error instanceof NotFoundError });
  else if (error instanceof z.ZodError)
    port.postMessage({ error: "Invalid schedule records. Check the selected jobs." });
  else throw error;
}
