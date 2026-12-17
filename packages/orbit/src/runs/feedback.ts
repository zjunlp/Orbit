import {
  type Lease,
  leaseRequest,
  type NodeResources,
  type Run,
  type RunSpec,
  roleRequests,
  type SchedulingDecision,
  SchedulingPolicy,
} from "../contracts/index.ts";
import {
  allocateRoles,
  cpuCapacity,
  hostProtection,
  memoryCapacity,
} from "../resources/allocate.ts";
import { chooseRun, type Work } from "../resources/feedback.ts";
import type { RunContext } from "./context.ts";

/** Docker and compose-backed process Runs share the same local concurrency cap. */
export const holdsDocker = (spec: RunSpec) =>
  spec.backend === "docker" || spec.composeProjects !== undefined;

export function schedulingPolicy(value = process.env.ORBIT_SCHEDULING_POLICY) {
  if (!value) return undefined;
  const policy = SchedulingPolicy.options.find((p) => p === value);
  if (!policy)
    throw new Error(
      `Unknown ORBIT_SCHEDULING_POLICY (expected ${SchedulingPolicy.options.join(", ")})`,
    );
  return policy;
}

function dockerSlots(res: NodeResources) {
  const admission = res.admission;
  return (admission?.maxConcurrentDockerRuns ?? Infinity) - (admission?.activeDockerRuns ?? 0);
}

function work(run: Run, elapsed = 0): Work {
  const hint = run.spec.workload;
  if (!hint) throw new Error("missing workload");
  const { phase, verification, batch_size } = run.spec.tags;
  const ms = phase === "verify" ? (hint.verifyMs ?? hint.solveMs) : hint.solveMs;
  // Charge the unsubmitted independent verifier only to the projection. Shared
  // solves are one physical lease followed by one verifier per member.
  const members = Number(batch_size ?? 1);
  const after =
    phase === "solve" && verification === "orbit:separate" && !run.endedAt
      ? (hint.verifyMs ?? 0) * (Number.isSafeInteger(members) && members > 0 ? members : 1)
      : 0;
  return { id: run.id, hint, ms: Math.max(1, ms - elapsed) + after, fit: 0 };
}

/** Only local, consecutive, equally ranked, unprotected Runs may trade places.
 * These checks are advisory. The ordinary scheduler rechecks the winner. */
export async function propose(
  ctx: RunContext,
  policy: SchedulingPolicy,
  queue: Run[],
  index: number,
  res: NodeResources,
  protection: Lease | undefined,
  graceMs: number,
  checked: Map<string, boolean>,
  last: ReadonlyMap<string, number>,
): Promise<SchedulingDecision | undefined> {
  const first = queue[index];
  if (
    !first?.spec.workload ||
    hostProtection(res) ||
    (holdsDocker(first.spec) && dockerSlots(res) <= 0)
  )
    return;
  const started = performance.now();
  const standalone = !ctx.remote?.nodes().length;
  const local = (r: Run) =>
    !r.origin &&
    r.spec.warm === undefined &&
    r.spec.workload &&
    ((standalone && !r.spec.resources.node) || r.spec.resources.node === ctx.node);
  const eligible = (r: Run) =>
    local(r) &&
    r.spec.priority === first.spec.priority &&
    Date.now() - Date.parse(r.createdAt) < graceMs;
  if (!eligible(first)) return;
  // Process blocked heads normally. In particular, a full machine must not
  // rescan the whole remaining queue once for every waiting Run.
  const current = ctx.store.activeLeases();
  if (
    !allocateRoles(roleRequests(first.spec), res, protection ? [...current, protection] : current)
      .ok
  )
    return;
  const candidates: Run[] = [];
  for (let i = index; i < queue.length; i++) {
    const r = queue[i];
    if (!r || !eligible(r)) break;
    if (!checked.has(r.id)) {
      checked.set(r.id, !(await ctx.localBlocker(r.spec)));
      if (ctx.stopped) return;
    }
    if (checked.get(r.id)) candidates.push(r);
    else if (i === index) return;
  }
  if (!candidates.length) return;
  const snapshot = await ctx.resources();
  if (ctx.stopped || hostProtection(snapshot) || !eligible(first)) return;
  const leases = ctx.store.activeLeases();
  const guarded =
    protection && ctx.store.getRun(protection.runId)?.state === "queued"
      ? [...leases, protection]
      : leases;
  const cpu = cpuCapacity(snapshot.cpu, guarded).freeCpus;
  const memory = memoryCapacity(snapshot.memory, guarded).freeGB;
  const ready: Work[] = [];
  let slots = Infinity;
  for (const r of candidates) {
    const docker = holdsDocker(r.spec);
    if (docker && dockerSlots(snapshot) <= 0) continue;
    if (
      !allocateRoles(roleRequests(r.spec), snapshot, guarded).ok ||
      ctx.store.getRun(r.id)?.state !== "queued"
    )
      continue;
    const x = work(r);
    const req = leaseRequest(r.spec);
    x.fit = req.cpus / cpu + req.memGB / memory + req.gpus / Math.max(1, snapshot.gpus.length);
    slots = Math.min(
      slots,
      cpu / req.cpus,
      memory / req.memGB,
      docker ? dockerSlots(snapshot) : Infinity,
    );
    ready.push(x);
  }
  if (!ready.length) return;
  const now = Date.now();
  const active: Work[] = [];
  for (const l of leases) {
    const r = ctx.store.getRun(l.runId);
    if (r && local(r)) active.push(work(r, Math.max(0, now - Date.parse(l.createdAt))));
  }
  const running = new Set([...ready, ...active].map((x) => x.id));
  const chains = new Set([...ready, ...active].map((x) => x.hint.chain));
  const pending = queue.flatMap((r) =>
    local(r) &&
    r.spec.workload &&
    chains.has(r.spec.workload.chain) &&
    !running.has(r.id) &&
    ctx.store.getRun(r.id)?.state === "queued"
      ? [work(r)]
      : [],
  );
  const computeStart = performance.now();
  const choice = chooseRun(policy, ready, active, pending, Math.floor(slots), last);
  const end = performance.now();
  return { ...choice, planningMs: end - started, computeMs: end - computeStart };
}
