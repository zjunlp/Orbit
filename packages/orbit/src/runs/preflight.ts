import { accessSync, constants, existsSync, lstatSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import {
  type AgentDefinition,
  type DoctorCheck,
  type Lease,
  leaseRequest,
  type NodeResources,
  type PlacementPreview,
  type Run,
  type RunPlacement,
  type RunSpec,
  roleRequests,
} from "../contracts/index.ts";
import * as docker from "../executor/docker.ts";
import { allocateRoles, gpuCapabilityWarnings, infeasible } from "../resources/allocate.ts";
import { diskCheck, lowFreeGB } from "../resources/disk.ts";
import { queueReservation } from "../resources/queue.ts";
import type { RunContext } from "./context.ts";
import {
  guardedAllocation,
  joinReasons,
  MANUAL_REASON,
  nodeLeases,
  placementBlocker,
  placementSpec,
  type RemoteNode,
  remoteBlocker,
  remoteStartBlocker,
  splitBlocker,
  startBlocker,
  targetBlocker,
} from "./placement.ts";
import { mirrors, refusal, remoteNodes } from "./remote.ts";
import { reservation } from "./reservation.ts";

type Context = RunContext;

/** Why host networking cannot be enabled on `spec`, or null. */
export function hostNetworkError(spec: Pick<RunSpec, "network" | "services">): string | null {
  if (!spec.network) return "host network conflicts with network disabled";
  if (spec.services.length > 0) return "services do not work with host networking";
  return null;
}

export function specError(ctx: Context, spec: RunSpec): string | null {
  if (spec.project && !isAbsolute(spec.project)) return "project must be an absolute path";
  if (spec.project && !statSync(spec.project, { throwIfNoEntry: false })?.isDirectory())
    return `project not found: ${spec.project}`;
  if (spec.backend === "process") {
    if (!ctx.deps.shim) return "process runs are not available in this daemon";
    if (spec.cwd && (!isAbsolute(spec.cwd) || !existsSync(spec.cwd)))
      return `cwd not found: ${spec.cwd}`;
    if (spec.mounts.length > 0 || spec.collect.length > 0 || spec.workdir || spec.mkdirs.length)
      return "mounts, collect, mkdirs and workdir apply to docker runs only";
  }
  if (spec.agentBundle) {
    if (!spec.auth) return "agentBundle needs an auth profile";
    if (
      !isAbsolute(spec.agentBundle) ||
      !statSync(spec.agentBundle, { throwIfNoEntry: false })?.isDirectory()
    )
      return `agentBundle directory not found: ${spec.agentBundle}`;
  }
  for (const m of spec.mounts) {
    if (m.source && (!isAbsolute(m.source) || !existsSync(m.source)))
      return `mount source not found: ${m.source}`;
  }
  if (spec.dockerfile) {
    const df = isAbsolute(spec.dockerfile)
      ? spec.dockerfile
      : resolve(spec.project ?? "/", spec.dockerfile);
    if (!existsSync(df)) return `dockerfile not found: ${df}`;
    spec.dockerfile = df;
  }
  for (const s of spec.services) {
    for (const p of [s.dockerfile, s.context])
      if (p && (!isAbsolute(p) || !existsSync(p)))
        return `service ${s.name}: ${p} not found (absolute paths only)`;
  }
  if (spec.hostNetwork) {
    const err = hostNetworkError(spec);
    if (err) return err;
  }
  return null;
}

export async function preflight(ctx: Context, spec: RunSpec, full = false): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];
  const add = (name: string, ok: boolean, detail: string, warn = false) =>
    checks.push({ name, ok, warn, detail });
  const invalid = specError(ctx, spec);
  if (invalid) {
    add("spec", false, invalid);
    return checks;
  }
  for (const warning of gpuCapabilityWarnings(roleRequests(spec)))
    add("GPU capabilities", true, warning, true);
  const split = ctx.staticChains && spec.workload;
  if (split) {
    const reason = splitBlocker(await ctx.resources(), spec, true);
    if (reason) {
      add("static-split", false, reason);
      return checks;
    }
  }
  const nodes = split ? [] : remoteNodes(ctx);
  if (full) {
    if (spec.project)
      add("project", true, `${spec.project} (${spec.snapshot ? "snapshot" : "read-only mount"})`);
    if (spec.backend === "docker") {
      if (spec.dockerfile) add("image", true, `built from ${spec.dockerfile}`);
      else if (spec.image) {
        const have = await docker.imageExists(spec.image);
        add(
          "image",
          true,
          have ? `${spec.image} (on this node)` : `${spec.image} not on this node; pulled at start`,
          !have,
        );
      }
    }
    for (const m of spec.mounts) {
      const name = `mount ${m.target}`;
      if (m.source) add(name, true, `${m.source} (${m.mode})`);
      else if (m.dataset) {
        const local = ctx.deps.datasets?.path(m.dataset);
        const where = [
          ...(local ? [`${ctx.node}:${local}`] : []),
          ...nodes.filter((n) => n.datasets.includes(m.dataset as string)).map((n) => n.name),
        ];
        if (where.length)
          add(name, true, `dataset ${m.dataset} (${m.mode}) on ${where.join(", ")}`);
        else {
          const missing = ctx.deps.datasets?.get(m.dataset);
          add(
            name,
            false,
            missing
              ? `dataset ${m.dataset}: ${missing.path} is registered but missing`
              : `dataset ${m.dataset} is not registered on any node`,
          );
        }
      }
    }
    const runs = lstatSync(ctx.paths.runs, { throwIfNoEntry: false });
    const output = runs ? ctx.paths.runs : ctx.paths.data;
    const out = await diskCheck(
      "output",
      output,
      "choose a large disk before your first run with `orbit config data <dir>`",
    );
    try {
      if (runs && (!runs.isDirectory() || runs.uid !== process.getuid?.()))
        throw new Error("not an owned directory");
      accessSync(output, constants.W_OK | constants.X_OK);
      if (!runs) out.detail = `${ctx.paths.runs} (created on first run) · ${out.detail}`;
    } catch {
      Object.assign(out, { ok: false, detail: `${output} is not a writable directory` });
    }
    checks.push(out);
  }
  const local = await ctx.localBlocker(spec);
  const reasons: [string, string][] = local ? [[ctx.node, local]] : [];
  const candidates = nodes.filter((n) => {
    const why = remoteBlocker(spec, n);
    if (why) reasons.push([n.name, why]);
    return !why;
  });
  if (local && candidates.length === 0) add("placement", false, joinReasons(reasons));
  else if (full && spec.manual) add("placement", true, MANUAL_REASON);
  else if (full) checks.push(await startCheck(ctx, spec, local === null, candidates));
  if (full && spec.backend === "docker" && local === null) {
    const { permissions } = await docker.dockerHostInfo();
    checks.push({ ...permissions, name: `docker permissions (${ctx.node})` });
  }
  return checks;
}

