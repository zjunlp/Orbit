import {
  type Lease,
  leaseRequest,
  type NodeResources,
  type Run,
  roleRequests,
  type SchedulingDecision,
  SchedulingPolicy,
  workloadDuration,
} from "../contracts/index.ts";
import {
  allocateRoles,
  cpuCapacity,
  hostProtection,
  memoryCapacity,
} from "../resources/allocate.ts";
import {
  type CaasConfig,
  chooseRun,
  defaultCaas,
  deliveryInput,
  type Work,
} from "../resources/feedback.ts";
import type { RunContext } from "./context.ts";
import type { OnlineForecasts } from "./forecast.ts";
import {
  dockerSlots,
  holdsDocker,
  holdsInference,
  inferenceSlots,
  placementSpec,
  startBlocker,
} from "./placement.ts";
import { reservation } from "./reservation.ts";

export function schedulingPolicy(value = process.env.ORBIT_SCHEDULING_POLICY) {
  if (!value) return undefined;
  const policy = SchedulingPolicy.options.find((p) => p === value);
  if (!policy)
    throw new Error(
      `Unknown ORBIT_SCHEDULING_POLICY (expected ${SchedulingPolicy.options.join(", ")})`,
    );
  return policy;
}

export function caasConfig(): CaasConfig {
  const band = process.env.ORBIT_CAAS_BAND_SEC?.toLowerCase();
  const bucket = process.env.ORBIT_CAAS_BUCKET_SEC;
  function seconds(name: string, value: string | undefined, fallback: number) {
    if (value === undefined) return fallback;
    const n = Number(value);
    if (!/^\d+$/.test(value) || n < 1 || !Number.isSafeInteger(n * 1000))
      throw new Error(`Invalid ${name} (expected positive integer seconds)`);
    return n;
  }
  return {
    bandSec:
      band === "inf" || band === "infinity" || band === "∞"
        ? "inf"
        : seconds("ORBIT_CAAS_BAND_SEC", band, Number(defaultCaas.bandSec)),
    bucketSec: seconds("ORBIT_CAAS_BUCKET_SEC", bucket, defaultCaas.bucketSec),
  };
}

/** Match the dispatch index, including its tie breaker for simultaneous submissions. */
export function queuedAtOrBefore(a: Run, b: Run): boolean {
  return (
    a.spec.priority > b.spec.priority ||
    (a.spec.priority === b.spec.priority &&
      (a.createdAt < b.createdAt || (a.createdAt === b.createdAt && a.id <= b.id)))
  );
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
  caas: CaasConfig | undefined,
  protectedShares: ReadonlyMap<string, string>,
  forecasts: OnlineForecasts,
): Promise<
  | { decision: SchedulingDecision; affectsRanking(run: Run): boolean; stillEligible(): boolean }
  | undefined
