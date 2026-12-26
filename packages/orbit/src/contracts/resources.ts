import { z } from "zod";

/** A process holding GPU memory; null fields could not be read (shown as unknown). */
export const GpuProcess = z.object({
  pid: z.number().int(),
  memMiB: z.number(),
  user: z.string().nullable(),
  /** Process name and its script or module, without arguments (they may hold secrets). */
  command: z.string().nullable(),
  startedAt: z.string().nullable(),
  /** Docker container name when the process runs in one. */
  container: z.string().nullable(),
  /** The Orbit run of that container. */
  runId: z.string().nullable(),
});
export type GpuProcess = z.infer<typeof GpuProcess>;

export const GpuMemoryCapacity = z.object({
  headroomMiB: z.number(),
  observedMiB: z.number(),
  externalMiB: z.number(),
  reservedMiB: z.number(),
  freeMiB: z.number(),
  exclusive: z.array(z.string()),
  shared: z.array(
    z.object({ runId: z.string(), role: z.string(), reservedMiB: z.number(), usedMiB: z.number() }),
  ),
});
export type GpuMemoryCapacity = z.infer<typeof GpuMemoryCapacity>;

export const Gpu = z.object({
  index: z.number().int(),
  uuid: z.string(),
  name: z.string(),
  memTotalMiB: z.number(),
  memUsedMiB: z.number(),
  /** False when the driver could not report a usable memory measurement. */
  memoryReliable: z.boolean().optional(),
  utilPct: z.number().nullable(),
  /** Whole-card or process-reported occupancy, including unattributed use; leases are accounted separately. */
  externalMemMiB: z.number(),
  available: z.boolean(),
  /** Compute processes on this GPU, largest first (empty when the driver does not list them). */
  processes: z.array(GpuProcess).default([]),
  /** Read-only projection of current leases and this measurement. */
  scheduling: GpuMemoryCapacity.optional(),
});
export type Gpu = z.infer<typeof Gpu>;

export const DeviceClass = z.string().regex(/^[a-z][a-z0-9:._-]{0,79}$/);
export type DeviceClass = z.infer<typeof DeviceClass>;

export const DeviceRequest = z.object({
  class: DeviceClass,
  count: z.number().int().positive(),
});
export type DeviceRequest = z.infer<typeof DeviceRequest>;

const DevicePath = z.string().refine(
  (p) =>
    p.startsWith("/dev/") &&
    !/[\s:]/.test(p) &&
    p
      .split("/")
      .slice(2)
      .every((part) => part && part !== "." && part !== ".."),
  "device paths must be literal paths under /dev without traversal",
);

export const NodeDevice = z.object({
  class: DeviceClass,
  count: z.number().int().min(0),
  /** When true, the class can be leased to only one run at a time. */
  exclusive: z.boolean().default(false),
  /**
   * When true, many runs may use the same device node at once (KVM, TUN, DRI render nodes are
   * multiplexed by the kernel); leasing then only checks presence and records the holders.
   */
  shared: z.boolean().default(false),
  detail: z.string().optional(),
  /** Concrete device nodes; capability-only classes (e.g. adb) have no paths. */
  paths: z.array(DevicePath).default([]),
});
export type NodeDevice = z.infer<typeof NodeDevice>;

export const DeviceAllocation = DeviceRequest.extend({
  paths: z.array(DevicePath).default([]),
});
export type DeviceAllocation = z.infer<typeof DeviceAllocation>;

const InferenceLimit = z.object({
  limit: z.int().positive(),
  ceiling: z.int().positive(),
  initial: z.int().positive(),
  probeFrom: z.int().positive().optional(),
  cooldown: z.int().nonnegative().optional(),
});

const InferenceWindow = z.object({
  queueScope: z.enum(["none", "unknown", "local", "external", "mixed"]).optional(),
  queueState: z.enum(["stale", "clear", "peak", "waiting", "sustained"]).optional(),
  from: z.int().positive(),
  to: z.int().positive(),
  reason: z.string().min(1),
  active: z.int().nonnegative(),
  completedRuns: z.int().nonnegative(),
  blockedMs: z.number().nonnegative(),
  drainingMs: z.number().nonnegative(),
  probeFrom: z.int().positive().optional(),
  probeUsedMs: z.number().nonnegative().optional(),
  cooldown: z.int().nonnegative().optional(),
  pressure: z.array(z.string()).optional(),
});

