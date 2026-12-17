// L3 scheduling policy (docs/scheduling.md): the order of the queue, the admission gates (start
// protection, Docker concurrency, hard constraints), placement on this node or a worker, and
// capacity protection for requests that waited long enough. The Run service owns the lifecycle:
// the scheduler asks it to lease, place, cancel or record a reason, and never launches or cleans up.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { readConfig } from "../config/paths.ts";
import type {
  Lease,
  NodeResources,
  RoleAllocation,
  Run,
  SchedulingDecision,
} from "../contracts/index.ts";
import { roleRequests } from "../contracts/index.ts";
import { STARTED } from "../executor/process/shim.ts";
import { allocateRoles, hostProtection } from "../resources/allocate.ts";
import { QUEUE_GRACE_MS, queueReservation } from "../resources/queue.ts";
import type { RunContext } from "./context.ts";
import { holdsDocker, propose, schedulingPolicy } from "./feedback.ts";
import { joinReasons, nodeLeases, remoteBlocker, remoteStartBlocker } from "./placement.ts";
import * as preflight from "./preflight.ts";
import * as remoteRuns from "./remote.ts";

/** What the scheduler asks of the Run lifecycle. */
export interface SchedulerHost {
  /** Lease `roles` on this node to a queued run and start it. */
  lease(run: Run, roles: RoleAllocation[], decision?: SchedulingDecision): void;
  cancel(id: string): Promise<unknown>;
}

export class Scheduler {
  private readonly ctx: RunContext;
  private readonly host: SchedulerHost;
  private readonly policy = schedulingPolicy();
  private readonly lastDispatch = new Map<string, number>();
  private sequence = 0;
  /** Process runs whose first compose environment is known to be up (the marker never goes away). */
  private readonly environmentsUp = new Set<string>();

  constructor(ctx: RunContext, host: SchedulerHost) {
    this.ctx = ctx;
    this.host = host;
  }

  /** This node's start protection and Docker concurrency, as the ledger reports them. */
  admission(value: NodeResources, leases: Lease[]): NonNullable<NodeResources["admission"]> {
    const starting = this.starting;
    const maxStarting = this.maxStarting;
    const { store, paths } = this.ctx;
    const maxConcurrentDockerRuns = readConfig(paths.config).maxConcurrentDockerRuns;
    const activeDockerRuns = leases.filter((lease) => {
      const spec = store.getRun(lease.runId)?.spec;
      return spec !== undefined && holdsDocker(spec);
    }).length;
    return {
      starting,
      maxStarting,
      activeDockerRuns,
      ...(maxConcurrentDockerRuns === undefined ? {} : { maxConcurrentDockerRuns }),
      reason: hostProtection(value, starting, maxStarting),
    };
  }

