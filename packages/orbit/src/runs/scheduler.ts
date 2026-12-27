// L3 scheduling policy (docs/scheduling.md): the order of the queue, the admission gates (start
// protection, Docker concurrency, hard constraints), placement on this node or a worker, and
// capacity protection for requests that waited long enough. The Run service owns the lifecycle:
// the scheduler asks it to lease, place, cancel or record a reason, and never launches or cleans up.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { dataDirectoryIssue } from "../config/paths.ts";
import type {
  AdmissionRun,
  Lease,
  NodeResources,
  RoleAllocation,
  Run,
  SchedulingDecision,
} from "../contracts/index.ts";
import { leaseRequest, ProfileName, roleRequests } from "../contracts/index.ts";
import { STARTED } from "../executor/process/shim.ts";
import {
  allocateRoles,
  cpuCapacity,
  hostProtection,
  infeasible,
  MEM_LEASABLE_FRACTION,
  memoryCapacity,
} from "../resources/allocate.ts";
import { adaptiveController } from "../resources/concurrency.ts";
import { stateDiskCheck } from "../resources/disk.ts";
import { readPressure } from "../resources/pressure.ts";
import { QUEUE_GRACE_MS, queueReservation } from "../resources/queue.ts";
import type { RunContext } from "./context.ts";
import { caasConfig, propose, queuedAtOrBefore, schedulingPolicy } from "./feedback.ts";
import { OnlineForecasts } from "./forecast.ts";
import {
  guardedAllocation,
  holdsDocker,
  holdsInference,
  joinReasons,
  placementSpec,
  remoteAdmission,
  remoteBlocker,
  splitBlocker,
  startBlocker,
  targetBlocker,
} from "./placement.ts";
import * as preflight from "./preflight.ts";
import * as remoteRuns from "./remote.ts";
import { reservation } from "./reservation.ts";
import { prepareDispatch } from "./submission.ts";

const QUEUE_YIELD_INTERVAL = 256;
const MAX_REJECTION_KEYS = 16;

/** What the scheduler asks of the Run lifecycle. */
export interface SchedulerHost {
  /** Lease `roles` on this node to a queued run and start it. */
  lease(run: Run, roles: RoleAllocation[], decision?: SchedulingDecision): void;
  cancel(id: string): Promise<unknown>;
}

function splitChains() {
  const chains = process.env.ORBIT_STATIC_CHAINS?.split(",").map((x) => x.trim());
  if (
    !chains ||
    chains.some((x) => !ProfileName.safeParse(x).success) ||
    new Set(chains).size !== chains.length
  )
    throw new Error(
      "static-split requires ORBIT_STATIC_CHAINS with unique comma-separated chain names",
    );
  return chains;
}

function schedulable(run: Run | null): run is Run {
  return run?.state === "queued" && !run.stopRequested && run.placement?.mode !== "manual";
}

function pinnedReason(node: string, reason = "not available for execution"): string {
  return `${node}: ${reason}`;
}

export class Scheduler {
  private readonly ctx: RunContext;
  private readonly host: SchedulerHost;
  readonly policy = schedulingPolicy();
  readonly adaptive = adaptiveController(this.policy);
  readonly staticChains = this.policy === "static-split" ? splitChains() : undefined;
  private readonly caas = this.policy ? caasConfig() : undefined;
  readonly forecasts = new OnlineForecasts();
  private readonly lastDispatch = new Map<string, number>();
  private sequence = 0;
  private readonly moved = new Map<string, Run>();
  /** Process runs whose first compose environment is known to be up (the marker never goes away). */
  private readonly environmentsUp = new Set<string>();

  constructor(ctx: RunContext, host: SchedulerHost) {
    this.ctx = ctx;
    this.host = host;
  }

  recheckPlacement(run: Run): void {
    // A hold drops out of the live dispatch index just like a cancellation.
    if (run.placement?.mode === "manual") this.moved.delete(run.id);
    else this.moved.set(run.id, run);
    void this.ctx.tick();
  }

