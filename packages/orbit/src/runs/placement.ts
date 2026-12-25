// Placement across nodes. The run service owns the decision; the cluster module implements
// `RemotePlacement` (heartbeats, code transfer, mirroring) and is injected at startup, so `runs`
// does not depend on `cluster`.
import {
  type Lease,
  leaseRequest,
  type NodeProfile,
  type NodeResources,
  type RoleRequest,
  type Run,
  type RunPlacement,
  type RunSpec,
  roleRequests,
} from "../contracts/index.ts";
import {
  allocateRoles,
  hostProtection,
  infeasible,
  MEM_LEASABLE_FRACTION,
} from "../resources/allocate.ts";
import { holdsDocker, reservation } from "./reservation.ts";

/** A worker node as last reported by its heartbeat. */
export interface RemoteNode {
  name: string;
  online: boolean;
  /** Null until the first successful heartbeat. */
  resources: NodeResources | null;
  /** Active leases on that node, as it reports them. */
  leases: Lease[];
  datasets: string[];
  profiles: NodeProfile[];
}

export type DispatchResult =
  | { ok: true; removed?: boolean }
  /**
   * `rejected`: the node refused the run (do not retry there); `unreachable`: nothing was sent;
   * `unknown`: the submission may or may not have arrived (the mirror sync resolves it).
   */
  | { ok: false; kind: "rejected" | "unreachable" | "unknown"; message: string };

export interface RemotePlacement {
  nodes(): RemoteNode[];
  /** Send a placed run (state `starting`, `remote`, `node` set) to its node. */
  dispatch(run: Run): Promise<DispatchResult>;
  /** Ask the node to cancel; failures are retried by the mirror sync. */
  cancel(run: Run): Promise<void>;
}

export const MANUAL_REASON = "waiting for manual placement";

/** Only the scheduler and outbound worker see this overlay. Keep the submitted spec intact. */
export function placementSpec({ spec, placement }: Run): RunSpec {
  if (placement?.mode !== "target" && !spec.manual) return spec;
  const { manual: _manual, ...effective } = spec;
  if (placement?.mode === "target") {
    effective.resources = {
      ...spec.resources,
      node: placement.node,
      ...(placement.gpuIds && { gpuIds: placement.gpuIds }),
    };
  }
  return effective;
}

export function placementBlocker(run: Run, before?: Run): string | null {
  if (run.state !== "queued" || run.remote || run.origin || run.lease || run.stopRequested)
    return "only an undispatched queued run can be placed";
  if (before && JSON.stringify(run.placement) !== JSON.stringify(before.placement))
    return "placement changed during validation, refresh and retry";
  return null;
}

export function targetBlocker(
  spec: RunSpec,
  target: Extract<RunPlacement, { mode: "target" }>,
  resources: NodeResources,
): string | null {
  const requested = spec.resources;
  if (requested.node && requested.node !== target.node) return `run is pinned to ${requested.node}`;
  if (!target.gpuIds) return null;
  if (target.gpuIds.length !== requested.gpus || new Set(target.gpuIds).size !== requested.gpus)
    return `select exactly ${requested.gpus} distinct GPU(s) for this run`;
  for (const id of target.gpuIds) {
    const gpu = resources.gpus.find((g) => g.uuid === id);
    if (!gpu) return `GPU UUID ${id} not found on ${target.node}`;
    const ids = requested.gpuIds;
    if (ids?.length && !ids.includes(gpu.uuid) && !ids.includes(String(gpu.index)))
      return `GPU ${id} is outside the requested GPU set`;
  }
  return null;
}

/** Check the same execution constraints before dispatch and when accepting a new worker Run. */
export function remoteExecutionBlocker(spec: RunSpec, staticSplit: boolean): string | null {
  if (staticSplit && spec.workload)
    return "static-split workers cannot accept remote runs with workload";
  if (spec.backend !== "docker") return "process runs stay on the submitting node";
  if (spec.checkpoint) return "checkpoint runs stay on the submitting node";
  if (spec.services.length) return "runs with services stay on the submitting node";
  if (spec.after?.copy.length) return "runs with after.copy host paths stay on the submitting node";
  return null;
}

/**
 * Why `spec` can never run on `node` as it is configured now, or null. Offline nodes are judged on
 * their last report; the scheduler additionally waits for them to be online.
 */
export function remoteBlocker(spec: RunSpec, node: RemoteNode): string | null {
  if (spec.resources.node && spec.resources.node !== node.name)
    return `pinned to ${spec.resources.node}`;
  if (!node.resources) return "not reachable yet";
  if (
    roleRequests(spec).some((role) => role.gpuReservationGB) &&
    node.resources.gpuSharingVersion !== 1
  )
    return "shared GPU reservations require an updated worker";
  const blocker = remoteExecutionBlocker(spec, Boolean(node.resources.admission?.staticSplit));
  if (blocker) return blocker;
  const host = spec.mounts.find((m) => m.source);
  if (host && !spec.solveInputs)
    return `host path mount ${host.source} stays on the submitting node`;
  if (spec.inputPins?.length && !spec.solveInputs)
    return "local input pins stay on the submitting node";
  if (spec.project && !spec.snapshot)
    return "a project without snapshot stays on the submitting node";
  const missing = spec.mounts
    .map((m) => m.dataset)
    .filter((d): d is string => Boolean(d) && !node.datasets.includes(d as string));
  if (missing.length) return `dataset ${missing.join(", ")} not registered there`;
  if (spec.auth) {
    const p = node.profiles.find((x) => x.name === spec.auth);
    if (!p) return `auth profile ${spec.auth} not configured there`;
    if (!p.cli) return `${p.harness} CLI not installed there`;
  }
  return infeasible(leaseRequest(spec), node.resources, roleRequests(spec));
}