export const AdaptiveWindow = z.object({
  inference: InferenceWindow.optional(),
  jointBlockedMs: z.number().nonnegative().optional(),
  jointProbe: z.boolean().optional(),
  ioState: z.enum(["clear", "elevated", "isolated", "sustained", "critical", "missing"]).optional(),
  ioAvg60Pct: z.number().min(0).max(100).optional(),
  ioFullPct: z.number().min(0).max(100).optional(),
  at: z.string(),
  elapsedMs: z.number().positive(),
  from: z.int().positive(),
  to: z.int().positive(),
  reason: z.string().min(1),
  backlogged: z.boolean(),
  activeDockerRuns: z.int().nonnegative(),
  validTrials: z.int().nonnegative(),
  invalidTrials: z.int().nonnegative(),
  completedRuns: z.int().nonnegative(),
  ooms: z.int().nonnegative(),
  cpuPct: z.number().nonnegative(),
  memoryAvailablePct: z.number().nonnegative(),
  ioPct: z.number().nonnegative().optional(),
  startupMs: z.number().nonnegative().optional(),
  waiting: z.int().nonnegative().optional(),
  latencyMs: z.number().positive().optional(),
  stale: z.boolean().optional(),
  latencyStale: z.boolean().optional(),
  latencyAtMs: z.number().nonnegative().optional(),
  latencySamples: z.int().nonnegative().optional(),
  latencyGroup: z.string().max(64).optional(),
  windowMs: z.int().positive().optional(),
  queueAtMs: z.number().nonnegative().optional(),
  queueAgeMs: z.number().nonnegative().optional(),
  queueCoverageMs: z.int().nonnegative().optional(),
  queuePeak: z.int().nonnegative().optional(),
  localWaiting: z.int().nonnegative().optional(),
  queuedMs: z.int().nonnegative().optional(),
  localQueuedMs: z.int().nonnegative().optional(),
  localRequests: z.int().nonnegative().optional(),
  floorProbe: z.boolean().optional(),
  floorWindows: z.int().nonnegative().optional(),
  requests: z.int().nonnegative().optional(),
  activeVerify: z.int().nonnegative().optional(),
  blockedMs: z.number().nonnegative().optional(),
  drainingMs: z.number().nonnegative().optional(),
  probeFrom: z.int().positive().optional(),
  probeStartedAt: z.string().optional(),
  probeUsedMs: z.number().nonnegative().optional(),
  cooldown: z.int().nonnegative().optional(),
  pressure: z.array(z.string()).optional(),
  evidence: z.enum(["valid", "recent-valid", "run", "requests", "point", "none"]).optional(),
  metric: z.enum(["trials", "runs"]),
  ratePerMinute: z.number().nonnegative(),
});
export type AdaptiveWindow = z.infer<typeof AdaptiveWindow>;

export const AdaptiveConcurrency = z.object({
  version: z.literal([2, 3, 4, 5]).optional(),
  attributeQueue: z.boolean().optional(),
  recoverFloor: z.boolean().optional(),
  inference: InferenceLimit.optional(),
  filterIo: z.boolean().optional(),
  probeFrom: z.int().positive().optional(),
  cooldown: z.int().nonnegative().optional(),
  limit: z.int().positive(),
  ceiling: z.int().positive(),
  initial: z.int().positive(),
  step: z.int().positive(),
  windowSec: z.int().positive(),
  last: AdaptiveWindow.optional(),
});
export type AdaptiveConcurrency = z.infer<typeof AdaptiveConcurrency>;

export const NodeResources = z.object({
  node: z.string(),
  probedAt: z.string(),
  /** Node understands per-card memory reservations; absent on older workers. */
  gpuSharingVersion: z.literal(1).optional(),
  /** Current local startup protection; absent in older worker reports. */
  admission: z
    .object({
      starting: z.number().int().nonnegative(),
      maxStarting: z.number().int().positive(),
      activeDockerRuns: z.number().int().nonnegative().optional(),
      activeInferenceRuns: z.int().nonnegative().optional(),
      maxConcurrentDockerRuns: z.number().int().positive().optional(),
      adaptive: AdaptiveConcurrency.optional(),
      staticSplit: z
        .object({
          dockerPerChain: z.int().nonnegative().nullable(),
          cpusPerChain: z.number().nonnegative(),
          memGBPerChain: z.number().nonnegative(),
          chains: z
            .array(
              z.object({
                chain: z.string().min(1),
                docker: z.int().nonnegative(),
                cpus: z.number().nonnegative(),
                memGB: z.number().nonnegative(),
              }),
            )
            .min(1),
        })
        .optional(),
      reason: z.string().nullable(),
    })
    .optional(),
  gpus: z.array(Gpu),
  gpuError: z.string().nullable(),
  devices: z.array(NodeDevice).default([]),
  cpu: z.object({
    count: z.number().int(),
    load1: z.number(),
    /** Linux aggregate /proc/stat counters for interval deltas. */
    ticks: z
      .object({ busy: z.number(), total: z.number(), iowait: z.number() })
      .nullable()
      .optional(),
    /** CPUs in use by all processes (Orbit's and others'), measured from /proc/stat and smoothed. */
    busy: z.number(),
    /** Recent CPU rates from known Run cgroups/processes; missing readings remain unknown. */
    usedByRunCpus: z.record(z.string(), z.number().nonnegative()).optional(),
    /** Current lease budgets and measured attribution; absent in old worker reports. */
    scheduling: z
      .object({
        freeCpus: z.number().nonnegative(),
        reservedCpus: z.number().nonnegative(),
        creditedCpus: z.number().nonnegative(),
        outsideCpus: z.number().nonnegative(),
        measuredRuns: z.number().int().nonnegative(),
        totalRuns: z.number().int().nonnegative(),
      })
      .optional(),
  }),
  memory: z.object({
    totalGB: z.number(),
    availableGB: z.number(),
    /** Lower-bound resident anonymous memory from known Run container cgroups, never usage peaks. */
    usedByRunGB: z.record(z.string(), z.number().nonnegative()).optional(),
    /** Current leases applied to the observed host memory; absent in old worker reports. */
    scheduling: z
      .object({
        freeGB: z.number().nonnegative(),
        reservedGB: z.number().nonnegative(),
        pendingGB: z.number().nonnegative(),
        measuredRuns: z.number().int().nonnegative(),
        totalRuns: z.number().int().nonnegative(),
      })
      .optional(),
  }),
  disk: z.object({
    path: z.string(),
    totalGB: z.number(),
    freeGB: z.number(),
    /** Absent if this filesystem does not report an inode limit. */
    freeInodes: z.int().nonnegative().optional(),
  }),
});
export type NodeResources = z.infer<typeof NodeResources>;