  /** Restart at the first affected decision. Unrelated changes must not starve the head. */
  private needsRecheck(run: Run, affectsRanking?: (moved: Run) => boolean): boolean {
    if (!this.moved.size) return false;
    for (const moved of this.moved.values())
      if (queuedAtOrBefore(moved, run) || affectsRanking?.(moved)) return true;
    return false;
  }

  /** This node's start protection and Docker concurrency, as the ledger reports them. */
  admission(
    value: NodeResources,
    leases: Lease[],
    configured: number | undefined,
  ): NonNullable<NodeResources["admission"]> {
    const starting = this.starting;
    const maxStarting = this.maxStarting;
    const { store } = this.ctx;
    const adaptive = this.adaptive?.snapshot(configured);
    const maxConcurrentDockerRuns = adaptive?.limit ?? configured;
    const shares =
      this.staticChains &&
      new Map(this.staticChains.map((chain) => [chain, { chain, docker: 0, cpus: 0, memGB: 0 }]));
    let activeDockerRuns = 0;
    let activeInferenceRuns = 0;
    for (const lease of leases) {
      const run = store.admissionRun(lease.runId);
      if (!run) continue;
      const { spec } = run;
      if (adaptive?.inference && holdsInference(run)) activeInferenceRuns++;
      const docker = holdsDocker(spec) ? 1 : 0;
      activeDockerRuns += docker;
      const share = spec.workload && shares?.get(spec.workload.chain);
      if (share) {
        share.docker += docker;
        share.cpus += lease.cpus;
        share.memGB += lease.memGB;
      }
    }
    let staticSplit: NonNullable<NodeResources["admission"]>["staticSplit"];
    if (shares) {
      const k = shares.size;
      const cpu = cpuCapacity(value.cpu, leases);
      const ram = memoryCapacity(value.memory, leases);
      // Divide total leasable capacity, not the residual after the first chains start.
      staticSplit = {
        dockerPerChain:
          maxConcurrentDockerRuns === undefined ? null : Math.floor(maxConcurrentDockerRuns / k),
        cpusPerChain: Math.max(0, value.cpu.count - cpu.outsideCpus) / k,
        memGBPerChain:
          Math.min(
            value.memory.totalGB * MEM_LEASABLE_FRACTION,
            value.memory.availableGB + ram.reservedGB - ram.pendingGB,
          ) / k,
        chains: [...shares.values()],
      };
    }
    return {
      starting,
      maxStarting,
      activeDockerRuns,
      ...(adaptive && { adaptive }),
      ...(adaptive?.inference && { activeInferenceRuns }),
      ...(staticSplit && { staticSplit }),
      ...(maxConcurrentDockerRuns === undefined ? {} : { maxConcurrentDockerRuns }),
      reason: hostProtection(value, starting, maxStarting),
    };
  }

