import { once } from "node:events";
import { ApiError, type OrbitClient } from "../client/index.ts";
import { MAX_EVENT_PAGE_SIZE } from "../contracts/index.ts";
import { shellQuote } from "../contracts/naming.ts";

/** Hold only formatted output until the complete snapshot has been read successfully. */
export async function printSamples(c: OrbitClient, id: string): Promise<void> {
  const chunks: Buffer[] = [];
  let through: number | undefined;
  let after = 0;
  for (;;) {
    const page = await c.eventPage(id, {
      after,
      through,
      view: "samples",
      limit: MAX_EVENT_PAGE_SIZE,
    });
    const legacy = page.through === undefined && page.next == null;
    through ??= page.through;
    if (!legacy && (through === undefined || through !== page.through))
      throw new Error("Invalid resource sample cursor");
    const samples: unknown[] = [];
    let last = after;
    for (const event of page.events) {
      if (event.runId !== id) throw new Error("Invalid resource sample cursor");
      // Older daemons can replay an entire history, including non-samples and newer rows.
      const outside = event.seq <= after || (through !== undefined && event.seq > through);
      if (legacy && outside) continue;
      if (outside || event.seq <= last) throw new Error("Invalid resource sample cursor");
      last = event.seq;
      if (event.kind === "resource_sample") samples.push(JSON.parse(event.message));
    }
    if (samples.length) {
      const items = JSON.stringify(samples, null, 2).slice(2, -2);
      chunks.push(Buffer.from((chunks.length ? ",\n" : "[\n") + items));
    }
    if (page.next == null) break;
    if (through === undefined || page.next !== last || last <= after || last >= through)
      throw new Error("Invalid resource sample cursor");
    after = page.next;
  }
  chunks.push(Buffer.from(chunks.length ? "\n]\n" : "[]\n"));
  for (const chunk of chunks) {
    if (!process.stdout.write(chunk)) await once(process.stdout, "drain");
  }
}

/** Print a run's log; with `follow`, keep printing until the log is fully collected. */
export async function streamLogs(
  c: OrbitClient,
  id: string,
  o: { follow?: boolean; tail?: number } = {},
): Promise<void> {
  let offset = o.tail ? -o.tail : 0;
  let revision: string | undefined;
  let limit: number | undefined;
  for (;;) {
    let chunk: Awaited<ReturnType<OrbitClient["logs"]>>;
    try {
      chunk = await c.logs(id, offset, limit, revision);
    } catch (error) {
      if (!o.follow || !(error instanceof ApiError) || error.status !== 409) throw error;
      await new Promise((r) => setTimeout(r, 1000));
      continue;
    }
    const replaced =
      chunk.reset ||
      offset > chunk.size ||
      (revision !== undefined && chunk.revision !== undefined && revision !== chunk.revision);
    revision = chunk.revision;
    if (replaced) {
      process.stderr.write("[orbit] Log was replaced or shortened; replaying the current log.\n");
      if (!chunk.reset) {
        offset = 0;
        limit = undefined;
        continue;
      }
    }
    if (chunk.text && !process.stdout.write(chunk.text)) await once(process.stdout, "drain");
    offset = chunk.next;
    // Read a known backlog in larger chunks, keeping the first response and live polls small.
    limit = chunk.next > chunk.offset && chunk.next < chunk.size ? 1024 * 1024 : undefined;
    if (limit) continue;
    if (!o.follow || chunk.eof) break;
    await new Promise((r) => setTimeout(r, 1000));
  }
}

/** Follow an accepted Run through its final status, which can lag the last log line. */
export async function followRun<T>(
  c: OrbitClient,
  id: string,
  command: FollowCommand,
  result: (id: string) => Promise<T | null>,
): Promise<T> {
  try {
    await streamLogs(c, id, { follow: true });
    for (;;) {
      const status = await result(id);
      if (status !== null) return status;
      await new Promise((r) => setTimeout(r, 1000));
    }
  } catch (error) {
    throw runWaitError(error, id, command);
  }
}

type FollowCommand = "wait" | "pull-status";

export function runWaitError(error: unknown, id: string, command: FollowCommand = "wait") {
  const message = error instanceof Error ? error.message : String(error);
  const next =
    error instanceof ApiError && error.status === 404
      ? `Check recent Runs for ${id} with orbit ps --all`
      : command === "pull-status"
        ? `Check the pull with ${shellQuote(["orbit", "data", "pull-status", id])}`
        : `Resume waiting for this Run with ${shellQuote(["orbit", "wait", id])}`;
  return new Error(`${message}\n${next}`, { cause: error });
}
