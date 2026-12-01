// Opt-in real Docker/cgroup check: one CPU, no GPUs/network, isolated home and bounded warm steps.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OrbitClient } from "../src/client/index.ts";
import { orbitPaths } from "../src/config/paths.ts";
import { isTerminal, type Run } from "../src/contracts/index.ts";
import { type StartedDaemon, startDaemon } from "../src/daemon/server.ts";
import { imageExists, inspectContainer } from "../src/executor/docker.ts";

const image = process.env.ORBIT_CPU_IMAGE ?? "python:3.12-slim";
let root: string;
let daemon: StartedDaemon;
let client: OrbitClient;
let runId: string | undefined;

async function ended(id: string): Promise<Run> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const run = await client.get(id);
    if (isTerminal(run.state) && run.cleanup === "done") return run;
    if (Date.now() >= deadline)
      throw new Error(`Cleanup unconfirmed: ${id} ${run.state}/${run.cleanup}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

async function start(): Promise<void> {
  daemon = await startDaemon(orbitPaths({ ORBIT_HOME: join(root, "home") }), {
    port: 0,
    tickMs: 100,
    usageMs: 1000,
  });
  client = new OrbitClient({ url: daemon.url, token: daemon.token, pid: process.pid });
}

describe.runIf(process.env.ORBIT_CPU_E2E === "1")("real CPU admission attribution", () => {
  beforeAll(async () => {
    expect(await imageExists(image), "prepare the cached image before this bounded check").toBe(
      true,
    );
    root = mkdtempSync(join(tmpdir(), "orbit-cpu-real-"));
    await start();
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
  }, 45_000);

  it("credits measured CPU, drops idle usage, rebuilds after restart and holds budgets until cleanup", async () => {
    const run = await client.submit({
      image,
      name: "CPU attribution fixture",
      network: false,
      resources: { gpus: 0, cpus: 1, memGB: 0.25 },
      timeoutMin: 2,
      warm: { idleTimeoutMin: 1 },
      command: [
        "python3",
        "-c",
        "import time\nend=time.monotonic()+8\nwhile time.monotonic()<end: pass\nprint('CPU_IDLE', flush=True)",
      ],
    });
    runId = run.id;
    await expect
      .poll(async () => (await client.ledger()).resources.cpu.usedByRunCpus?.[run.id] ?? 0, {
        timeout: 20_000,
        interval: 250,
      })
      .toBeGreaterThan(0.1);
    await expect
      .poll(async () => (await client.warm(run.id)).warm?.steps[0]?.state, {
        timeout: 15_000,
        interval: 250,
      })
      .toBe("succeeded");
    await expect
      .poll(async () => (await client.ledger()).resources.cpu.usedByRunCpus?.[run.id] ?? 99, {
        timeout: 10_000,
        interval: 250,
      })
      .toBeLessThan(0.05);
    const idle = await client.get(run.id);
    expect(idle).toMatchObject({ state: "running", lease: { state: "active", cpus: 1 } });
    expect(idle.usage?.peakCpus).toBeGreaterThan(0.1);
    expect((await client.ledger()).resources.cpu.scheduling).toMatchObject({
      reservedCpus: 1,
      measuredRuns: 1,
      totalRuns: 1,
    });
    await daemon.stop();
    await start();
    expect((await client.ledger()).resources.cpu.usedByRunCpus?.[run.id]).toBeUndefined();
    expect((await client.get(run.id)).containerId).toBe(idle.containerId);
    await expect
      .poll(async () => (await client.ledger()).resources.cpu.usedByRunCpus?.[run.id] ?? 99, {
        timeout: 10_000,
        interval: 250,
      })
      .toBeLessThan(0.05);
    await client.closeWarm(run.id);
    await ended(run.id);
    expect((await client.ledger()).resources.cpu.scheduling).toMatchObject({
      reservedCpus: 0,
      creditedCpus: 0,
      measuredRuns: 0,
      totalRuns: 0,
    });
    if (idle.containerId) expect(await inspectContainer(idle.containerId)).toBeNull();
  }, 60_000);
});
