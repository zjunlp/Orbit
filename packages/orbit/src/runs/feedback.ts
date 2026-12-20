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
): Promise<SchedulingDecision | undefined> {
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
  for (let i = index; i < queue.length; i++) {
    const r = queue[i];
    if (!r || !eligible(r)) break;
    const owner = r.spec.workload && protectedShares.get(r.spec.workload.chain);
    if (owner && ctx.store.getRun(owner)?.state === "queued") continue;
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
  const leases = ctx.store.activeLeases();
  const guarded =
    protection && ctx.store.getRun(protection.runId)?.state === "queued"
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
  for (const r of candidates) {
    const docker = holdsDocker(r.spec);
    if (startBlocker(snapshot, r.spec, r)) continue;
    if (
      !allocateRoles(roleRequests(reservation(r.spec)), snapshot, guarded).ok ||
      ctx.store.getRun(r.id)?.state !== "queued"
    )
      continue;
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
  const limits = snapshot.admission?.adaptive?.inference
    ? { hostSlots: dockerSlots(snapshot), inferenceSlots: inferenceSlots(snapshot) }
    : undefined;
  const choice = chooseRun(policy, ready, active, pending, Math.floor(slots), last, caas, limits);
  const end = performance.now();
  return {
    ...choice,
    ...(snapshot.admission?.adaptive && { adaptive: snapshot.admission.adaptive }),
    planningMs: end - started,
    computeMs: end - computeStart,
  };
}
