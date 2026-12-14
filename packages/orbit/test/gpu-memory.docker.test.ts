// Opt-in real GPU/Docker checks. Task-owned containers allocate 16 MiB each; no kernels/model.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OrbitClient } from "../src/client/index.ts";
import { orbitPaths } from "../src/config/paths.ts";
import { isTerminal, type Run } from "../src/contracts/index.ts";
import { type StartedDaemon, startDaemon } from "../src/daemon/server.ts";
import { containersWithLabel, imageExists, inspectContainer } from "../src/executor/docker.ts";
import { LABEL_PARENT } from "../src/executor/layout.ts";

const image = process.env.ORBIT_GPU_IMAGE ?? "python:3.12-slim";
const uuid = process.env.ORBIT_GPU_UUID;
let root: string;
let daemon: StartedDaemon;
let client: OrbitClient;
const runs: string[] = [];
const command = [
  "python3",
  "-c",
  [
    "import ctypes as c, time",
    "cuda = c.CDLL('libcuda.so.1')",
    "def check(code):",
    "    if code: raise RuntimeError('CUDA driver error %s' % code)",
    "check(cuda.cuInit(0))",
    "count = c.c_int()",
    "check(cuda.cuDeviceGetCount(c.byref(count)))",
    "assert count.value == 1, 'container must see exactly its leased GPU'",
    "dev = c.c_int()",
    "check(cuda.cuDeviceGet(c.byref(dev), 0))",
    "ctx = c.c_void_p()",
    "check(cuda.cuDevicePrimaryCtxRetain(c.byref(ctx), dev))",
    "cuda.cuCtxSetCurrent.argtypes = [c.c_void_p]",
    "check(cuda.cuCtxSetCurrent(ctx))",
    "ptr = c.c_uint64()",
    "cuda.cuMemAlloc_v2.argtypes = [c.POINTER(c.c_uint64), c.c_size_t]",
    "check(cuda.cuMemAlloc_v2(c.byref(ptr), 16 * 1024 * 1024))",
    "print('GPU_MEMORY_READY', flush=True)",
    "time.sleep(25)",
    "cuda.cuMemFree_v2.argtypes = [c.c_uint64]",
    "check(cuda.cuMemFree_v2(ptr))",
  ].join("\n"),
];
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

