// Placement across nodes. The run service owns the decision; the cluster module implements
// `RemotePlacement` (heartbeats, code transfer, mirroring) and is injected at startup, so `runs`
// does not depend on `cluster`.
import {
  type Lease,
  leaseRequest,
  type NodeProfile,
  type NodeResources,
  type Run,
  type RunSpec,
  roleRequests,
} from "../contracts/index.ts";
import { hostProtection, infeasible, MEM_LEASABLE_FRACTION } from "../resources/allocate.ts";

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
  | { ok: true }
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
  if (spec.backend === "process") return "process runs stay on the submitting node";
  if (spec.checkpoint) return "checkpoint runs stay on the submitting node";
  if (spec.services.length) return "runs with services stay on the submitting node";
  const host = spec.mounts.find((m) => m.source);
  if (host) return `host path mount ${host.source} stays on the submitting node`;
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

/** Docker and compose-backed process Runs share one local concurrency limit. */
export const holdsDocker = (spec: RunSpec) =>
  spec.backend === "docker" || spec.composeProjects !== undefined;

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
  const req = leaseRequest(spec);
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

/** One queue reason for all candidate nodes. */
export function joinReasons(reasons: [string, string][]): string {
  if (reasons.length === 1) return reasons[0]?.[1] ?? "";
  return reasons.map(([n, r]) => `${n}: ${r}`).join("; ");
}
