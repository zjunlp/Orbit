import type {
  DeviceAllocation,
  DeviceRequest,
  Lease,
  NodeResources,
  ResourceRequest,
  RoleAllocation,
} from "../contracts/index.ts";
import type { RoleRequest } from "../contracts/runs.ts";
import { gpuCapacity, gpuHeadroomMiB } from "./gpu-capacity.ts";

/** Keep this fraction of host memory out of leases for the OS and the daemon. */
export const MEM_LEASABLE_FRACTION = 0.9;

/** Attribute host CPU use only to recent measurements, never to a lease's age or budget. */
export function cpuCapacity(
  cpu: NodeResources["cpu"],
  leases: Lease[],
): NonNullable<NodeResources["cpu"]["scheduling"]> {
  const active = leases.filter((lease) => lease.state === "active");
  const credited = new Set<string>();
  let reservedCpus = 0;
  let creditedCpus = 0;
  for (const lease of active) {
    reservedCpus += lease.cpus;
    const observed = cpu.usedByRunCpus?.[lease.runId];
    if (
      observed === undefined ||
      !Number.isFinite(observed) ||
      observed < 0 ||
      credited.has(lease.runId)
    )
      continue;
    credited.add(lease.runId);
    creditedCpus += Math.min(lease.cpus, observed);
  }
  const noise = Math.max(1, cpu.count * 0.05);
  const outsideCpus = Math.max(0, cpu.busy - noise - creditedCpus);
  return {
    freeCpus: Math.max(0, cpu.count - reservedCpus - outsideCpus),
    reservedCpus,
    creditedCpus,
    outsideCpus,
    measuredRuns: credited.size,
    totalRuns: active.length,
  };
}

export function cpuOutside(r: NodeResources, leases: Lease[]): number {
  return cpuCapacity(r.cpu, leases).outsideCpus;
}

/** Reserve the part of each active RAM budget that is not already in measured host use. */
export function memoryCapacity(
  memory: NodeResources["memory"],
  leases: Lease[],
): NonNullable<NodeResources["memory"]["scheduling"]> {
  const active = leases.filter((lease) => lease.state === "active");
  let reservedGB = 0;
  let pendingGB = 0;
  let measuredRuns = 0;
  const credited = new Set<string>();
  for (const lease of active) {
    const observed = memory.usedByRunGB?.[lease.runId];
    const measured =
      observed !== undefined &&
      Number.isFinite(observed) &&
      observed >= 0 &&
      !credited.has(lease.runId);
    reservedGB += lease.memGB;
    pendingGB += Math.max(0, lease.memGB - (measured ? observed : 0));
    if (measured) {
      measuredRuns++;
      credited.add(lease.runId);
    }
  }
  return {
    freeGB: Math.max(
      0,
      Math.min(memory.totalGB * MEM_LEASABLE_FRACTION - reservedGB, memory.availableGB - pendingGB),
    ),
    reservedGB,
    pendingGB,
    measuredRuns,
    totalRuns: active.length,
  };
}

export type Allocation = { ok: true; gpuIds: string[] } | { ok: false; reason: string };

