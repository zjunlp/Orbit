import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import type { OrbitClient } from "../client/index.ts";
import type { Ledger } from "../contracts/index.ts";

/** Local probe only. Exclude process details, paths, node names and raw diagnostics. */
export function resourceSample({ resources: r, leases, queued }: Ledger) {
  const { cpu, memory, admission } = r;
  return {
    at: new Date().toISOString(),
    probedAt: r.probedAt,
    cpu: {
      count: cpu.count,
      admissionBusyCpus: cpu.busy,
      ticks: cpu.ticks ?? null,
      load1: cpu.load1,
      ...cpu.scheduling,
    },
    memory: { totalGB: memory.totalGB, availableGB: memory.availableGB, ...memory.scheduling },
    diskFreeGB: r.disk.freeGB,
    gpuProbeFailed: Boolean(r.gpuError),
    gpus: r.gpus.map((g) => ({
      index: g.index,
      utilPct: g.utilPct,
      totalMiB: g.memTotalMiB,
      usedMiB: g.memoryReliable === false ? null : g.memUsedMiB,
    })),
    starting: admission?.starting ?? null,
    maxStarting: admission?.maxStarting ?? null,
    activeDockerRuns: admission?.activeDockerRuns ?? null,
    maxConcurrentDockerRuns: admission?.maxConcurrentDockerRuns ?? null,
    queued: queued.map((q) => q.runId),
    leases: leases
      .filter((l) => l.node === r.node && l.state === "active")
      .map((l) => ({
        runId: l.runId,
        cpus: l.cpus,
        memGB: l.memGB,
        gpus: l.gpuIds.length,
        observedCpus: cpu.usedByRunCpus?.[l.runId] ?? null,
        observedAnonGB: memory.usedByRunGB?.[l.runId] ?? null,
      })),
  };
}

export async function sampleResources(
  connect: () => Promise<OrbitClient>,
  interval: number,
  count?: number,
) {
  if (!Number.isFinite(interval) || interval < 1 || interval * 1000 > 2147483647)
    throw new Error("--sample needs an interval of 1 to 2147483 seconds");
  if (count !== undefined && (!Number.isSafeInteger(count) || count < 1))
    throw new Error("--count needs a positive integer");
  const client = await connect();
  for (let i = 0; count === undefined || i < count; i++) {
    if (i) await delay(interval * 1000);
    const row = resourceSample(await client.ledger());
    if (!process.stdout.write(`${JSON.stringify(row)}\n`)) await once(process.stdout, "drain");
  }
}