export async function startCheck(
  ctx: Context,
  spec: RunSpec,
  here: boolean,
  candidates: RemoteNode[],
): Promise<DoctorCheck> {
  const { ready: _ready, ...check } = await estimateStart(ctx, spec, here, candidates);
  return check;
}

/** A preview never reserves resources. The queue and worker remain authoritative at dispatch. */
export async function previewPlacement(
  ctx: Context,
  run: Run,
  target: RunPlacement,
  refresh = false,
): Promise<PlacementPreview> {
  const blocked = (reason: string): PlacementPreview => ({ status: "blocked", reason });
  const invalid = placementBlocker(run);
  if (invalid) return blocked(invalid);
  if (target.mode === "manual") return { status: "ready", reason: MANUAL_REASON };
  if (target.mode === "auto")
    return { status: "ready", reason: "schedule automatically with the submitted constraints" };
  const spec = placementSpec({ ...run, placement: target });
  const here = target.node === ctx.node;
  const worker = here ? undefined : remoteNodes(ctx).find((n) => n.name === target.node);
  if (!here && ctx.staticChains && spec.workload)
    return blocked("static-split workloads stay on the submitting node");
  if (!here && !worker?.online) return blocked(`${target.node} is not available for execution`);
  const resources = here ? await ctx.resources(refresh) : worker?.resources;
  if (!resources) return blocked(`no resource report from ${target.node}`);
  const reason =
    targetBlocker(run.spec, target, resources) ??
    (worker ? remoteBlocker(spec, worker) : await ctx.localBlocker(spec, resources));
  if (reason) return blocked(reason);
  const estimate = await estimateStart(ctx, spec, here, worker ? [worker] : [], run, resources);
  return { status: estimate.ready ? "ready" : "wait", reason: estimate.detail };
}

