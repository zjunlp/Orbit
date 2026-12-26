import { existsSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { dataDirectoryIssue, dataWriteTarget } from "../config/paths.ts";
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
import { StorageUnavailable } from "../lib/errors.ts";
import { allocateRoles, gpuCapabilityWarnings, infeasible } from "../resources/allocate.ts";
import { diskCheck, lowFreeGB, requireStateDisk, stateDiskCheck } from "../resources/disk.ts";
import { queueReservation } from "../resources/queue.ts";
import { inspectSnapshot } from "../workspace/snapshot.ts";
import type { RunContext } from "./context.ts";
import {
  guardedAllocation,
  joinReasons,
  MANUAL_REASON,
  placementBlocker,
  placementSpec,
  type RemoteNode,
  remoteAdmission,
  remoteBlocker,
  splitBlocker,
  startBlocker,
  targetBlocker,
} from "./placement.ts";
import { refusal, remoteNodes } from "./remote.ts";
import { reservation } from "./reservation.ts";

type Context = RunContext;

/** Why host networking cannot be enabled on `spec`, or null. */
export function hostNetworkError(spec: Pick<RunSpec, "network" | "services">): string | null {
  if (!spec.network) return "host network conflicts with network disabled";
  if (spec.services.length > 0) return "services do not work with host networking";
  return null;
}

function localPathStat(path: string) {
  if (!isAbsolute(path)) return;
  try {
    return statSync(path);
  } catch {
    return;
  }
}

export function specError(ctx: Context, spec: RunSpec): string | null {
  if (spec.project && !isAbsolute(spec.project)) return "project must be an absolute path";
  if (spec.project && !statSync(spec.project, { throwIfNoEntry: false })?.isDirectory())
    return `project not found: ${spec.project}`;
  if (spec.backend === "process") {
    if (!ctx.deps.shim) return "process runs are not available in this daemon";
    if (spec.cwd !== undefined) {
      const cwd = localPathStat(spec.cwd);
      if (!cwd) return `cwd not found: ${spec.cwd || "(empty path)"}`;
      if (!cwd.isDirectory()) return `cwd must be a directory: ${spec.cwd}`;
    }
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
    const file = localPathStat(df);
    if (!file) return `dockerfile not found: ${df}`;
    if (!file.isFile()) return `dockerfile must be a regular file: ${df}`;
    spec.dockerfile = df;
  }
  for (const s of spec.services) {
    for (const field of ["dockerfile", "context"] as const) {
      const path = s[field];
      if (!path) continue;
      const stat = localPathStat(path);
      if (!stat) return `service ${s.name}: ${path} not found (absolute paths only)`;
      if (field === "dockerfile" && !stat.isFile())
        return `service ${s.name}: dockerfile must be a regular file: ${path}`;
      if (field === "context" && s.dockerfile && !stat.isDirectory())
        return `service ${s.name}: context must be a directory: ${path}`;
    }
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
  if (full) {
    const state = await stateDiskCheck(ctx.paths, true);
    if (!state.ok) return [state];
    checks.push(state);
  } else await requireStateDisk(ctx.paths);
  const { path: output, issue: dataIssue } = dataWriteTarget(ctx.paths, "runs");
  if (dataIssue) {
    if (!full) throw new StorageUnavailable(dataIssue);
    add("output", false, dataIssue);
    return checks;
  }
  if (full && spec.project && spec.snapshot) {
    try {
      await inspectSnapshot(spec.project, ctx.paths, spec.dockerfile);
    } catch (error) {
      add("project", false, (error as Error).message);
      return checks;
    }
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
  const local = await ctx.localBlocker(spec);
  const reasons: [string, string][] = local ? [[ctx.node, local]] : [];
  const candidates = nodes.filter((n) => {
    const why = remoteBlocker(spec, n);
    if (why) reasons.push([n.name, why]);
    return !why;
  });
  const blocked = local && candidates.length === 0;
  if (full) {
    const [imagePresent, placement, host] = await Promise.all([
      spec.backend === "docker" && !spec.dockerfile && spec.image && local === null
        ? docker.imageExists(spec.image).catch(() => null)
        : undefined,
      blocked || spec.manual ? undefined : startCheck(ctx, spec, local === null, candidates),
      spec.backend === "docker" && local === null ? docker.dockerHostInfo() : undefined,
    ]);
    if (spec.project)
      add("project", true, `${spec.project} (${spec.snapshot ? "snapshot" : "read-only mount"})`);
    if (spec.backend === "docker") {
      if (spec.dockerfile) add("image", true, `built from ${spec.dockerfile}`);
      else if (spec.image) {
        if (imagePresent === undefined) {
          add("image", true, `${spec.image} will be checked on the selected node at launch`, true);
        } else if (imagePresent === null) {
          const optional = candidates.length > 0 || spec.manual === true;
          add(
            "image",
            optional,
            "Cannot inspect the local Docker image. Check Docker and retry.",
            optional,
          );
        } else {
          add(
            "image",
            true,
            imagePresent
              ? `${spec.image} (on this node)`
              : `${spec.image} not on this node; pulled at start`,
            !imagePresent,
          );
        }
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
    const pending = output === ctx.paths.data;
    const out = await diskCheck(
      "output",
      output,
      pending && ctx.paths.dataSource === "default"
        ? "Check available space before large downloads or evaluations"
        : undefined,
    );
    const { issue } = dataWriteTarget(ctx.paths, "runs");
    if (issue) Object.assign(out, { ok: false, warn: false, detail: issue });
    else if (pending) out.detail = `${ctx.paths.runs} (created on first run) · ${out.detail}`;
    checks.push(out);
    if (placement) checks.push(placement);
    else if (!blocked) add("placement", true, MANUAL_REASON);
    if (host) checks.push({ ...host.permissions, name: `docker permissions (${ctx.node})` });
  }
  if (blocked) add("placement", false, joinReasons(reasons));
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
  const state = await stateDiskCheck(ctx.paths, refresh);
  if (!state.ok) return blocked(state.detail);
  const dataIssue = dataDirectoryIssue(ctx.paths, "runs");
  if (dataIssue) return blocked(dataIssue);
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
  const ahead = run ? 0 : ctx.store.queuedCount("dispatch");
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
  const pending = candidates.length ? ctx.store.activeRemoteLeases() : [];
  for (const n of candidates) {
    const admission = (run && refusal(ctx, `${run.id}@${n.name}`)) ?? remoteAdmission(n, pending);
    if (typeof admission === "string") {
      waits.push([n.name, admission]);
      continue;
    }
    const { resources: r, leases } = admission;
    const a = fit(n.name, r, leases);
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
      detail: `resources fit on ${n.name}${low ? ` (its data disk has ${r.disk.freeGB} GB free)` : ""}; ${r.admission ? "checked again at start" : "worker startup limit not reported; checked by worker at start"}${queue}`,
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
  return infeasible(leaseRequest(spec), snapshot ?? (await ctx.hardware()), roleRequests(spec));
}