export const DoctorCheck = z.object({
  name: z.string(),
  ok: z.boolean(),
  detail: z.string(),
  /** Works, but worth changing (e.g. data on the system disk). */
  warn: z.boolean().default(false),
});
export type DoctorCheck = z.infer<typeof DoctorCheck>;

/** The active daemon's paths. A retained history pins the physical data root across restarts. */
export const StorageStatus = z.object({
  home: z.string(),
  data: z.string(),
  dataSource: z.enum(["env", "config", "default", "legacy"]),
  boundData: z.string().nullable(),
  disk: NodeResources.shape.disk.nullable(),
  stateCheck: DoctorCheck,
  dataCheck: DoctorCheck,
});
export type StorageStatus = z.infer<typeof StorageStatus>;

/** One reconciliation round (`orbit reconcile`): leftovers of finished runs removed, leaks released. */
export const ReconcileReport = z.object({
  removed: z.array(z.string()),
  failed: z.array(z.string()),
  released: z.array(z.string()),
  skipped: z.boolean(),
});
export type ReconcileReport = z.infer<typeof ReconcileReport>;

export const DoctorReport = z.object({
  ok: z.boolean(),
  checks: z.array(DoctorCheck),
});
export type DoctorReport = z.infer<typeof DoctorReport>;

export const ResourceRequest = z.object({
  gpus: z.number().int().min(0).default(0),
  /** Minimum total memory per GPU. */
  gpuMemGB: z.number().positive().optional(),
  /** Per-card peak reservation for shared scheduling; not a driver-enforced memory cap. */
  gpuReservationGB: z.number().positive().optional(),
  /** Pin specific GPUs by UUID or index. */
  gpuIds: z.array(z.string()).optional(),
  /** Acceptable GPU models, any of them (case-insensitive part of the card name, e.g. `L40S`). */
  gpuModels: z.array(z.string().trim().min(1).max(40)).max(16).optional(),
  cpus: z.number().positive().default(4),
  memGB: z.number().positive().default(16),
  devices: z.array(DeviceRequest).default([]),
  /** Pin the run to this node; default: any node that can run it. */
  node: z.string().optional(),
});
export type ResourceRequest = z.infer<typeof ResourceRequest>;

/**
 * Which part of a run holds a resource: the run's own container, or one of its services (`sim`,
 * `policy`, …). Absent on leases recorded before allocations were per role.
 */
export const LeaseRole = z
  .string()
  .regex(/^[a-z0-9_-]{1,41}$/, "a role is a service name or `main`");
export type LeaseRole = z.infer<typeof LeaseRole>;

/** GPUs assigned to one role. A run without roles keeps a single `main` assignment. */
export const RoleAllocation = z.object({
  role: LeaseRole,
  devices: z.array(DeviceAllocation).default([]),
  gpuIds: z.array(z.string()),
  /** Absent means exclusive. Retained until the owning lease is released. */
  gpuReservationGB: z.number().positive().optional(),
  cpus: z.number(),
  memGB: z.number(),
});
export type RoleAllocation = z.infer<typeof RoleAllocation>;

export const Lease = z.object({
  id: z.string(),
  runId: z.string(),
  node: z.string(),
  gpuIds: z.array(z.string()),
  /** Per role; the union of `gpuIds` equals `roles[].gpuIds` on new leases. */
  roles: z.array(RoleAllocation).default([]),
  cpus: z.number(),
  memGB: z.number(),
  state: z.enum(["active", "released"]),
  createdAt: z.string(),
  releasedAt: z.string().nullable(),
});
export type Lease = z.infer<typeof Lease>;
