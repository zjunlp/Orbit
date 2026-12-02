// Opt-in real Docker + GPU leases with idle Python containers; no model, kernels or CUDA allocation.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { OrbitClient } from "../src/client/index.ts";
import { orbitPaths } from "../src/config/paths.ts";
import { isTerminal, type Run } from "../src/contracts/index.ts";
import { type StartedDaemon, startDaemon } from "../src/daemon/server.ts";
import { imageExists, inspectContainer } from "../src/executor/docker.ts";

let root: string;
let daemon: StartedDaemon;
let client: OrbitClient;
const ids: string[] = [];
const image = process.env.ORBIT_GPU_IMAGE ?? "python:3.12-slim";
const uuid = process.env.ORBIT_GPU_UUID;
async function ended(id: string): Promise<Run> {
  const deadline = Date.now() + 45_000;
  for (;;) {
    const run = await client.get(id);
    if (isTerminal(run.state) && run.cleanup === "done") return run;
    if (Date.now() >= deadline)
      throw new Error(`Cleanup unconfirmed: ${id} ${run.state}/${run.cleanup}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}
async function start() {
  daemon = await startDaemon(orbitPaths({ ORBIT_HOME: join(root, "home") }), {
    port: 0,
    tickMs: 100,
  });
  client = new OrbitClient({ url: daemon.url, token: daemon.token, pid: process.pid });
}
async function submit(name: string, reservation: number, seconds: number) {
  const run = await client.submit({
    name,
    image,
    network: false,
    command: [
      "python3",
      "-c",
      `import time; print('QUEUE_FIXTURE_READY', flush=True); time.sleep(${seconds})`,
    ],
    resources: {
      gpus: 1,
      gpuIds: [uuid as string],
      gpuReservationGB: reservation,
      cpus: 1,
      memGB: 1,
    },
    timeoutMin: 1,
  });
  ids.push(run.id);
  return run;
}

describe.runIf(process.env.ORBIT_GPU_QUEUE_E2E === "1")(
  "real GPU queue capacity protection",
  () => {
    beforeAll(async () => {
      expect(
        uuid,
        "set ORBIT_GPU_UUID to a reviewed card with sufficient remaining memory",
      ).toBeTruthy();
      expect(await imageExists(image)).toBe(true);
      vi.stubEnv("ORBIT_QUEUE_GRACE_SEC", "0");
      root = mkdtempSync(join(tmpdir(), "orbit-queue-capacity-real-"));
      await start();
    });
    afterAll(async () => {
      let cleaned = false;
      try {
        for (const id of ids) {
          if (!isTerminal((await client.get(id)).state)) await client.cancel(id);
          const run = await ended(id);
          expect(run.lease?.state ?? "released").toBe("released");
          if (run.containerId) expect(await inspectContainer(run.containerId)).toBeNull();
        }
        cleaned = true;
      } finally {
        await daemon?.stop();
        vi.unstubAllEnvs();
        if (root && cleaned) rmSync(root, { recursive: true, force: true });
      }
    }, 60_000);
    it("reserves no real lease while waiting, restores protection after restart and starts the large request first", async () => {
      for (let i = 0; i < 2; i++) {
        const run = await submit(`Queue holder ${i + 1}`, 2, 25);
        await expect
          .poll(async () => (await client.logs(run.id, 0)).text.includes("QUEUE_FIXTURE_READY"), {
            timeout: 20_000,
            interval: 200,
          })
          .toBe(true);
      }
      const ledger = await client.ledger();
      const gpu = ledger.resources.gpus.find((card) => card.uuid === uuid);
      const free = (gpu?.scheduling?.freeMiB ?? 0) / 1024;
      expect(free).toBeGreaterThan(4);
      const large = await submit(
        "Protected larger GPU request",
        Math.floor((free + 3) * 100) / 100,
        5,
      );
      const small = await submit("Later smaller GPU request", 2, 1);
      await expect
        .poll(async () => (await client.get(small.id)).queue?.blockedBy[0]?.runId, {
          timeout: 10_000,
          interval: 200,
        })
        .toBe(large.id);
      expect((await client.get(large.id)).state).toBe("queued");
      expect((await client.ledger()).leases.map((lease) => lease.runId).sort()).toEqual(
        ids.slice(0, 2).sort(),
      );
      await daemon.stop();
      await start();
      await expect
        .poll(async () => (await client.get(small.id)).queue?.blockedBy[0]?.runId, {
          timeout: 10_000,
          interval: 200,
        })
        .toBe(large.id);
      for (const id of ids)
        expect(await ended(id)).toMatchObject({
          state: "succeeded",
          cleanup: "done",
          lease: { state: "released" },
        });
      const doneLarge = await client.get(large.id);
      const doneSmall = await client.get(small.id);
      expect(Date.parse(doneSmall.startedAt as string)).toBeGreaterThanOrEqual(
        Date.parse(doneLarge.endedAt as string),
      );
      expect((await client.ledger()).leases).toEqual([]);
    }, 90_000);
  },
);
