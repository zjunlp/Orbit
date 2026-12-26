import type { Lease, NodeResources, RoleRequest } from "../contracts/index.ts";
import { allocateRoles, cpuOutside } from "./allocate.ts";
import { EXTERNAL_BUSY_MIB } from "./probe.ts";

export const QUEUE_GRACE_MS = 5 * 60_000;

/** A planning claim derived from the queue, never written to the lease store or used to launch. */
export function queueReservation(
  runId: string,
  roles: RoleRequest[],
  resources: NodeResources,
  leases: Lease[],
): Lease | null {
  const active = leases.filter((lease) => lease.state === "active");
  if (!active.length) return null;
  const after = {
    ...resources,
    cpu: { ...resources.cpu },
    memory: { ...resources.memory },
    gpus: resources.gpus.map((gpu) => ({ ...gpu })),
  };
  const noise = Math.max(1, resources.cpu.count * 0.05);
  after.cpu.busy = cpuOutside(resources, active) + noise;
  after.memory.availableGB = Math.min(
    resources.memory.totalGB,
    resources.memory.availableGB +
      active.reduce((sum, lease) => {
        const used = resources.memory.usedByRunGB?.[lease.runId];
        return sum + (used !== undefined && Number.isFinite(used) && used >= 0 ? used : 0);
      }, 0),
  );
  for (const gpu of after.gpus) {
    const owners = new Set(
      active.filter((lease) => lease.gpuIds.includes(gpu.uuid)).map((lease) => lease.runId),
    );
    const own = gpu.processes.filter((process) => process.runId && owners.has(process.runId));
    const observed = Math.max(
      gpu.memUsedMiB,
      gpu.externalMemMiB,
      gpu.processes.reduce((sum, process) => sum + Math.max(0, process.memMiB), 0),
    );
    const remaining = Math.max(
      0,
      observed - own.reduce((sum, process) => sum + Math.max(0, process.memMiB), 0),
    );
    gpu.processes = gpu.processes.filter((process) => !process.runId || !owners.has(process.runId));
    gpu.memUsedMiB = remaining;
    gpu.externalMemMiB = remaining;
    gpu.available = gpu.memoryReliable !== false && remaining < EXTERNAL_BUSY_MIB;
  }
  const allocation = allocateRoles(roles, after, []);
  if (!allocation.ok) return null;
  return {
    id: `queue-${runId}`,
    runId,
    node: resources.node,
    gpuIds: allocation.gpuIds,
    roles: allocation.roles,
    cpus: roles.reduce((sum, role) => sum + role.cpus, 0),
    memGB: roles.reduce((sum, role) => sum + role.memGB, 0),
    state: "active",
    createdAt: resources.probedAt,
    releasedAt: null,
  };
}
