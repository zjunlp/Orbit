import { ApiError, type OrbitClient } from "../client/index.ts";
import { TERMINAL_STATES } from "../contracts/index.ts";

/** Print a run's log; with `follow`, keep printing until the log is fully collected. */
export async function streamLogs(
  c: OrbitClient,
  id: string,
  o: { follow?: boolean; tail?: number } = {},
): Promise<void> {
  let offset = o.tail ? -o.tail : 0;
  let revision: string | undefined;
  for (;;) {
    let chunk: Awaited<ReturnType<OrbitClient["logs"]>>;
    try {
      chunk = await c.logs(id, offset, undefined, revision);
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
        continue;
      }
    }
    if (chunk.text) process.stdout.write(chunk.text);
    offset = chunk.next;
    if (chunk.next > chunk.offset && chunk.next < chunk.size) continue;
    if (!o.follow || chunk.eof) break;
    await new Promise((r) => setTimeout(r, 1000));
  }
}

/** Poll until the run ended and its cleanup is settled. */
export async function waitRun(c: OrbitClient, id: string) {
  for (;;) {
    const run = await c.get(id);
    if (TERMINAL_STATES.includes(run.state) && run.cleanup !== "pending") return run;
    await new Promise((r) => setTimeout(r, 1000));
  }
}