describe.runIf(process.env.ORBIT_GPU_SHARE_E2E === "1")("real shared GPU memory leases", () => {
  beforeAll(async () => {
    expect(
      uuid,
      "set ORBIT_GPU_UUID to one reviewed card with adequate remaining memory",
    ).toBeTruthy();
    expect(await imageExists(image), "prepare the local image before this bounded check").toBe(
      true,
    );
    root = mkdtempSync(join(tmpdir(), "orbit-gpu-memory-real-"));
    daemon = await startDaemon(orbitPaths({ ORBIT_HOME: join(root, "home"), ORBIT_GPUS: uuid }), {
      port: 0,
      tickMs: 100,
    });
    client = new OrbitClient({ url: daemon.url, token: daemon.token, pid: process.pid });
  });
  afterAll(async () => {
    let cleaned = false;
    try {
      for (const id of runs) {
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
  }, 60_000);
  it("runs two real CUDA contexts on the same occupied card and releases both leases only after cleanup", async () => {
    const spec = {
      image,
      command,
      network: false,
      resources: { gpus: 1, gpuIds: [uuid as string], gpuReservationGB: 2, cpus: 1, memGB: 1 },
      timeoutMin: 1,
    };
    for (let index = 0; index < 2; index++) {
      const run = await client.submit({ ...spec, name: `GPU memory fixture ${index + 1}` });
      runs.push(run.id);
      await expect
        .poll(
          async () => {
            const current = await client.get(run.id);
            if (isTerminal(current.state))
              throw new Error(`${current.state}: ${(await client.logs(run.id, 0)).text}`);
            return (await client.logs(run.id, 0)).text.includes("GPU_MEMORY_READY");
          },
          { timeout: 25_000, interval: 200 },
        )
        .toBe(true);
    }
    const current = await Promise.all(runs.map((id) => client.get(id)));
    expect(current.every((run) => run.state === "running" && run.lease?.state === "active")).toBe(
      true,
    );
    for (const run of current) {
      expect(run.lease?.gpuIds).toEqual([uuid]);
      expect(run.lease?.roles[0]?.gpuReservationGB).toBe(2);
    }
    const ledger = await client.ledger();
    const gpu = ledger.resources.gpus.find((card) => card.uuid === uuid);
    expect(gpu?.scheduling?.shared.map((item) => item.runId).sort()).toEqual([...runs].sort());
    expect(gpu?.scheduling?.reservedMiB).toBe(4096);
    expect(gpu?.memoryReliable).toBe(true);
    expect(gpu?.externalMemMiB).toBeGreaterThanOrEqual(gpu?.memUsedMiB ?? Infinity);
    expect(gpu?.externalMemMiB).toBeGreaterThanOrEqual(
      gpu?.processes.reduce((sum, process) => sum + process.memMiB, 0) ?? Infinity,
    );
    await daemon.stop();
    daemon = await startDaemon(orbitPaths({ ORBIT_HOME: join(root, "home"), ORBIT_GPUS: uuid }), {
      port: 0,
      tickMs: 100,
    });
    client = new OrbitClient({ url: daemon.url, token: daemon.token, pid: process.pid });
    for (const before of current) {
      const restored = await client.get(before.id);
      expect(restored).toMatchObject({
        state: "running",
        containerId: before.containerId,
        lease: { state: "active", roles: [{ gpuReservationGB: 2 }] },
      });
    }
    for (const id of runs) {
      const finished = await ended(id);
      expect(finished).toMatchObject({
        state: "succeeded",
        cleanup: "done",
        lease: { state: "released" },
      });
      expect(finished.usage?.peakGpuMemPerCardGB).toBeGreaterThan(0);
      expect(finished.usage?.peakGpuMemGB).toBe(finished.usage?.peakGpuMemPerCardGB);
    }
  }, 60_000);

  it("attributes a GPU service to its parent Run and releases its reservation after cancellation", async () => {
    const run = await client.submit({
      name: "GPU service attribution fixture",
      image,
      network: false,
      command: ["sh", "-c", "sleep 45"],
      resources: { gpus: 0, cpus: 1, memGB: 0.5 },
      timeoutMin: 1,
      services: [
        {
          name: "policy",
          role: "policy",
          image,
          command,
          gpus: 1,
          gpuReservationGB: 2,
          cpus: 1,
          memGB: 0.5,
        },
      ],
    });
    runs.push(run.id);
    await expect
      .poll(
        async () => {
          const current = await client.get(run.id);
          if (isTerminal(current.state)) throw new Error(`${current.state}: ${current.reason}`);
          const gpu = (await client.ledger()).resources.gpus.find((card) => card.uuid === uuid);
          return gpu?.scheduling?.shared.find((holder) => holder.runId === run.id)?.usedMiB ?? 0;
        },
        { timeout: 20_000, interval: 250 },
      )
      .toBeGreaterThan(0);
    const children = await containersWithLabel(LABEL_PARENT, run.id);
    expect(children).toHaveLength(1);
    const current = await client.get(run.id);
    expect(current.lease?.roles.find((role) => role.role === "policy")).toMatchObject({
      gpuIds: [uuid],
      gpuReservationGB: 2,
    });
    const gpu = (await client.ledger()).resources.gpus.find((card) => card.uuid === uuid);
    const owned = gpu?.processes.filter((process) => process.runId === run.id) ?? [];
    expect(owned.length).toBeGreaterThan(0);
    expect(owned.every((process) => process.container?.endsWith("-policy"))).toBe(true);
    const capacity = gpu?.scheduling;
    if (!capacity) throw new Error("missing real GPU capacity report");
    expect(capacity.shared.find((holder) => holder.runId === run.id)?.usedMiB).toBe(
      owned.reduce((sum, process) => sum + process.memMiB, 0),
    );
    expect(capacity.externalMiB).toBe(
      Math.max(
        0,
        capacity.observedMiB - capacity.shared.reduce((sum, holder) => sum + holder.usedMiB, 0),
      ),
    );
    await client.cancel(run.id);
    expect(await ended(run.id)).toMatchObject({
      state: "cancelled",
      cleanup: "done",
      lease: { state: "released" },
    });
    for (const id of children ?? []) expect(await inspectContainer(id)).toBeNull();
    expect(await containersWithLabel(LABEL_PARENT, run.id)).toEqual([]);
    expect(
      (await client.ledger()).resources.gpus
        .find((card) => card.uuid === uuid)
        ?.scheduling?.shared.map((holder) => holder.runId),
    ).not.toContain(run.id);
  }, 60_000);
});