export { holdsDocker } from "./reservation.ts";

// Only a local verifier certified at submission can release the inference requirement.
export const holdsInference = (run: Run): boolean =>
  holdsDocker(run.spec) &&
  !(run.inferenceFree === true && run.spec.backend === "docker" && !run.remote && !run.origin);

export function inferenceSlots(resources: NodeResources): number {
  const a = resources.admission;
  const limit = a?.adaptive?.inference?.limit;
  return limit === undefined
    ? Infinity
    : limit - (a?.activeInferenceRuns ?? a?.activeDockerRuns ?? limit);
}

function inferenceBlocker(resources: NodeResources, pending = 0): string | null {
  const q = resources.admission?.adaptive?.inference;
  const free = inferenceSlots(resources) - pending;
  if (!q || free > 0) return null;
  return `waiting for inference concurrency (${q.limit - free}/${q.limit} active; includes cleanup)`;
}

export function dockerSlots(resources: NodeResources): number {
  const a = resources.admission;
  return (a?.maxConcurrentDockerRuns ?? Infinity) - (a?.activeDockerRuns ?? 0);
}

function dockerBlocker(resources: NodeResources, pending = 0): string | null {
  const a = resources.admission;
  if (a?.maxConcurrentDockerRuns === undefined || dockerSlots(resources) > pending) return null;
  return `waiting for Docker concurrency (${(a.activeDockerRuns ?? 0) + pending}/${a.maxConcurrentDockerRuns} active; includes cleanup)`;
}

/** Reject impossible requests at submission, but only wait for transient usage. */
export function splitBlocker(
  resources: NodeResources,
  spec: RunSpec,
  permanentOnly = false,
): string | null {
  const split = resources.admission?.staticSplit;
  const chain = spec.workload?.chain;
  if (!split || !chain) return null;
  const usage = split.chains.find((x) => x.chain === chain);
  const label = `static-split chain ${chain}`;
  if (!usage) return `${label} is not in ORBIT_STATIC_CHAINS`;
  const k = split.chains.length;
  const req = leaseRequest(reservation(spec));
  if (holdsDocker(spec) && !split.dockerPerChain)
    return `${label} needs max-docker-runs set to at least ${k}`;
  if (req.cpus > resources.cpu.count / k) return `${label} request exceeds its CPU quota`;
  if (req.memGB > (resources.memory.totalGB * MEM_LEASABLE_FRACTION) / k)
    return `${label} request exceeds its memory quota`;
  if (permanentOnly) return null;
  if (holdsDocker(spec) && split.dockerPerChain !== null && usage.docker >= split.dockerPerChain)
    return `waiting for ${label} Docker quota (${usage.docker}/${split.dockerPerChain} active including cleanup)`;
  if (usage.cpus + req.cpus > split.cpusPerChain) return `waiting for ${label} CPU quota`;
  if (usage.memGB + req.memGB > split.memGBPerChain) return `waiting for ${label} memory quota`;
  return null;
}

export function startBlocker(resources: NodeResources, spec: RunSpec, run?: Run): string | null {
  const docker = holdsDocker(spec);
  const inference = run?.spec === spec ? holdsInference(run) : docker;
  return (
    hostProtection(resources) ??
    (docker ? dockerBlocker(resources) : null) ??
    (inference ? inferenceBlocker(resources) : null) ??
    splitBlocker(resources, spec)
  );
}

/** Temporary worker startup limits, including dispatches not in its last lease report. */
export function remoteStartBlocker(node: RemoteNode, mirrors: Run[]): string | null {
  if (!node.online) return "offline";
  const resources = node.resources;
  if (!resources) return "not reachable yet";
  const reported = new Set(node.leases.map((lease) => lease.runId));
  const pending = mirrors.filter(
    (run) => run.node === node.name && run.lease?.state === "active" && !reported.has(run.id),
  );
  const starting = pending.filter((run) => run.state === "starting").length;
  // Only Docker Runs can be placed remotely. Startup ends before the Docker slot is released.
  return (
    hostProtection(resources, (resources.admission?.starting ?? 0) + starting) ??
    dockerBlocker(resources, pending.length) ??
    inferenceBlocker(resources, pending.length)
  );
}

/**
 * Leases on `node` for allocation: what it reports, plus the predicted leases of runs placed there
 * that it has not reported yet (just dispatched, or queued on the worker).
 */
export function nodeLeases(node: RemoteNode, mirrors: Run[]): Lease[] {
  const seen = new Set(node.leases.map((l) => l.runId));
  const extra = mirrors
    .filter((r) => r.node === node.name && r.lease?.state === "active" && !seen.has(r.id))
    .map((r) => r.lease as Lease);
  return [...node.leases, ...extra];
}

/** A request that fits now must also fit around a higher-ranked run's protected capacity. */
export function guardedAllocation(
  roles: RoleRequest[],
  resources: NodeResources,
  leases: Lease[],
  protection: Lease,
) {
  const guarded = allocateRoles(roles, resources, [...leases, protection]);
  return guarded.ok
    ? guarded
    : {
        ok: false as const,
        reason: `waiting for queued run ${protection.runId}; its needed capacity is protected`,
      };
}

/** One queue reason for all candidate nodes. */
export function joinReasons(reasons: [string, string][]): string {
  if (reasons.length === 1) return reasons[0]?.[1] ?? "";
  return reasons.map(([n, r]) => `${n}: ${r}`).join("; ");
}
