// Opt-in real Docker/TUN sharing. Opens the character node; creates no interfaces or traffic.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { formatLedger } from "../src/cli/format.ts";
import { OrbitClient } from "../src/client/index.ts";
import { orbitPaths } from "../src/config/paths.ts";
import { isTerminal, type Run } from "../src/contracts/index.ts";
import { type StartedDaemon, startDaemon } from "../src/daemon/server.ts";
import { imageExists, inspectContainer } from "../src/executor/docker.ts";

const image = process.env.ORBIT_DEVICE_IMAGE ?? "python:3.12-slim";
let root: string;
let daemon: StartedDaemon;
let client: OrbitClient;
const ids: string[] = [];

async function ended(id: string): Promise<Run> {
  const deadline = Date.now() + 35_000;
  for (;;) {
    const run = await client.get(id);
    if (isTerminal(run.state) && run.cleanup === "done") return run;
    if (Date.now() >= deadline)
      throw new Error(`Cleanup unconfirmed: ${id} ${run.state}/${run.cleanup}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

describe.runIf(process.env.ORBIT_DEVICE_E2E === "1")("real shared device admission", () => {
  beforeAll(async () => {
    expect(await imageExists(image), "prepare the local image before this bounded check").toBe(
      true,
    );
    root = mkdtempSync(join(tmpdir(), "orbit-devices-real-"));
    daemon = await startDaemon(orbitPaths({ ORBIT_HOME: join(root, "home") }), {
      port: 0,
      tickMs: 100,
    });
    client = new OrbitClient({ url: daemon.url, token: daemon.token, pid: process.pid });
    expect(
      (await client.ledger()).resources.devices.find((device) => device.class === "net-tun"),
    ).toMatchObject({ shared: true, count: 1, paths: ["/dev/net/tun"] });
  });
  afterAll(async () => {
    let cleaned = false;
    try {
      for (const id of ids) {
        if (!isTerminal((await client.get(id)).state)) await client.cancel(id);
        const run = await ended(id);
        expect(run.lease?.state).toBe("released");
        if (run.containerId) expect(await inspectContainer(run.containerId)).toBeNull();
      }
      cleaned = true;
    } finally {
      await daemon?.stop();
      if (root && cleaned) rmSync(root, { recursive: true, force: true });
    }
  }, 45_000);

  it("lets two containers open one shared node and retains users until confirmed cleanup", async () => {
    for (let index = 0; index < 2; index++) {
      const run = await client.submit({
        name: `Shared device fixture ${index + 1}`,
        image,
        network: false,
        resources: { gpus: 0, cpus: 1, memGB: 0.25 },
        devices: [{ class: "net-tun", count: 1 }],
        timeoutMin: 1,
        command: [
          "python3",
          "-c",
          "import os,time; fd=os.open('/dev/net/tun', os.O_RDWR); print('SHARED_DEVICE_READY', flush=True); time.sleep(25); os.close(fd)",
        ],
      });
      ids.push(run.id);
      await expect
        .poll(
          async () => {
            const current = await client.get(run.id);
            if (isTerminal(current.state))
              throw new Error(`${current.state}: ${(await client.logs(run.id, 0)).text}`);
            return (await client.logs(run.id, 0)).text.includes("SHARED_DEVICE_READY");
          },
          { timeout: 20_000, interval: 200 },
        )
        .toBe(true);
    }
    for (const id of ids) {
      const run = await client.get(id);
      expect(run.state).toBe("running");
      expect(run.lease?.roles[0]?.devices).toEqual([
        { class: "net-tun", count: 1, paths: ["/dev/net/tun"] },
      ]);
    }
    const ledger = await client.ledger();
    expect(ledger.leases).toHaveLength(2);
    expect(formatLedger(ledger)).toContain("device  net-tun  1 present (shared)");
    for (const id of ids)
      expect(await ended(id)).toMatchObject({
        state: "succeeded",
        cleanup: "done",
        lease: { state: "released" },
      });
    expect((await client.ledger()).leases).toEqual([]);
  }, 65_000);
});
