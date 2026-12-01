// Opt-in real Docker/cgroup check: one task-owned CPU container holds 32 MiB, no GPU/model/network.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OrbitClient } from "../src/client/index.ts";
import { orbitPaths } from "../src/config/paths.ts";
import { isTerminal, type Run } from "../src/contracts/index.ts";
import { type StartedDaemon, startDaemon } from "../src/daemon/server.ts";
import { imageExists, inspectContainer } from "../src/executor/docker.ts";

const image = process.env.ORBIT_MEMORY_IMAGE ?? "python:3.12-slim";
let root: string;
let daemon: StartedDaemon;
let client: OrbitClient;
let runId: string | undefined;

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

describe.runIf(process.env.ORBIT_MEMORY_E2E === "1")("real host memory admission", () => {
  beforeAll(async () => {
    expect(await imageExists(image), "prepare the cached image before this bounded check").toBe(
      true,
    );
    root = mkdtempSync(join(tmpdir(), "orbit-memory-real-"));
    daemon = await startDaemon(orbitPaths({ ORBIT_HOME: join(root, "home") }), {
      port: 0,
      tickMs: 100,
    });
    client = new OrbitClient({ url: daemon.url, token: daemon.token, pid: process.pid });
  });
  afterAll(async () => {
    let cleaned = false;
    try {
      if (runId) {
        if (!isTerminal((await client.get(runId)).state)) await client.cancel(runId);
        const run = await ended(runId);
        expect(run.lease?.state).toBe("released");
        if (run.containerId) expect(await inspectContainer(run.containerId)).toBeNull();
      }
      cleaned = true;
    } finally {
      await daemon?.stop();
      if (root && cleaned) rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  it("uses live anonymous memory, retains the remaining budget through restart and releases it after cleanup", async () => {
    const run = await client.submit({
      image,
      name: "Host memory fixture",
      network: false,
      command: [
        "python3",
        "-c",
        "import time; data = bytearray(32 * 1024 * 1024); print('MEMORY_READY', flush=True); time.sleep(30)",
      ],
      resources: { gpus: 0, cpus: 1, memGB: 0.25 },
      timeoutMin: 1,
    });
    runId = run.id;
    await expect
      .poll(
        async () => {
          const current = await client.get(run.id);
          if (isTerminal(current.state))
            throw new Error(`${current.state}: ${(await client.logs(run.id, 0)).text}`);
          return (await client.logs(run.id, 0)).text.includes("MEMORY_READY");
        },
        { timeout: 20_000, interval: 200 },
      )
      .toBe(true);
    await expect
      .poll(async () => (await client.ledger()).resources.memory.usedByRunGB?.[run.id] ?? 0, {
        timeout: 12_000,
        interval: 250,
      })
      .toBeGreaterThan(0.02);
    const memory = (await client.ledger()).resources.memory;
    expect(memory.scheduling).toMatchObject({ reservedGB: 0.25, measuredRuns: 1, totalRuns: 1 });
    expect(memory.scheduling?.pendingGB).toBeGreaterThan(0);
    expect(memory.scheduling?.pendingGB).toBeLessThan(0.23);
    expect(memory.scheduling?.freeGB).toBeLessThanOrEqual(
      memory.availableGB - (memory.scheduling?.pendingGB ?? 0) + 1e-6,
    );
    const before = await client.get(run.id);
    await daemon.stop();
    daemon = await startDaemon(orbitPaths({ ORBIT_HOME: join(root, "home") }), {
      port: 0,
      tickMs: 100,
    });
    client = new OrbitClient({ url: daemon.url, token: daemon.token, pid: process.pid });
    expect(await client.get(run.id)).toMatchObject({
      state: "running",
      containerId: before.containerId,
      lease: { state: "active", memGB: 0.25 },
    });
    expect((await client.ledger()).resources.memory.scheduling?.reservedGB).toBe(0.25);
    const finished = await ended(run.id);
    expect(finished).toMatchObject({
      state: "succeeded",
      cleanup: "done",
      lease: { state: "released" },
    });
    expect((await client.ledger()).resources.memory.scheduling).toMatchObject({
      reservedGB: 0,
      pendingGB: 0,
      totalRuns: 0,
    });
    if (before.containerId) expect(await inspectContainer(before.containerId)).toBeNull();
  }, 80_000);
});
