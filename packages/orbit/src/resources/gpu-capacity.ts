import type { Gpu, GpuMemoryCapacity, Lease } from "../contracts/index.ts";

/** Retain at least 1 GiB or 5% of each card for driver overhead and measurement changes. */
export function gpuHeadroomMiB(total: number): number {
  return Math.max(1024, Math.ceil(total * 0.05));
}

/** Measured occupancy plus reservations not yet visible in the driver, never subtracted twice. */
export function gpuCapacity(gpu: Gpu, leases: Lease[]): GpuMemoryCapacity {
  const holders = leases.filter(
    (lease) => lease.state === "active" && lease.gpuIds.includes(gpu.uuid),
  );
  const exclusive: string[] = [];
  const shared: { runId: string; role: string; reservedMiB: number; usedMiB: number }[] = [];
  const measured = new Map<string, number>();
  let processesMiB = 0;
  for (const process of gpu.processes) {
    const used = Math.max(0, process.memMiB);
    processesMiB += used;
    if (process.runId !== null)
      measured.set(process.runId, (measured.get(process.runId) ?? 0) + used);
  }
  let attributed = 0;
  let charged = 0;
  for (const lease of holders) {
    const roles = lease.roles.filter((role) => role.gpuIds.includes(gpu.uuid));
    // Legacy, incomplete or ambiguous role records retain an exclusive hold.
    if (roles.length !== 1 || !roles[0]?.gpuReservationGB) {
      exclusive.push(lease.runId);
      continue;
    }
    const role = roles[0];
    const usedMiB = measured.get(lease.runId) ?? 0;
    // A repeated holder still reserves capacity, but can claim its measured usage only once.
    measured.delete(lease.runId);
    const reservedMiB = Math.ceil((role.gpuReservationGB as number) * 1024);
    shared.push({ runId: lease.runId, role: role.role, reservedMiB, usedMiB });
    attributed += usedMiB;
    charged += Math.max(reservedMiB, usedMiB);
  }
  const headroomMiB = gpuHeadroomMiB(gpu.memTotalMiB);
  const observedMiB = Math.max(gpu.memUsedMiB, gpu.externalMemMiB, processesMiB);
  // Unknown owners and unlisted driver allocations remain charged as external usage.
  const externalMiB = Math.max(0, observedMiB - attributed);
  const freeMiB =
    gpu.memoryReliable && !exclusive.length
      ? Math.max(0, Math.floor(gpu.memTotalMiB - headroomMiB - externalMiB - charged))
      : 0;
  return {
    headroomMiB,
    observedMiB,
    externalMiB,
    reservedMiB: shared.reduce((n, item) => n + item.reservedMiB, 0),
    freeMiB,
    exclusive,
    shared,
  };
}