/** Reject requests this node can never satisfy (instead of queueing forever). */
export function infeasible(
  req: ResourceRequest,
  r: NodeResources,
  roles: RoleRequest[] = [],
): string | null {
  if (req.gpus > 0 && r.gpuError) return `GPUs requested but unavailable: ${r.gpuError}`;
  const candidates = gpuCandidates(roles, r.gpus);
  for (const [i, role] of roles.entries()) {
    if (role.gpus === 0) continue;
    const have = candidates[i]?.length ?? 0;
    if (have < role.gpus) {
      const { models } = gpuFeatures(role);
      const constraints = [
        role.gpuModels?.length ? `of ${role.gpuModels.join(" / ")}` : "",
        models.length ? `matching ${models.join(" / ")}` : "",
        role.gpuMemGB ? `with at least ${role.gpuMemGB} GB` : "",
        role.gpuReservationGB
          ? `with capacity for a ${role.gpuReservationGB} GiB shared reservation plus headroom`
          : "",
        role.gpuIds?.length ? `matching ${role.gpuIds.join(" / ")}` : "",
      ]
        .filter(Boolean)
        .join(" ");
      return `role ${role.role} needs ${role.gpus} GPU(s)${constraints ? ` ${constraints}` : ""}, but this node has ${have}`;
    }
  }
  const fitting = roles.length
    ? r.gpus
    : r.gpus.filter((g) => gpuMemFits(g, req) && (!req.gpuIds?.length || matchesId(g, req.gpuIds)));
  if (req.gpus > fitting.length) {
    return `needs ${req.gpus} GPU(s) but this node has ${fitting.length} matching`;
  }
  const match = matchGpuRoles(roles, candidates);
  if (!match.ok)
    return `roles cannot be assigned distinct GPUs (blocked at role ${roles[match.role]?.role})`;
  if (req.cpus > r.cpu.count) return `needs ${req.cpus} CPUs but this node has ${r.cpu.count}`;
  const maxMem = r.memory.totalGB * MEM_LEASABLE_FRACTION;
  if (req.memGB > maxMem)
    return `needs ${req.memGB} GB memory but at most ${Math.floor(maxMem)} GB is leasable`;
  for (const d of deviceTotals(req.devices ?? [])) {
    const have = (r.devices ?? []).find((x) => x.class === d.class);
    // A shared class (kvm, dri, tun) is present or not; any number of runs and roles use it.
    if (!have || have.count < (have.shared ? 1 : d.count))
      return `needs ${d.count} ${d.class} device(s), but this node has ${have?.count ?? 0}${have?.detail ? ` (${have.detail})` : ""}`;
  }
  return null;
}

/**
 * Cards report a little less than their nominal size (an 80 GB H100 shows 81559 MiB), so a request
 * in nominal GB matches within 3%.
 */
function gpuMemFits(
  g: { memTotalMiB: number },
  req: Pick<ResourceRequest, "gpuMemGB" | "gpuReservationGB">,
): boolean {
  return (
    (!req.gpuMemGB || g.memTotalMiB >= req.gpuMemGB * 1024 * 0.97) &&
    (!req.gpuReservationGB ||
      Math.ceil(req.gpuReservationGB * 1024) <= g.memTotalMiB - gpuHeadroomMiB(g.memTotalMiB))
  );
}

function matchesId(g: { uuid: string; index: number }, ids: string[]): boolean {
  return ids.some((id) => id === g.uuid || id === String(g.index));
}

/**
 * Decide whether `req` fits now.
 * available = probed hardware − active Orbit leases − external use (busy GPUs, CPU use outside
 * leases, memory not available).
 */
export function allocate(req: ResourceRequest, r: NodeResources, leases: Lease[]): Allocation {
  const { freeCpus, outsideCpus: outside } = cpuCapacity(r.cpu, leases);
  if (req.cpus > freeCpus) {
    const free = Math.max(0, Math.floor(freeCpus));
    const why = outside >= 1 ? `, ~${Math.round(outside)} busy outside Orbit or unattributed` : "";
    return { ok: false, reason: `waiting for CPUs (${free}/${req.cpus} free${why})` };
  }
  const memory = memoryCapacity(r.memory, leases);
  if (req.memGB > memory.freeGB) {
    const free = Math.floor(memory.freeGB * 10) / 10;
    const pending = Math.ceil(memory.pendingGB * 10) / 10;
    return {
      ok: false,
      reason: `waiting for memory (${free}/${req.memGB} GB free${pending ? `; ${pending} GB reserved but not yet observed` : ""})`,
    };
  }
  const devices = allocateDevices(req.devices ?? [], r, leases);
  if (!devices.ok) return devices;
  if (req.gpus === 0) return { ok: true, gpuIds: [] };

  const leased = new Set(leases.flatMap((l) => l.gpuIds));
  const free = r.gpus
    .filter((g) =>
      req.gpuReservationGB
        ? gpuCapacity(g, leases).freeMiB >= Math.ceil(req.gpuReservationGB * 1024)
        : !leased.has(g.uuid) && g.available && g.memoryReliable !== false,
    )
    .filter((g) => gpuMemFits(g, req))
    .filter((g) => !req.gpuIds?.length || matchesId(g, req.gpuIds))
    .sort((a, b) =>
      req.gpuReservationGB
        ? gpuCapacity(a, leases).freeMiB - gpuCapacity(b, leases).freeMiB || a.index - b.index
        : a.memUsedMiB - b.memUsedMiB || a.index - b.index,
    );
  if (free.length < req.gpus) {
    if (req.gpuReservationGB)
      return {
        ok: false,
        reason: sharedGpuReason(
          "main",
          req.gpus,
          req.gpuReservationGB,
          r.gpus.filter(
            (g) => gpuMemFits(g, req) && (!req.gpuIds?.length || matchesId(g, req.gpuIds)),
          ),
          leases,
        ),
      };
    const external = r.gpus.filter(
      (g) => !leased.has(g.uuid) && !g.available && g.memoryReliable !== false,
    ).length;
    const unknown = r.gpus.filter((g) => g.memoryReliable === false).length;
    const why = `${external > 0 ? `, ${external} busy outside Orbit` : ""}${unknown > 0 ? `, ${unknown} memory measurement unavailable` : ""}`;
    return { ok: false, reason: `waiting for GPUs (${free.length}/${req.gpus} free${why})` };
  }
  return { ok: true, gpuIds: free.slice(0, req.gpus).map((g) => g.uuid) };
}

