// Two real daemons on this host and one task-owned CPU Docker Run; no simulated Docker replies.
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OrbitClient } from "../src/client/index.ts";
import { orbitPaths } from "../src/config/paths.ts";
import { isTerminal, type Run } from "../src/contracts/index.ts";
import { type StartedDaemon, startDaemon } from "../src/daemon/server.ts";
import { imageExists, inspectContainer } from "../src/executor/docker.ts";

let root: string;
let primary: StartedDaemon;
let worker: StartedDaemon;
let client: OrbitClient;
let workerClient: OrbitClient;
let workerUrl: string;
let runId: string | undefined;
const image = process.env.ORBIT_REMOTE_CLEANUP_IMAGE ?? "python:3.12-slim";
const options = { port: 0, tickMs: 100, heartbeatMs: 200, syncMs: 200 };
const endpoint = (daemon: StartedDaemon) =>
  new OrbitClient({ url: daemon.url, token: daemon.token, pid: process.pid });
async function until(client: OrbitClient, id: string, ready: (run: Run) => boolean): Promise<Run> {
  const end = Date.now() + 35_000;
  for (;;) {
    const run = await client.get(id);
    if (ready(run)) return run;
    if (Date.now() > end) throw new Error(`${id} remains ${run.state}/${run.cleanup}`);
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
}
const clean = (run: Run) => isTerminal(run.state) && run.cleanup === "done";

describe.runIf(process.env.ORBIT_REMOTE_CLEANUP_E2E === "1")(
  "remote cleanup recovery with real Docker",
  () => {
    beforeAll(async () => {
      expect(await imageExists(image), "prepare the cached image before this bounded check").toBe(
        true,
      );
      root = mkdtempSync(join(tmpdir(), "orbit-remote-cleanup-real-"));
      worker = await startDaemon(
        orbitPaths({
          ORBIT_HOME: join(root, "worker"),
          ORBIT_NODE: "cleanup-worker",
          ORBIT_GPUS: "none",
        }),
        options,
      );
      workerClient = endpoint(worker);
      const port = await new Promise<number>((resolve) => {
        const listener = createServer().listen(0, "127.0.0.1", () => {
          const address = listener.address();
          if (!address || typeof address === "string") throw new Error("no test port");
          listener.close(() => resolve(address.port));
        });
      });
      await worker.cluster.setExpose(`127.0.0.1:${port}`);
      workerUrl = `http://127.0.0.1:${port}`;
      primary = await startDaemon(
        orbitPaths({
          ORBIT_HOME: join(root, "primary"),
          ORBIT_NODE: "cleanup-primary",
          ORBIT_GPUS: "none",
        }),
        options,
      );
      client = endpoint(primary);
      await client.nodeAdd(workerUrl, worker.cluster.clusterToken());
    });
    afterAll(async () => {
      let cleaned = false;
      try {
        if (runId) {
          const before = await workerClient.get(runId);
          if (!isTerminal(before.state)) await workerClient.cancel(runId);
          const done = await until(workerClient, runId, clean);
          expect(done.lease?.state).toBe("released");
          if (done.containerId) expect(await inspectContainer(done.containerId)).toBeNull();
        }
        cleaned = true;
      } finally {
        await primary?.stop();
        await worker?.stop();
        if (root && cleaned) rmSync(root, { recursive: true, force: true });
      }
    }, 60_000);

    it("retains a running container's reservation across removal and primary restart, then confirms cancellation and cleanup after rejoin", async () => {
      runId = (
        await client.submit({
          image,
          network: false,
          name: "Remote cleanup fixture",
          command: [
            "python3",
            "-u",
            "-c",
            "import time; print('REMOTE_CLEANUP_READY'); time.sleep(90)",
          ],
          timeoutMin: 2,
          resources: { node: "cleanup-worker", gpus: 0, cpus: 1, memGB: 0.25 },
        })
      ).id;
      const running = await until(client, runId, (run) => run.state === "running");
      expect(running.containerId).toBeTruthy();
      await client.nodeRemove("cleanup-worker");
      const lost = await client.get(runId);
      expect(lost).toMatchObject({ state: "lost", cleanup: "failed", lease: { state: "active" } });
      expect((await inspectContainer(running.containerId as string))?.running).toBe(true);
      await client.cancel(runId);
      expect(await client.get(runId)).toMatchObject({
        state: "lost",
        stopRequested: "cancel",
        cleanup: "failed",
      });
      await primary.stop();
      primary = await startDaemon(
        orbitPaths({
          ORBIT_HOME: join(root, "primary"),
          ORBIT_NODE: "cleanup-primary",
          ORBIT_GPUS: "none",
        }),
        options,
      );
      client = endpoint(primary);
      expect(await client.get(runId)).toMatchObject({
        state: "lost",
        stopRequested: "cancel",
        cleanup: "failed",
        lease: { state: "active" },
      });
      await client.nodeAdd(workerUrl, worker.cluster.clusterToken());
      const recovered = await until(client, runId, clean);
      expect(recovered).toMatchObject({
        state: "lost",
        reason: lost.reason,
        endedAt: lost.endedAt,
        cleanup: "done",
        lease: { state: "released" },
      });
      expect(await until(workerClient, runId, clean)).toMatchObject({
        state: "cancelled",
        cleanup: "done",
        lease: { state: "released" },
      });
      expect(await inspectContainer(running.containerId as string)).toBeNull();
      expect((await workerClient.list()).map((run) => run.id)).toEqual([runId]);
    }, 90_000);
  },
);