async function estimateStart(
  ctx: Context,
  spec: RunSpec,
  here: boolean,
  candidates: RemoteNode[],
  run?: Run,
  local?: NodeResources,
): Promise<DoctorCheck & { ready: boolean }> {
  const waits: [string, string][] = [];
  const ahead = run
    ? 0
    : ctx.store.queuedRuns().filter((r) => r.placement?.mode !== "manual").length;
  const queue = ahead ? `; ${ahead} run(s) already queued may go first` : "";
  const fit = (node: string, resources: NodeResources, leases: Lease[]) => {
    const requests = (candidate: RunSpec) =>
      roleRequests(node === ctx.node ? reservation(candidate) : candidate);
    const roles = requests(spec);
    const actual = allocateRoles(roles, resources, leases);
    if (!actual.ok || !run || !leases.length) return actual;
    const owner = ctx.store.queueProtection(node, run);
    if (!owner) return actual;
    const protection = queueReservation(
      owner.id,
      requests(placementSpec(owner)),
      resources,
      leases,
    );
    return protection ? guardedAllocation(roles, resources, leases, protection) : actual;
  };
  if (here) {
    const resources = local ?? (await ctx.resources(true));
    const blocked = startBlocker(resources, spec, run && { ...run, spec });
    const a = blocked
      ? { ok: false as const, reason: blocked }
      : fit(ctx.node, resources, ctx.store.activeLeases());
    if (a.ok)
      return {
        ready: true,
        name: "placement",
        ok: true,
        warn: ahead > 0,
        detail: `resources fit on ${ctx.node}${a.gpuIds.length ? ` with ${a.gpuIds.length} GPU(s)` : ""}; checked again at start${queue}`,
      };
    waits.push([ctx.node, a.reason]);
  }
  const pending = candidates.length ? mirrors(ctx) : [];
  for (const n of candidates) {
    const blocked = (run && refusal(ctx, `${run.id}@${n.name}`)) ?? remoteStartBlocker(n, pending);
    if (blocked) {
      waits.push([n.name, blocked]);
      continue;
    }
    const r = n.resources as NodeResources;
    const a = fit(n.name, r, nodeLeases(n, pending));
    if (!a.ok) {
      waits.push([n.name, a.reason]);
      continue;
    }
    const low = r.disk.freeGB < lowFreeGB(r.disk.totalGB);
    return {
      ready: true,
      name: "placement",
      ok: true,
      warn: low || ahead > 0 || !r.admission,
      detail: `resources fit on ${n.name}${low ? ` (its data disk has ${Math.round(r.disk.freeGB)} GB free)` : ""}; ${r.admission ? "checked again at start" : "worker startup limit not reported; checked by worker at start"}${queue}`,
    };
  }
  return {
    ready: false,
    name: "placement",
    ok: true,
    warn: true,
    detail: `queues: ${joinReasons(waits)}`,
  };
}

export async function localBlocker(
  ctx: Context,
  spec: RunSpec,
  snapshot?: NodeResources,
): Promise<string | null> {
  if (spec.resources.node && spec.resources.node !== ctx.node)
    return `pinned to ${spec.resources.node}`;
  for (const m of spec.mounts)
    if (m.dataset && !ctx.deps.datasets?.path(m.dataset))
      return ctx.deps.datasets?.get(m.dataset)
        ? `dataset ${m.dataset} is registered but missing on this node`
        : `dataset ${m.dataset} not registered on this node`;
  if (spec.auth) {
    const entry = ctx.deps.auth?.get(spec.auth);
    if (!entry) return `auth profile not found: ${spec.auth}`;
    if (entry.profile.hostNetwork) {
      const err = hostNetworkError(spec);
      if (err) return err;
    }
    let def: AgentDefinition | null | undefined;
    try {
      def = ctx.deps.agents?.get(entry.profile.harness, spec.agentOptions?.version);
    } catch (e) {
      return (e as Error).message;
    }
    if (!def) return `unknown Agent: ${entry.profile.harness}`;
    // Only Agents mounted from the host need a CLI here; others install in or come with the image.
    if (def.install.kind === "host" && !(await ctx.deps.agents?.host(def)))
      return `${def.name}${def.version ? ` ${def.version}` : ""} CLI not found on this node`;
  }
  return infeasible(leaseRequest(spec), snapshot ?? (await ctx.resources()), roleRequests(spec));
}
