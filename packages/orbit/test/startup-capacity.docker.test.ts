// Opt-in real Docker check: a task-owned service health check holds startup until its file is ready.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { OrbitClient } from "../src/client/index.ts";
import { orbitPaths } from "../src/config/paths.ts";
import { isTerminal, type Run } from "../src/contracts/index.ts";
import { type StartedDaemon, startDaemon } from "../src/daemon/server.ts";
import { imageExists, inspectContainer } from "../src/executor/docker.ts";

const image = process.env.ORBIT_STARTUP_IMAGE ?? "python:3.12-slim";
const ids: string[] = [];
let root: string;
let gate: string;
let daemon: StartedDaemon;
let client: OrbitClient;

async function ended(id: string): Promise<Run> {
  const deadline = Date.now() + 40_000;
  for (;;) {
    const run = await client.get(id);
    if (isTerminal(run.state) && run.cleanup === "done") return run;
    if (Date.now() >= deadline)
      throw new Error(`Cleanup unconfirmed: ${id} ${run.state}/${run.cleanup}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

describe.runIf(process.env.ORBIT_STARTUP_E2E === "1")("real startup protection", () => {
  beforeAll(async () => {
    expect(await imageExists(image), "prepare the cached image before this bounded check").toBe(
      true,
    );
    root = mkdtempSync(join(tmpdir(), "orbit-startup-real-"));
    gate = join(root, "gate");
    mkdirSync(gate);
    vi.stubEnv("ORBIT_MAX_STARTING", "1");
    daemon = await startDaemon(orbitPaths({ ORBIT_HOME: join(root, "home") }), {
      port: 0,
      tickMs: 100,
    });
    client = new OrbitClient({ url: daemon.url, token: daemon.token, pid: process.pid });
  });
  afterAll(async () => {
    let cleaned = false;
    try {
      if (gate) writeFileSync(join(gate, "ready"), "ready\n");
      for (const id of ids) {
        if (!isTerminal((await client.get(id)).state)) await client.cancel(id);
        const run = await ended(id);
        expect(run.lease?.state).not.toBe("active");
        for (const container of [run.containerId, ...run.services.map((s) => s.containerId)])
          if (container) expect(await inspectContainer(container)).toBeNull();
      }
      cleaned = true;
    } finally {
      await daemon?.stop();
      vi.unstubAllEnvs();
      if (root && cleaned) rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  it("reports the service preparation limit before submission and starts the queued Run when preparation ends", async () => {
    const base = {
      image,
      network: false,
      command: ["python3", "-c", "print('STARTUP_FIXTURE_DONE')"],
      resources: { gpus: 0, cpus: 1, memGB: 0.125 },
      timeoutMin: 1,
    };
    const first = await client.submit({
      ...base,
      name: "Startup service fixture",
      services: [
        {
          name: "gate",
          image,
          cpus: 1,
          memGB: 0.125,
          noNetwork: true,
          command: ["python3", "-c", "import time; time.sleep(90)"],
          binds: [{ source: gate, target: "/gate", mode: "ro" }],
          healthcheck: {
            command: [
              "python3",
              "-c",
              "from pathlib import Path; raise SystemExit(0 if Path('/gate/ready').exists() else 1)",
            ],
            intervalSec: 1,
            timeoutSec: 2,
            retries: 60,
          },
        },
      ],
      dependsOn: ["gate"],
    });
    ids.push(first.id);
    await expect
      .poll(async () => (await client.get(first.id)).services.length, {
        timeout: 20_000,
        interval: 200,
      })
      .toBe(1);
    expect((await client.get(first.id)).state).toBe("starting");
    const admission = (await client.ledger()).resources.admission;
    expect(admission).toMatchObject({ starting: 1, maxStarting: 1 });
    expect(admission?.reason).toContain("at most 1 start at once");
    const check = await client.check(base);
    expect(check.ok).toBe(true);
    expect(check.checks.find((c) => c.name === "placement")).toMatchObject({ warn: true });
    expect(check.checks.find((c) => c.name === "placement")?.detail).toContain(
      "at most 1 start at once",
    );
    const next = await client.submit({ ...base, name: "Queued startup fixture" });
    ids.push(next.id);
    await expect
      .poll(async () => (await client.get(next.id)).reason, { timeout: 10_000, interval: 200 })
      .toContain("at most 1 start at once");
    expect((await client.get(next.id)).state).toBe("queued");
    writeFileSync(join(gate, "ready"), "ready\n");
    for (const id of ids)
      expect(await ended(id)).toMatchObject({
        state: "succeeded",
        cleanup: "done",
        lease: { state: "released" },
      });
    expect((await client.ledger()).resources.admission).toEqual({
      starting: 0,
      maxStarting: 1,
      activeDockerRuns: 0,
      reason: null,
    });
    expect((await client.check(base)).checks.find((c) => c.name === "placement")?.detail).toContain(
      "resources fit",
    );
  }, 70_000);
});