  // Counterfactual only: preserve every other gate and aged capacity claim.
  // No dispatch or resource reservation is made from this snapshot.
  private async oneMore(
    res: NodeResources,
    queue: Run[],
    leases: Lease[],
    extra: "host" | "inference" | "both",
  ) {
    const { ctx } = this;
    const a = res.admission;
    if (!a?.adaptive || a.activeDockerRuns === undefined || hostProtection(res)) return false;
    const { adaptive } = a;
    const q = adaptive.inference;
    const host = extra !== "inference";
    if (host ? a.activeDockerRuns !== adaptive.limit : a.activeDockerRuns >= adaptive.limit)
      return false;
    if (extra !== "host" && (!q || a.activeInferenceRuns !== q.limit)) return false;
    const limit = adaptive.limit + Number(host);
    const expanded = {
      ...res,
      admission: {
        ...a,
        maxConcurrentDockerRuns: limit,
        adaptive: {
          ...adaptive,
          limit,
          ...(q && extra !== "host" && { inference: { ...q, limit: q.limit + 1 } }),
        },
      },
    };
    let claim: Lease | null = null;
    let inspected = 0;
    for (const run of queue) {
      const { id, spec, createdAt } = run;
      if (++inspected % QUEUE_YIELD_INTERVAL === 0) await setImmediate();
      if (ctx.stopped || this.moved.size) return false;
      if (spec.warm !== undefined || (spec.resources.node && spec.resources.node !== ctx.node))
        continue;
      if (startBlocker(expanded, spec, run)) continue;
      const roles = roleRequests(reservation(spec));
      const fit = allocateRoles(roles, expanded, claim ? [...leases, claim] : leases);
      if (!fit.ok && (claim || Date.now() - Date.parse(createdAt) < this.queueGraceMs)) continue;
      if (!schedulable(ctx.store.getRun(id)) || (await ctx.localBlocker(spec, expanded))) continue;
      if (!schedulable(ctx.store.getRun(id))) continue;
      if (fit.ok) return extra === "host" ? holdsDocker(spec) : holdsInference(run);
      claim = queueReservation(id, roles, expanded, leases);
    }
    return false;
  }

  private async observeDemand(res: NodeResources, queue: Run[]) {
    if (this.ctx.stopped || this.moved.size) return;
    const leases = this.ctx.store.activeLeases();
    const active = res.admission?.activeDockerRuns ?? 0;
    const q = res.admission?.adaptive?.inference;
    let verify = 0;
    for (const lease of leases) {
      const run = this.ctx.store.getRun(lease.runId);
      if (
        run &&
        holdsDocker(run.spec) &&
        (q ? !holdsInference(run) : run.spec.tags.phase === "verify")
      )
        verify++;
    }
    const blocked = await this.oneMore(res, queue, leases, "host");
    const inference = q && {
      active: res.admission?.activeInferenceRuns ?? active,
      blocked: await this.oneMore(res, queue, leases, "inference"),
      joint: !blocked && (await this.oneMore(res, queue, leases, "both")),
    };
    if (!this.ctx.stopped && !this.moved.size)
      this.adaptive?.observeLoad(Date.now(), active, blocked, verify, inference);
  }

