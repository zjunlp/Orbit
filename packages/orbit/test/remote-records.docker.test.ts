// Real CPU Docker execution and two daemons on this host; no simulated worker or Docker replies.
import { createHash } from "node:crypto";
import { createReadStream, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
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
let runId: string | undefined;
const image = process.env.ORBIT_REMOTE_RECORDS_IMAGE ?? "python:3.12-slim";
// Mirroring is advanced explicitly, so final backlog and restart offsets are deterministic.
const options = { port: 0, tickMs: 100, heartbeatMs: 200, syncMs: 3_600_000 };
const endpoint = (daemon: StartedDaemon) =>
  new OrbitClient({ url: daemon.url, token: daemon.token, pid: process.pid });
const clean = (run: Run) => isTerminal(run.state) && run.cleanup === "done";
async function until(client: OrbitClient, id: string): Promise<Run> {
  const end = Date.now() + 55_000;
  for (;;) {
    const run = await client.get(id).catch((error: Error & { status?: number }) => {
      if (error.status === 404) return null;
      throw error;
    });
    if (run && clean(run)) return run;
    if (Date.now() > end) throw new Error(`${id} did not finish: ${run?.state}/${run?.cleanup}`);
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
}
async function digest(path: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}
async function startPrimary() {
  primary = await startDaemon(
    orbitPaths({
      ORBIT_HOME: join(root, "primary"),
      ORBIT_NODE: "records-primary",
      ORBIT_GPUS: "none",
    }),
    options,
  );
  client = endpoint(primary);
}

describe.runIf(process.env.ORBIT_REMOTE_RECORDS_E2E === "1")(
  "final remote records with real Docker",
  () => {
    beforeAll(async () => {
      expect(await imageExists(image), "prepare the cached image before this bounded check").toBe(
        true,
      );
      root = mkdtempSync(join(tmpdir(), "orbit-remote-records-real-"));
      worker = await startDaemon(
        orbitPaths({
          ORBIT_HOME: join(root, "worker"),
          ORBIT_NODE: "records-worker",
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
      await startPrimary();
      await client.nodeAdd(`http://127.0.0.1:${port}`, worker.cluster.clusterToken());
    }, 60_000);
    afterAll(async () => {
      let cleaned = false;
      try {
        if (runId) {
          const before = await workerClient.get(runId);
          if (!isTerminal(before.state)) await workerClient.cancel(runId);
          const done = await until(workerClient, runId);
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
    it("retains the final backlog across primary restart and matches every worker byte after draining", async () => {
      runId = (
        await client.submit({
          image,
          name: "Remote records fixture",
          network: false,
          timeoutMin: 2,
          resources: { node: "records-worker", gpus: 0, cpus: 1, memGB: 0.25 },
          command: [
            "python3",
            "-u",
            "-c",
            [
              "import os, sys, json",
              "chunk = ('x' * 1023 + '\\n') * 1024",
              "for _ in range(65): sys.stdout.write(chunk)",
              "print('REMOTE_RECORDS_DONE 中文 🧪')",
              "with open(os.environ['ORBIT_METRICS'], 'w') as f: f.write(json.dumps({'step': 65, 'final/loss': 0.125}) + '\\n')",
            ].join("\n"),
          ],
        })
      ).id;
      const done = await until(workerClient, runId);
      expect(done.state).toBe("succeeded");
      expect(await inspectContainer(done.containerId as string)).toBeNull();
      const workerDirs = worker.runs.dirs(runId);
      expect(statSync(workerDirs.log).size).toBeGreaterThan(65 * 1024 * 1024);
      await primary.cluster.syncAll();
      expect(await client.get(runId)).toMatchObject({
        state: "succeeded",
        cleanup: "done",
        lease: { state: "released" },
        recordSync: "pending",
      });
      const firstBytes = statSync(primary.runs.dirs(runId).log).size;
      expect(firstBytes).toBe(64 * 1024 * 1024);
      expect((await client.logs(runId, firstBytes)).eof).toBe(false);
      await primary.stop();
      await startPrimary();
      expect((await client.get(runId)).recordSync).toBe("pending");
      expect(statSync(primary.runs.dirs(runId).log).size).toBe(firstBytes);
      await primary.cluster.syncAll();
      expect((await client.get(runId)).recordSync).toBe("complete");
      const localDirs = primary.runs.dirs(runId);
      expect(await digest(localDirs.log)).toBe(await digest(workerDirs.log));
      expect(readFileSync(localDirs.metrics)).toEqual(readFileSync(workerDirs.metrics));
      expect((await client.metrics(runId)).summary["final/loss"]).toBe(0.125);
      const tail = await client.logs(runId, -512);
      expect(tail.text).toContain("REMOTE_RECORDS_DONE 中文 🧪");
      expect(tail.eof).toBe(true);
      expect((await client.events(runId)).filter((event) => event.kind === "records")).toHaveLength(
        1,
      );
      expect((await workerClient.list()).filter((run) => run.id === runId)).toHaveLength(1);
    }, 90_000);
  },
);