function deviceTotals(requests: DeviceRequest[]): DeviceRequest[] {
  const totals = new Map<string, number>();
  for (const d of requests) totals.set(d.class, (totals.get(d.class) ?? 0) + d.count);
  return [...totals].map(([cls, count]) => ({ class: cls, count }));
}

/** Device paths are assigned once, then carried by the lease to the container. */
function allocateDevices(
  requests: DeviceRequest[],
  r: NodeResources,
  leases: Lease[],
  reserved: DeviceAllocation[] = [],
): { ok: true; devices: DeviceAllocation[] } | { ok: false; reason: string } {
  const active = leases.filter((l) => l.state === "active");
  const held = active.flatMap((l) => l.roles.flatMap((role) => role.devices ?? []));
  const out: DeviceAllocation[] = [];
  for (const req of deviceTotals(requests)) {
    const node = (r.devices ?? []).find((d) => d.class === req.class);
    if (node?.shared) {
      // Shared device nodes are not consumed: present is enough, every run gets the same nodes.
      if (node.count < 1)
        return { ok: false, reason: `waiting for devices (${req.class}: none present)` };
      out.push({ ...req, paths: node.paths.slice(0, req.count) });
      continue;
    }
    const others = held.filter((d) => d.class === req.class);
    const sameRun = reserved.filter((d) => d.class === req.class);
    const used = [...others, ...sameRun];
    // Queue protection can name a physical device that an active lease already holds.
    const known = new Set(used.flatMap((d) => d.paths));
    const unknown = used.reduce((n, d) => n + Math.max(0, d.count - new Set(d.paths).size), 0);
    const free =
      node?.exclusive && others.length ? 0 : Math.max(0, (node?.count ?? 0) - known.size - unknown);
    const owners = active
      .filter((l) => l.roles.some((role) => role.devices?.some((d) => d.class === req.class)))
      .map((l) => l.runId);
    if (free < req.count)
      return {
        ok: false,
        reason: `waiting for devices (${req.class}: ${free}/${req.count} free${owners.length ? `; held by ${owners.join(", ")}` : ""}${node?.exclusive ? "; exclusive" : ""})`,
      };
    const taken = new Set([...held, ...reserved, ...out].flatMap((d) => d.paths));
    const paths = (node?.paths ?? []).filter((p) => !taken.has(p));
    // Older count-only leases cannot safely identify a free physical device.
    const candidates = unknown ? [] : [...new Set(paths)];
    if (node?.paths.length && candidates.length < req.count)
      return {
        ok: false,
        reason: `waiting for devices (${req.class}: ${candidates.length}/${req.count} device paths free)`,
      };
    out.push({ ...req, paths: candidates.slice(0, req.count) });
  }
  return { ok: true, devices: out };
}

const tokens = (name: string) =>
  name
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);

/**
 * Whether a card is one of the acceptable models (none listed: any card). A model matches whole
 * words of the card name in order, allowing form-factor words between them: `A100-80GB`
 * matches "NVIDIA A100-SXM4-80GB". `L4` is not "NVIDIA L40S"; `A10` is not "A100".
 */
export function modelMatches(name: string, models: string[] | undefined): boolean {
  if (!models?.length) return true;
  const card = tokens(name);
  return models.some((m) => {
    const want = tokens(m);
    const names = card.filter((word) => !/^(sxm\d*|pcie)$/.test(word) || want.includes(word));
    return want.length > 0 && names.some((_, i) => want.every((word, j) => names[i + j] === word));
  });
}

const DECLARED_GPU_CAPABILITIES = new Set(["egl", "vulkan", "cuda"]);