> {
  const first = queue[index];
  if (!first?.spec.workload || startBlocker(res, first.spec, first)) return;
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
    !allocateRoles(
      roleRequests(reservation(first.spec)),
      res,
      protection ? [...current, protection] : current,
    ).ok
  )
    return;
  const candidates: Run[] = [];
  let lastPeer = first;
  let barrier: Run | undefined;
  for (let i = index; i < queue.length; i++) {
    const r = queue[i];
    if (!r || !eligible(r)) {
      if (r?.spec.priority === first.spec.priority) barrier = r;
      break;
    }
    lastPeer = r;
    const owner = r.spec.workload && protectedShares.get(r.spec.workload.chain);
    if (owner && ctx.store.isDispatchCandidate(owner)) continue;
    if (!checked.has(r.id)) {
      checked.set(r.id, !(await ctx.localBlocker(r.spec, res)));
      if (ctx.stopped) return;
    }
    if (checked.get(r.id)) candidates.push(r);
    else if (i === index) return;
  }
  if (!candidates.length) return;
  const snapshot = await ctx.resources();
  if (ctx.stopped || hostProtection(snapshot) || !eligible(first)) return;
  const version = ctx.store.readVersion();
  // Sparse groups can check their dispatch index keys directly. Dense groups share one snapshot.
  const dense = (count: number) => count * 8 >= queue.length;
  let dispatch: Set<string> | undefined;
  const live = (runs: Run[]) => {
    if (dense(runs.length)) dispatch ??= ctx.store.dispatchIds();
    return runs.filter((r) => dispatch?.has(r.id) ?? ctx.store.isDispatchCandidate(r));
  };
  const leases = ctx.store.activeLeases();
  const guarded =
    protection && ctx.store.isDispatchCandidate(protection.runId)
      ? [...leases, protection]
      : leases;
  const cpu = cpuCapacity(snapshot.cpu, guarded).freeCpus;
  const memory = memoryCapacity(snapshot.memory, guarded).freeGB;
  const counts =
    policy === "delivery-first"
      ? ctx.store.outstandingTrials([...new Set(candidates.flatMap((r) => r.spec.tags.job ?? []))])
      : undefined;
  const now = Date.now();
  function work(run: Run, elapsed = 0): Work {
    const submitted = run.spec.workload;
    if (!submitted) throw new Error("missing workload");
    const createdAtMs = Date.parse(run.createdAt);
    const forecast = forecasts.estimate(ctx.store, submitted, createdAtMs, now);
    const hint = forecast
      ? {
          ...submitted,
          solveMs: forecast.solveMs,
          verifyMs: forecast.verifyMs,
          next: forecast.next,
        }
      : submitted;
    const ms = workloadDuration(hint, run.spec.tags, elapsed, Boolean(run.endedAt));
    const firstSolveLeased =
      run.spec.tags.phase === "solve" ? forecast?.structure?.firstSolveLeased : undefined;
    const delivery =
      counts &&
      deliveryInput(
        hint,
        run.spec.tags,
        counts.get(run.spec.tags.job ?? ""),
        now - createdAtMs,
        graceMs,
        run.endedAt ? 0 : elapsed,
      );
    return {
      id: run.id,
      hint,
      ms,
      fit: 0,
      createdAtMs,
      forecast,
      firstSolveLeased,
      delivery,
      inference: holdsInference(run),
    };
  }
  const ready: Work[] = [];
  let slots = Infinity;
  for (const r of live(candidates)) {
    const docker = holdsDocker(r.spec);
    if (startBlocker(snapshot, r.spec, r)) continue;
    if (!allocateRoles(roleRequests(reservation(r.spec)), snapshot, guarded).ok) continue;
    const x = work(r);
    const req = leaseRequest(reservation(r.spec));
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
  const active: Work[] = [];
  for (const l of leases) {
    const run = ctx.store.getRun(l.runId);
    if (!run || run.remote) continue;
    // Stored Runs retain their submitted spec. Apply the same placement as the queued candidates.
    const r = { ...run, spec: placementSpec(run) };
    if (local(r)) active.push(work(r, Math.max(0, now - Date.parse(l.createdAt))));
  }
  const running = new Set([...ready, ...active].map((x) => x.id));
  const chains = new Set([...ready, ...active].map((x) => x.hint.chain));
  const pending = live(
    queue.filter(
      (r) => local(r) && r.spec.workload && chains.has(r.spec.workload.chain) && !running.has(r.id),
    ),
  ).map((r) => work(r));
  const computeStart = performance.now();
  const limits = snapshot.admission?.adaptive?.inference
    ? { hostSlots: dockerSlots(snapshot), inferenceSlots: inferenceSlots(snapshot) }
    : undefined;
  const choice = chooseRun(policy, ready, active, pending, Math.floor(slots), last, caas, limits);
  const end = performance.now();
  return {
    affectsRanking(moved) {
      // Even a lower-priority sibling contributes pending work beyond the peer group.
      const hint = moved.spec.workload;
      if (hint && chains.has(hint.chain)) return true;
      if (moved.spec.priority !== first.spec.priority) return false;
      // A placement can split the group, or add a peer before its first barrier.
      if (queuedAtOrBefore(moved, lastPeer)) return true;
      if (barrier && !queuedAtOrBefore(moved, barrier)) return false;
      return !!eligible({ ...moved, spec: placementSpec(moved) });
    },
    stillEligible() {
      // Holding or cancelling the barrier can reveal another peer during either probe.
      const unchanged = version === ctx.store.readVersion();
      const ids = unchanged
        ? dispatch
        : dense(ready.length + pending.length)
          ? ctx.store.dispatchIds()
          : undefined;
      if (barrier && !(ids?.has(barrier.id) ?? ctx.store.isDispatchCandidate(barrier)))
        return false;
      if (unchanged) return true;
      const queued = (r: Work) => ids?.has(r.id) ?? ctx.store.isDispatchCandidate(r.id);
      return ready.every(queued) && pending.every(queued);
    },
    decision: {
      ...choice,
      ...(snapshot.admission?.adaptive && { adaptive: snapshot.admission.adaptive }),
      planningMs: end - started,
      computeMs: end - computeStart,
    },
  };
}