  /**
   * One pass over the queue in priority order. Each queued run goes to this node when it can run
   * now, else to the first worker node (by name) that can; runs received from a primary stay here.
   * Otherwise it records why the run waits, and a mature request protects the capacity it needs.
   */
  async pass(): Promise<void> {
    this.moved.clear();
    const ctx = this.ctx;
    if (ctx.stopped) return;
    const queued: Run[] = [];
    for (const candidate of ctx.store.queuedRuns("dispatch")) {
      candidate.spec = placementSpec(candidate);
      queued.push(candidate);
      if (queued.length % QUEUE_YIELD_INTERVAL === 0) {
        await setImmediate();
        if (ctx.stopped) return;
      }
    }
    const recovery = this.adaptive?.config.version !== undefined;
    if (queued.length === 0) {
      if (!this.adaptive) return;
      const active = ctx.store
        .activeLeases()
        .map((l) => ctx.store.admissionRun(l.runId))
        .filter((run): run is AdmissionRun => !!run && holdsDocker(run.spec));
      if (!active.length) this.adaptive.idle();
      if (!recovery || !active.length) return;
      const snapshot = this.adaptive.snapshot();
      if (!snapshot.probeFrom && !snapshot.inference?.probeFrom) {
        this.adaptive.observeLoad(
          Date.now(),
          active.length,
          false,
          0,
          snapshot.inference && {
            active: active.filter(holdsInference).length,
            blocked: false,
            joint: false,
          },
        );
        return;
      }
    }
    // Both local leases and remote dispatch need the state database. Avoid per-Run writes here.
    if (queued.length && dataDirectoryIssue(ctx.paths, "runs")) return;
    const [snapshot, state] = await Promise.all([
      ctx.resources(true),
      queued.length ? stateDiskCheck(ctx.paths) : undefined,
    ]);
    if (ctx.stopped || (state && !state.ok)) return;
    let res = snapshot;
    if (this.adaptive && res.admission?.adaptive) {
      const waiting = queued.find(
        (r) =>
          r.spec.warm === undefined &&
          holdsDocker(r.spec) &&
          (!r.spec.resources.node || r.spec.resources.node === ctx.node),
      );
      // A probe must finish even when its new slot emptied the queue.
      let candidate = waiting;
      if (
        !candidate &&
        recovery &&
        (res.admission.adaptive.probeFrom || res.admission.adaptive.inference?.probeFrom)
      ) {
        for (const lease of ctx.store.activeLeases()) {
          const run = ctx.store.getRun(lease.runId);
          if (!run || !holdsDocker(run.spec)) continue;
          candidate = run;
          break;
        }
      }
      if (!candidate) {
        if (!res.admission.activeDockerRuns) this.adaptive.idle();
      } else if (
        this.adaptive.due(Date.now(), res.admission.adaptive, Boolean(candidate.spec.tags.bench))
      ) {
        const signals = await readPressure(
          Date.now(),
          this.adaptive.config.inferenceFile,
          this.adaptive.config.version,
        );
        if (ctx.stopped) return;
        res = await ctx.resources();
        if (ctx.stopped) return;
        if (recovery) {
          await this.observeDemand(res, queued);
          if (ctx.stopped) return;
        }
        if (
          !this.moved.size &&
          (waiting
            ? schedulable(ctx.store.getRun(candidate.id))
            : ctx.store.getRun(candidate.id)?.lease?.state === "active")
        ) {
          const window = this.adaptive.advance(Date.now(), res, signals);
          if (window) {
            ctx.store.addEvent(candidate.id, "concurrency", JSON.stringify(window));
            res = await ctx.resources();
            if (ctx.stopped) return;
          }
        }
      }
    }
    // After an allocation fails the same snapshot can reject another request,
    // never grant one. Recheck any potential winner against the live ledger.
    type Denial = { ok: false; reason: string };
    let rejected: { leases: Lease[]; byRequest: Map<string, Denial> } | undefined;
    let pending:
      | { revision: number; runs: ReturnType<typeof ctx.store.activeRemoteLeases> }
      | undefined;
    const protections = new Map<string, Lease>();
    const liveProtection = (node: string) => {
      const protection = protections.get(node);
      if (!protection || ctx.store.protectsCapacity(protection.runId, node)) return protection;
      protections.delete(node);
      return undefined;
    };
    const protectedShares = new Map<string, string>();
    const checked = new Map<string, boolean>();
    if (this.policy) {
      const chains = new Set(queued.map((r) => r.spec.workload?.chain));
      for (const chain of this.lastDispatch.keys())
        if (!chains.has(chain)) this.lastDispatch.delete(chain);
    }
    candidates: for (let index = 0; index < queued.length; index++) {
      // Let cancellations and cleanup progress. Keep the rejection snapshot so a
      // slot freed at this boundary goes to the head on the next pass, not the tail.
      if (index > 0 && index % QUEUE_YIELD_INTERVAL === 0) {
        await setImmediate();
        if (ctx.stopped) return;
      }
      let q = queued[index];
      if (!q) continue;
      if (this.needsRecheck(q)) return;
      if (q.spec.warm !== undefined) {
        await this.host.cancel(q.id);
        if (ctx.stopped) return;
        continue;
      }
      const reasons: [string, string][] = [];
      const chain = this.staticChains && q.spec.workload?.chain;
      let owner = chain && protectedShares.get(chain);
      if (chain && owner && !ctx.store.isDispatchCandidate(owner)) {
        protectedShares.delete(chain);
        owner = undefined;
      }
      const gate = owner
        ? `waiting for static-split chain ${chain} share protected for queued run ${owner}`
        : startBlocker(res, q.spec, q);
      if (
        this.adaptive &&
        res.admission?.adaptive &&
        holdsDocker(q.spec) &&
        (!q.spec.resources.node || q.spec.resources.node === ctx.node) &&
        (res.admission.activeDockerRuns ?? 0) >= res.admission.adaptive.limit
      )
        this.adaptive.saturated();
      // A large aged request must be able to drain its own share without
      // reserving resources from other chains.
      if (
        chain &&
        !owner &&
        gate &&
        Date.now() - Date.parse(q.createdAt) >= this.queueGraceMs &&
        splitBlocker(res, q.spec) &&
        !splitBlocker(res, q.spec, true)
      )
        protectedShares.set(chain, q.id);
      let rejection: Denial | undefined;
      if (!gate && rejected) {
        const roles = roleRequests(reservation(q.spec));
        // Include every role constraint. Placement and queue protection are checked separately.
        const key = JSON.stringify(roles);
        const preview = rejected.byRequest.get(key) ?? allocateRoles(roles, res, rejected.leases);
        if (!preview.ok) {
          rejection = preview;
          if (rejected.byRequest.size < MAX_REJECTION_KEYS) rejected.byRequest.set(key, preview);
        }
      }
      const proposal =
        !gate && !rejection && this.policy && q.spec.workload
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
              this.caas,
              protectedShares,
              this.forecasts,
            )
          : undefined;
      if (ctx.stopped) return;
      if (proposal) {
        const pick = queued.findIndex((r) => r.id === proposal.decision.id);
        if (pick > index) {
          queued.splice(index, 0, ...queued.splice(pick, 1));
          q = queued[index] as Run;
        }
      }
      // A negative check can use this pass's snapshot. Recheck hardware and admission
      // against the live ledger after asynchronous eligibility before granting any lease.
      let blocked = gate ?? (await ctx.localBlocker(q.spec, res));
      if (ctx.stopped) return;
      if (!blocked && !rejection) {
        res = await ctx.resources();
        blocked = infeasible(leaseRequest(q.spec), res, roleRequests(q.spec));
        rejected = undefined;
      }
      // A long probe or queue pass can outlive the state reading used at its start.
      if (
        !(await stateDiskCheck(ctx.paths)).ok ||
        ctx.stopped ||
        this.needsRecheck(q, proposal?.affectsRanking)
      )
        return;
      if (proposal && !proposal.stillEligible()) {
        void ctx.tick();
        return;
      }
      const pin = q.spec.resources.node;
      const nodes =
        q.origin || pin === ctx.node || (this.staticChains && q.spec.workload)
          ? []
          : remoteRuns.remoteNodes(ctx).filter((n) => !pin || n.name === pin);
      const pinnedWorker = pin && pin !== ctx.node ? pin : undefined;
      const waiting = pinnedWorker ? pinnedReason(pinnedWorker) : (blocked ?? rejection?.reason);
      if (waiting && !nodes.length && q.reason === waiting && !q.queue) {
        if (blocked || Date.now() - Date.parse(q.createdAt) < this.queueGraceMs) continue;
        // A mature local denial can only claim capacity behind active leases and without an owner.
        if (
          rejection &&
          q.placement?.mode !== "target" &&
          (!rejected?.leases.length || liveProtection(ctx.node))
        )
          continue;
      }
      // Re-read after awaits. Cancellation or a new placement invalidates the checked proposal.
      // No await from here on until it is leased, placed or its reason saved.
      const run = ctx.store.getRun(q.id);
      if (!schedulable(run) || JSON.stringify(run.placement) !== JSON.stringify(q.placement))
        continue;
      const spec = q.spec;
      const decision: NonNullable<Run["queue"]> = { blockedBy: [] };
      let candidate: Lease | null = null;
      const mature = Date.now() - Date.parse(run.createdAt) >= this.queueGraceMs;
      const allocateHere = (
        node: string,
        resources: NodeResources,
        leases: Lease[],
        denied?: Denial,
      ) => {
        const protection = liveProtection(node);
        if (run.placement?.mode === "target") {
          const reason = targetBlocker(run.spec, run.placement, resources);
          if (reason) return { ok: false as const, reason };
        }
        const roles = roleRequests(node === ctx.node ? reservation(spec) : spec);
        const actual = denied ?? allocateRoles(roles, resources, leases);
        if (protection) {
          if (!actual.ok) return actual;
          const guarded = guardedAllocation(roles, resources, leases, protection);
          if (!guarded.ok) decision.blockedBy.push({ node, runId: protection.runId });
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
        startBlocker(res, run.spec, run) ??
        blocked ??
        (localHostNet ? preflight.hostNetworkError(run.spec) : null);
      if (localErr) {
        if (!pin || pin === ctx.node) reasons.push([ctx.node, localErr]);
      } else {
        const leases = rejected?.leases ?? ctx.store.activeLeases();
        const a = allocateHere(ctx.node, res, leases, rejection);
        if (a.ok) {
          if (dataDirectoryIssue(ctx.paths, "runs")) return;
          if (!prepareDispatch(ctx, run)) continue;
          if (localHostNet) run.spec.hostNetwork = true;
          this.host.lease(run, a.roles, proposal?.decision);
          if (this.policy && run.spec.workload)
            this.lastDispatch.set(run.spec.workload.chain, ++this.sequence);
          if (index + 1 < queued.length) res = await ctx.resources();
          if (ctx.stopped) return;
          continue;
        }
        rejected ??= { leases, byRequest: new Map() };
        reasons.push([ctx.node, a.reason]);
      }
      let placed = false;
      for (const n of nodes) {
        const why = remoteRuns.refusal(ctx, `${run.id}@${n.name}`) ?? remoteBlocker(spec, n);
        if (why) {
          reasons.push([n.name, why]);
          continue;
        }
        // The heartbeat is live. Only reuse local mirrors until a Run or its sync record changes.
        const revision = ctx.store.remoteRevision;
        if (pending?.revision !== revision)
          pending = { revision, runs: ctx.store.activeRemoteLeases() };
        const admission = remoteAdmission(n, pending.runs);
        if (typeof admission === "string") {
          reasons.push([n.name, admission]);
          continue;
        }
        const a = allocateHere(n.name, admission.resources, admission.leases);
        if (!a.ok) {
          reasons.push([n.name, a.reason]);
          continue;
        }
        if (dataDirectoryIssue(ctx.paths, "runs")) return;
        if (!prepareDispatch(ctx, run)) continue candidates;
        delete run.queue;
        remoteRuns.placeRemote(ctx, run, n.name, a.roles);
        placed = true;
        break;
      }
      if (placed) continue;
      let reason = pinnedWorker
        ? pinnedReason(pinnedWorker, reasons[0]?.[1])
        : joinReasons(reasons);
      const claim = candidate as Lease | null;
      if (claim) {
        protections.set(claim.node, claim);
        decision.protectedOn = claim.node;
        reason += `; capacity protected on ${claim.node} while active leases clear`;
      }
      const nextQueue = decision.protectedOn || decision.blockedBy.length ? decision : undefined;
      if (run.reason !== reason || !isDeepStrictEqual(run.queue, nextQueue)) {
        run.reason = reason;
        run.queue = nextQueue;
        ctx.save(run, "waiting", reason);
      }
    }
    if (recovery) await this.observeDemand(await ctx.resources(), queued);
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
    let count = 0;
    for (const { id, state } of ctx.store.localStartupRuns()) {
      if (state === "starting") count++;
      else if (!this.environmentsUp.has(id)) {
        if (existsSync(join(ctx.dirs(id).root, "compose", STARTED))) this.environmentsUp.add(id);
        else count++;
      }
    }
    return count;
  }

  get maxStarting(): number {
    const env = Number(process.env.ORBIT_MAX_STARTING);
    return this.ctx.deps.maxStarting ?? (Number.isInteger(env) && env > 0 ? env : 4);
  }
}