function gpuFeatures(role: RoleRequest): { models: string[]; declared: string[] } {
  const features = [...new Set((role.gpuFeatures ?? []).map((x) => x.trim().toLowerCase()))];
  return {
    models: features.filter((x) => x && !DECLARED_GPU_CAPABILITIES.has(x)),
    declared: features.filter((x) => DECLARED_GPU_CAPABILITIES.has(x)),
  };
}

/** These declarations are retained, but a GPU name cannot verify graphics or CUDA support. */
export function gpuCapabilityWarnings(roles: RoleRequest[]): string[] {
  return roles.flatMap((role) => {
    const { declared } = gpuFeatures(role);
    return role.gpus > 0 && declared.length
      ? [`role ${role.role}: ${declared.join(", ")} capabilities declared, not verified`]
      : [];
  });
}

function sharedGpuReason(
  role: string,
  needed: number,
  reservation: number,
  cards: NodeResources["gpus"],
  leases: Lease[],
): string {
  const details = cards.map((g) => {
    const capacity = gpuCapacity(g, leases);
    return `gpu${g.index}: ${!g.memoryReliable ? "memory measurement unavailable" : capacity.exclusive.length ? "exclusive lease" : `${(capacity.freeMiB / 1024).toFixed(1)} GiB schedulable`}`;
  });
  return `waiting for GPU memory (role ${role}: ${needed} card(s) × ${reservation} GiB reserved${details.length ? `; ${details.join("; ")}` : "; no matching cards"})`;
}

function gpuCandidates(
  roles: RoleRequest[],
  cards: NodeResources["gpus"],
  leases?: Lease[],
): string[][] {
  return roles.map((role) => {
    const { models } = gpuFeatures(role);
    const held = new Set(
      (leases ?? []).filter((lease) => lease.state === "active").flatMap((lease) => lease.gpuIds),
    );
    return cards
      .filter(
        (g) =>
          !leases ||
          (role.gpuReservationGB
            ? gpuCapacity(g, leases).freeMiB >= Math.ceil(role.gpuReservationGB * 1024)
            : !held.has(g.uuid) && g.available && g.memoryReliable !== false),
      )
      .filter((g) => gpuMemFits(g, role))
      .filter((g) => !role.gpuIds?.length || matchesId(g, role.gpuIds))
      .filter((g) => models.every((name) => g.name.toLowerCase().includes(name)))
      .filter((g) => modelMatches(g.name, role.gpuModels))
      .sort((a, b) =>
        role.gpuReservationGB && leases
          ? gpuCapacity(a, leases).freeMiB - gpuCapacity(b, leases).freeMiB || a.index - b.index
          : a.memUsedMiB - b.memUsedMiB || a.index - b.index,
      )
      .map((g) => g.uuid);
  });
}

/** Both admission and allocation use this matching; the caller selects all or only free cards. */
function matchGpuRoles(
  roles: RoleRequest[],
  candidates: string[][],
): { ok: true; gpuIds: string[][] } | { ok: false; role: number; free: number } {
  const slots = roles.flatMap((role, i) => Array.from({ length: role.gpus }, () => i));
  const owner = new Map<string, number>();
  const assign = (slot: number, seen: Set<string>): boolean => {
    const available = candidates[slots[slot] as number] ?? [];
    // Try unused cards first, preserving the previous least-used-card preference.
    for (const card of available) {
      if (!seen.has(card) && !owner.has(card)) {
        owner.set(card, slot);
        return true;
      }
    }
    for (const card of available) {
      if (seen.has(card)) continue;
      seen.add(card);
      const previous = owner.get(card);
      if (previous !== undefined && assign(previous, seen)) {
        owner.set(card, slot);
        return true;
      }
    }
    return false;
  };
  for (const [slot, role] of slots.entries())
    if (!assign(slot, new Set())) {
      const free = (candidates[role] ?? []).filter((card) => !owner.has(card)).length;
      return { ok: false, role, free };
    }
  return {
    ok: true,
    gpuIds: roles.map((_, i) =>
      (candidates[i] ?? []).filter((card) => {
        const slot = owner.get(card);
        return slot !== undefined && slots[slot] === i;
      }),
    ),
  };
}

export type RoleAllocationResult =
  | { ok: true; gpuIds: string[]; roles: RoleAllocation[] }
  | { ok: false; reason: string };

/**
 * Allocate all roles together on distinct cards within this run. Matching may move an earlier unrestricted
 * role to another card so it cannot strand a later role requiring a specific model or GPU ID.
 */
