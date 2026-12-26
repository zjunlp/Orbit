// Real CPU Docker execution and two daemons on this host; no simulated worker or Docker replies.
import { createHash } from "node:crypto";
import {
  createReadStream,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { OrbitClient } from "../src/client/index.ts";
import { NodeClient } from "../src/cluster/client.ts";
import { orbitPaths } from "../src/config/paths.ts";
import { isTerminal, type Run } from "../src/contracts/index.ts";
import { type StartedDaemon, startDaemon } from "../src/daemon/server.ts";
import { containersWithLabel, imageExists, inspectContainer } from "../src/executor/docker.ts";
import { LABEL_HOME } from "../src/executor/layout.ts";

let root: string;
let primary: StartedDaemon;
let worker: StartedDaemon;
let client: OrbitClient;
let workerClient: OrbitClient;
const pending = new Set<string>();
const startMs = 120_000;
const image = process.env.ORBIT_REMOTE_RECORDS_IMAGE ?? "python:3.12-slim";
// Mirroring is advanced explicitly, so final backlog and restart offsets are deterministic.
const options = {
  link: async () => new NodeClient(worker.url, worker.cluster.workerToken()),
  port: 0,
  tickMs: 100,
  heartbeatMs: 200,
  syncMs: 3_600_000,
};
const endpoint = (daemon: StartedDaemon) =>
  new OrbitClient({ url: daemon.url, token: daemon.token, pid: process.pid });
const clean = (run: Run) => isTerminal(run.state) && run.cleanup === "done";
async function until(client: OrbitClient, id: string, timeout = startMs): Promise<Run> {
  const end = Date.now() + timeout;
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
      await startPrimary();
      await client.nodeAdd("records-worker");
    }, 80_000);
    beforeEach(() => {
      expect(pending.size, "a previous fixture still needs cleanup").toBe(0);
    });
    afterEach(async () => {
      for (const id of pending) {
        const before = await workerClient.get(id);
        if (!isTerminal(before.state)) await workerClient.cancel(id);
        // A Docker start may outlive a failed assertion. Keep its daemon alive through cleanup.
        const done = await until(workerClient, id, 330_000);
        expect(done.lease?.state).toBe("released");
        if (done.containerId) expect(await inspectContainer(done.containerId)).toBeNull();
        pending.delete(id);
      }
    }, 420_000);
    afterAll(async () => {
      try {
        await primary?.stop();
      } finally {
        await worker?.stop();
      }
      if (root && !pending.size) {
        if (worker) {
          const home = createHash("sha256")
            .update(realpathSync(join(root, "worker")))
            .digest("hex")
            .slice(0, 12);
          expect(await containersWithLabel(LABEL_HOME, home)).toEqual([]);
        }
        rmSync(root, { recursive: true, force: true });
      }
    }, 90_000);
    it(
      "retains the final backlog across primary restart and matches every worker byte after draining",
      async () => {
        const runId = (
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
        pending.add(runId);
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
        // Daemon readiness precedes the first asynchronous worker heartbeat.
        await expect
          .poll(() => primary.cluster.nodeStatus(), { timeout: 10_000 })
          .toMatchObject([{ name: "records-worker", mode: "execute", online: true }]);
        await primary.cluster.syncAll();
        expect((await client.get(runId)).recordSync).toBe("complete");
        const localDirs = primary.runs.dirs(runId);
        expect(await digest(localDirs.log)).toBe(await digest(workerDirs.log));
        expect(readFileSync(localDirs.metrics)).toEqual(readFileSync(workerDirs.metrics));
        expect((await client.metrics(runId)).summary["final/loss"]).toBe(0.125);
        const tail = await client.logs(runId, -512);
        expect(tail.text).toContain("REMOTE_RECORDS_DONE 中文 🧪");
        expect(tail.eof).toBe(true);
        expect(
          (await client.events(runId)).filter((event) => event.kind === "records"),
        ).toHaveLength(1);
        expect((await workerClient.list()).filter((run) => run.id === runId)).toHaveLength(1);
      },
      startMs + 60_000,
    );
    it(
      "replays the source after worker recovery even when the mirrored log has regrown",
      async () => {
        const runId = (
          await client.submit({
            image,
            name: "Log source recovery fixture",
            network: false,
            timeoutMin: 2,
            resources: { node: "records-worker", gpus: 0, cpus: 1, memGB: 0.25 },
            command: [
              "python3",
              "-u",
              "-c",
              "import time\nfor i in range(150):\n print(f'LOG_RECOVERY_{i:03d} 中文 🧪', flush=True)\n time.sleep(0.1)",
            ],
          })
        ).id;
        pending.add(runId);
        const deadline = Date.now() + startMs;
        for (;;) {
          const chunk = await workerClient
            .logs(runId, 0)
            .catch((error: Error & { status?: number }) => {
              if (error.status === 404) return null;
              throw error;
            });
          if (chunk?.text.includes("LOG_RECOVERY_000")) break;
          if (Date.now() > deadline) throw new Error("Docker log source did not start");
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        await primary.cluster.syncAll();
        const first = await client.logs(runId, 0);
        expect(first.text).toContain("LOG_RECOVERY_000");
        expect(first.eof).toBe(false);
        const container = (await workerClient.get(runId)).containerId;
        expect(container).toBeTruthy();
        await worker.stop();
        expect((await inspectContainer(container as string))?.running).toBe(true);
        worker = await startDaemon(
          orbitPaths({
            ORBIT_HOME: join(root, "worker"),
            ORBIT_NODE: "records-worker",
            ORBIT_GPUS: "none",
          }),
          options,
        );
        workerClient = endpoint(worker);
        const done = await until(workerClient, runId);
        expect(done.state).toBe("succeeded");
        expect(done.containerId).toBe(container);
        expect((await workerClient.events(runId)).some((event) => event.kind === "recovered")).toBe(
          true,
        );
        await primary.cluster.syncAll();
        const replay = await client.logs(runId, first.next, undefined, first.revision);
        expect(replay.size).toBeGreaterThan(first.size);
        expect(replay).toMatchObject({ offset: 0, reset: true, eof: true });
        expect(replay.revision).not.toBe(first.revision);
        expect(replay.text).toContain("LOG_RECOVERY_000 中文 🧪");
        expect(replay.text).toContain("LOG_RECOVERY_149 中文 🧪");
        expect(replay.text.match(/LOG_RECOVERY_000/g)).toHaveLength(1);
        expect(await digest(primary.runs.dirs(runId).log)).toBe(
          await digest(worker.runs.dirs(runId).log),
        );
        expect(await client.get(runId)).toMatchObject({
          recordSync: "complete",
          cleanup: "done",
          lease: { state: "released" },
        });
        expect(await inspectContainer(container as string)).toBeNull();
      },
      startMs + 60_000,
    );
  },
);
