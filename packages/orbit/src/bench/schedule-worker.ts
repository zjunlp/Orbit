import { Worker } from "node:worker_threads";
import type { OrbitPaths } from "../config/paths.ts";
import type { ScheduleTraceRequest } from "../contracts/index.ts";
import { NotFoundError, UserError } from "../lib/errors.ts";

export function readSchedule(
  paths: OrbitPaths,
  input: ScheduleTraceRequest,
  signal?: AbortSignal,
): Promise<Uint8Array<ArrayBuffer>> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) throw new UserError("Schedule request cancelled");
    const entry = import.meta.url.endsWith(".ts")
      ? "./schedule-reader.ts"
      : "./schedule-reader.mjs";
    const worker = new Worker(new URL(entry, import.meta.url), {
      workerData: { paths, input },
      execArgv: [],
    });
    const abort = () => {
      reject(new UserError("Schedule request cancelled"));
      void worker.terminate();
    };
    signal?.addEventListener("abort", abort, { once: true });
    worker.once("error", reject);
    worker.once(
      "message",
      (reply: { bytes: Uint8Array<ArrayBuffer> } | { error: string; missing?: boolean }) => {
        if ("bytes" in reply) resolve(reply.bytes);
        else reject(reply.missing ? new NotFoundError(reply.error) : new UserError(reply.error));
      },
    );
    worker.once("exit", () => {
      signal?.removeEventListener("abort", abort);
      reject(new Error("Schedule reader stopped before returning a snapshot"));
    });
  });
}