export function allocateRoles(
  roles: RoleRequest[],
  r: NodeResources,
  leases: Lease[],
): RoleAllocationResult {
  const total = roles.reduce((n, x) => n + x.gpus, 0);
  const shared = roles.some((role) => role.gpuReservationGB);
  const warnings = gpuCapabilityWarnings(roles);
  const waiting = (reason: string): RoleAllocationResult => ({
    ok: false,
    reason: `${reason}${warnings.length ? `; ${warnings.join("; ")}` : ""}`,
  });
  const whole = allocate(
    {
      gpus: shared ? 0 : total,
      cpus: roles.reduce((n, x) => n + x.cpus, 0),
      memGB: roles.reduce((n, x) => n + x.memGB, 0),
      devices: roles.flatMap((x) => x.devices ?? []),
    } as ResourceRequest,
    r,
    leases,
  );
  if (
    !whole.ok &&
    (!whole.reason.startsWith("waiting for GPUs") ||
      !roles.some((role) => gpuFeatures(role).models.length || role.gpuModels?.length))
  )
    return waiting(whole.reason);

  const candidates = gpuCandidates(roles, r.gpus, leases);
  const shortage = (i: number, free: number) => {
    const role = roles[i] as RoleRequest;
    const { models } = gpuFeatures(role);
    if (role.gpuReservationGB)
      return waiting(
        sharedGpuReason(
          role.role,
          role.gpus,
          role.gpuReservationGB,
          r.gpus.filter(
            (g) =>
              gpuMemFits(g, role) &&
              (!role.gpuIds?.length || matchesId(g, role.gpuIds)) &&
              models.every((name) => g.name.toLowerCase().includes(name)) &&
              modelMatches(g.name, role.gpuModels),
          ),
          leases,
        ),
      );
    const matching = new Set(gpuCandidates([role], r.gpus)[0]);
    const unknown = r.gpus.filter((g) => matching.has(g.uuid) && g.memoryReliable === false).length;
    return waiting(
      `waiting for GPUs (role ${role.role}: ${models.length ? `needs ${models.join(", ")}, ` : ""}${role.gpuModels?.length ? `one of ${role.gpuModels.join(" / ")}, ` : ""}${free}/${role.gpus} matching cards free${unknown ? `; ${unknown} memory measurement unavailable` : ""})`,
    );
  };
  for (const [i, role] of roles.entries())
    if ((candidates[i]?.length ?? 0) < role.gpus) return shortage(i, candidates[i]?.length ?? 0);
  if (!whole.ok) return waiting(whole.reason);

  const match = matchGpuRoles(roles, candidates);
  if (!match.ok) return shortage(match.role, match.free);
  const out: RoleAllocation[] = [];
  for (const [i, role] of roles.entries()) {
    const devices = allocateDevices(
      role.devices ?? [],
      r,
      leases,
      out.flatMap((x) => x.devices),
    );
    if (!devices.ok) return waiting(`role ${role.role}: ${devices.reason}`);
    out.push({
      role: role.role,
      devices: devices.devices,
      gpuIds: match.gpuIds[i] ?? [],
      ...(role.gpuReservationGB ? { gpuReservationGB: role.gpuReservationGB } : {}),
      cpus: role.cpus,
      memGB: role.memGB,
    });
  }
  return { ok: true, gpuIds: out.flatMap((x) => x.gpuIds), roles: out };
}

/** Below this much free space on the data disk no new run starts here (outputs, images, checkpoints). */
export const MIN_FREE_DISK_GB = 5;

/**
 * Host protection before any lease (design §9.6, point 3): a nearly full data disk, or too many runs
 * starting at once (image pulls, builds, VM unpacking), make new local runs wait.
 */
export function hostProtection(
  r: NodeResources,
  starting = r.admission?.starting ?? 0,
  maxStarting = r.admission?.maxStarting ?? Number.POSITIVE_INFINITY,
): string | null {
  if (r.disk.totalGB > 0 && r.disk.freeGB < MIN_FREE_DISK_GB)
    return `host protection: the data disk has ${r.disk.freeGB} GB free (under ${MIN_FREE_DISK_GB} GB)`;
  if (starting >= maxStarting)
    return `waiting for ${starting} starting run(s) (at most ${maxStarting} start at once; ORBIT_MAX_STARTING)`;
  return null;
}