  /**
   * One pass over the queue in priority order. Each queued run goes to this node when it can run
   * now, else to the first worker node (by name) that can; runs received from a primary stay here.
   * Otherwise it records why the run waits, and a mature request protects the capacity it needs.
   */
  async pass(): Promise<void> {
    const ctx = this.ctx;
    if (ctx.stopped) return;
    const queued = ctx.store.queuedRuns();
    if (queued.length === 0) return;
    await ctx.resources(true);
    if (ctx.stopped) return;
    const protections = new Map<string, Lease>();
    const checked = new Map<string, boolean>();
    if (this.policy) {
      const chains = new Set(queued.map((r) => r.spec.workload?.chain));
      for (const chain of this.lastDispatch.keys())
        if (!chains.has(chain)) this.lastDispatch.delete(chain);
    }
    for (let index = 0; index < queued.length; index++) {
      let q = queued[index];
      if (!q) continue;
      if (q.spec.warm !== undefined) {
        await this.host.cancel(q.id);
        continue;
      }
      const reasons: [string, string][] = [];
      let res = await ctx.resources();
      if (ctx.stopped) return;
      const proposal =
        this.policy && q.spec.workload
          ? await propose(
              ctx,
              this.policy,
              queued,
              index,
              res,
              protections.get(ctx.node),
              this.queueGraceMs,
              checked,
              this.lastDispatch,
            )
          : undefined;
      if (ctx.stopped) return;
      if (proposal) {
        const pick = queued.findIndex((r) => r.id === proposal.id);
        if (pick > index) {
          queued.splice(index, 0, ...queued.splice(pick, 1));
          q = queued[index] as Run;
        }
        res = await ctx.resources();
        if (ctx.stopped) return;
      }
      const hostBlocked = hostProtection(res, this.starting, this.maxStarting);
      const blocked = hostBlocked ?? (await ctx.localBlocker(q.spec));
      if (!hostBlocked) res = await ctx.resources();
      if (ctx.stopped) return;
      const nodes = remoteRuns.remoteNodes(ctx);
      const mirrors = nodes.length ? remoteRuns.mirrors(ctx) : [];
      // Re-read after the awaits: a cancel may have ended the run meanwhile. No await from here on
      // until it is leased, placed or its reason saved.
      const run = ctx.store.getRun(q.id);
      if (run?.state !== "queued") continue;
      const decision: NonNullable<Run["queue"]> = { blockedBy: [] };
      let candidate: Lease | null = null;
      const mature = Date.now() - Date.parse(run.createdAt) >= this.queueGraceMs;
      const allocateHere = (node: string, resources: NodeResources, leases: Lease[]) => {
        let protection = protections.get(node);
        if (protection && ctx.store.getRun(protection.runId)?.state !== "queued") {
          protections.delete(node);
          protection = undefined;
        }
        const roles = roleRequests(run.spec);
        const actual = allocateRoles(roles, resources, leases);
        if (protection) {
          if (!actual.ok) return actual;
          const guarded = allocateRoles(roles, resources, [...leases, protection]);
          if (!guarded.ok) {
            decision.blockedBy.push({ node, runId: protection.runId });
            return {
              ok: false as const,
              reason: `waiting for queued run ${protection.runId}; its needed capacity is protected`,
            };
          }
          return guarded;
        }
        if (!actual.ok && mature && !candidate) {
          candidate = queueReservation(run.id, roles, resources, leases);
          if (candidate) candidate.node = node;
        }
        return actual;
      };
      const localHostNet = Boolean(
        run.spec.auth && ctx.deps.auth?.get(run.spec.auth)?.profile.hostNetwork,
      );
      const localErr =
        hostProtection(res, this.starting, this.maxStarting) ??
        (holdsDocker(run.spec) &&
        res.admission?.maxConcurrentDockerRuns !== undefined &&
        (res.admission.activeDockerRuns ?? 0) >= res.admission.maxConcurrentDockerRuns
          ? `waiting for Docker concurrency (${res.admission.activeDockerRuns}/${res.admission.maxConcurrentDockerRuns} active; includes cleanup)`
          : null) ??
        blocked ??
        (localHostNet ? preflight.hostNetworkError(run.spec) : null);
      if (localErr) reasons.push([ctx.node, localErr]);
      else {
        const a = allocateHere(ctx.node, res, ctx.store.activeLeases());
        if (a.ok) {
          if (localHostNet) run.spec.hostNetwork = true;
          this.host.lease(run, a.roles, proposal);
          if (this.policy && run.spec.workload)
            this.lastDispatch.set(run.spec.workload.chain, ++this.sequence);
          continue;
        }
        reasons.push([ctx.node, a.reason]);
      }
      let placed = false;
      for (const n of run.origin ? [] : nodes) {
        const why =
          remoteRuns.refusal(ctx, `${run.id}@${n.name}`) ??
          remoteBlocker(run.spec, n) ??
          remoteStartBlocker(n, mirrors);
        if (why) {
          reasons.push([n.name, why]);
          continue;
        }
        const a = allocateHere(n.name, n.resources as NodeResources, nodeLeases(n, mirrors));
        if (!a.ok) {
          reasons.push([n.name, a.reason]);
          continue;
        }
        delete run.queue;
        remoteRuns.placeRemote(ctx, run, n.name, a.roles);
        placed = true;
        break;
      }
      if (placed) continue;
      let reason = joinReasons(reasons);
      const claim = candidate as Lease | null;
      if (claim) {
        protections.set(claim.node, claim);
        decision.protectedOn = claim.node;
        reason += `; capacity protected on ${claim.node} while active leases clear`;
      }
      const nextQueue = decision.protectedOn || decision.blockedBy.length ? decision : undefined;
      if (run.reason !== reason || JSON.stringify(run.queue) !== JSON.stringify(nextQueue)) {
        run.reason = reason;
        run.queue = nextQueue;
        ctx.save(run, "waiting", reason);
      }
    }
  }

  private get queueGraceMs(): number {
    const configured = this.ctx.deps.queueGraceMs;
    if (configured !== undefined) return Math.max(0, configured);
    const raw = process.env.ORBIT_QUEUE_GRACE_SEC;
    const seconds = raw?.trim() ? Number(raw) : Number.NaN;
    return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : QUEUE_GRACE_MS;
  }

  /**
   * Local runs still starting: Docker runs before their container runs, and process runs that start
   * compose environments until the first one is up (their runner builds and pulls inside the run).
   */
  get starting(): number {
    const ctx = this.ctx;
    const starting = ctx.store
      .listRuns({ states: ["starting"], limit: 10_000 })
      .filter((r) => !r.remote).length;
    const environments = ctx.store.listRuns({ states: ["running"], limit: 10_000 }).filter((r) => {
      if (r.remote || r.spec.composeProjects === undefined || this.environmentsUp.has(r.id))
        return false;
      if (!existsSync(join(ctx.dirs(r.id).root, "compose", STARTED))) return true;
      this.environmentsUp.add(r.id);
      return false;
    }).length;
    return starting + environments;
  }

  get maxStarting(): number {
    const env = Number(process.env.ORBIT_MAX_STARTING);
    return this.ctx.deps.maxStarting ?? (Number.isInteger(env) && env > 0 ? env : 4);
  }
}
