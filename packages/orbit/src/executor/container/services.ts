import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { checkedRecordDirectory, type RunDirs } from "../../config/paths.ts";
import { isTerminal, type Run, type ServiceSpec, serviceOrder } from "../../contracts/index.ts";
import type { Redactor } from "../../lib/redact.ts";
import { realDirs } from "../../lib/safe-fs.ts";
import { safeJoin } from "../../records/index.ts";
import {
  type Control,
  childContainers,
  containerName,
  drainLogs,
  mainGpus,
  saveContainerStart,
  sleep,
  trackCreation,
  trackLogs,
} from "../control.ts";
import * as docker from "../docker.ts";
import type { ExecutionHost } from "../host.ts";
import { LABEL_ATTEMPT, LABEL_HOME, LABEL_PARENT, LABEL_RUN } from "../layout.ts";
import { ensureImage } from "./images.ts";
import {
  checkPreparing,
  checkWatching,
  copyCollected,
  PreparationCancelled,
  WatchStopped,
} from "./phases.ts";

type Context = ExecutionHost;

export function networkNames(
  _ctx: Context,
  run: Run,
): { short: string; name: string; internal: boolean }[] {
  const declared = run.spec.networks.some((n) => n.name === "default")
    ? run.spec.networks
    : [{ name: "default", internal: !run.spec.network }, ...run.spec.networks];
  return declared.map((n) => ({
    short: n.name,
    name: `orbit-${run.id}-${n.name}`,
    internal: n.internal,
  }));
}

export async function startServices(
  ctx: Context,
  id: string,
  dirs: RunDirs,
  ctl: Control,
  attempt: number,
): Promise<void> {
  let run = ctx.mustGet(id);
  const images = new Map<string, string>();
  for (const s of run.spec.services) {
    checkWatching(ctx);
    if (ctl.cancel) return;
    try {
      const { imageId } = await ensureImage(ctx, run, dirs, ctl, s);
      images.set(s.name, imageId);
    } catch (e) {
      if (ctl.cancel) return;
      throw e;
    }
  }
  const labels = { [LABEL_PARENT]: id, [LABEL_HOME]: ctx.homeLabel };
  for (const v of run.spec.volumes) {
    checkWatching(ctx);
    if (ctl.cancel) return;
    const err = await trackCreation(
      ctl,
      docker.createVolume(volumeName(id, v), {
        ...labels,
        [LABEL_ATTEMPT]: String(attempt),
      }),
    );
    if (err) throw new Error(`volume ${v}: ${err}`);
  }
  for (const n of networkNames(ctx, run)) {
    checkWatching(ctx);
    if (ctl.cancel) return;
    const err = await trackCreation(ctl, docker.createNetwork(n.name, n.internal, labels));
    if (err) throw new Error(`network ${n.short}: ${err}`);
  }
  for (const s of serviceOrder(run.spec.services) ?? []) {
    checkWatching(ctx);
    if (ctl.cancel) return;
    await waitServices(ctx, id, s.dependsOn, ctl);
    checkWatching(ctx);
    if (ctl.cancel) return;
    if (run.spec.hooks.some((h) => h.service === s.name)) {
      const phaseDir = join(dirs.orbit, "phases", "services", s.name);
      mkdirSync(phaseDir, { recursive: true });
      chmodSync(phaseDir, 0o777);
    }
    const spec = serviceContainer(ctx, run, s, images.get(s.name) as string);
    let containerId: string;
    try {
      containerId = await trackCreation(
        ctl,
        docker.startContainer(spec, () => checkPreparing(ctx, ctl)),
      );
    } catch (e) {
      if (e instanceof PreparationCancelled || e instanceof WatchStopped) throw e;
      throw new Error(`service ${s.name}: ${(e as Error).message}`);
    }
    checkWatching(ctx);
    run = ctx.mustGet(id);
    run.services.push({ name: s.name, containerId, failure: null });
    await saveContainerStart(
      ctx,
      run,
      containerId,
      "service",
      `${s.name} started (${containerId.slice(0, 12)})`,
    );
  }
  checkWatching(ctx);
  await waitServices(ctx, id, run.spec.dependsOn, ctl);
}

// Docker can report Running=true in both states, even with a previous healthy probe.
function interrupted(status?: string) {
  return status === "paused" || status === "restarting";
}

export async function waitServices(
  ctx: Context,
  id: string,
  names: string[],
  ctl: Control,
): Promise<void> {
  for (const name of names) {
    const s = ctx.mustGet(id).spec.services.find((x) => x.name === name) as ServiceSpec;
    const containerId = ctx.mustGet(id).services.find((x) => x.name === name)?.containerId;
    if (!containerId) throw new Error(`service ${name} was not started`);
    // Docker gives up on its own after start period + retries × interval; the cap is a fallback.
    const h = s.healthcheck;
    const capMs = h
      ? (h.startPeriodSec + (h.retries + 1) * (h.intervalSec + h.timeoutSec)) * 1000 + 60_000
      : 60_000;
    const deadline = Date.now() + capMs;
    for (;;) {
      checkWatching(ctx);
      if (ctl.cancel) return;
      const st = await docker.inspectContainer(containerId);
      checkWatching(ctx);
      if (st && interrupted(st.status)) {
        if (Date.now() >= deadline) throw new Error(`service ${name} is still ${st.status}`);
        await sleep(1000);
        continue;
      }
      if (!st?.running) {
        const why = st
          ? `exited with code ${st.exitCode}${st.oomKilled ? " (out of memory)" : ""}`
          : "is gone";
        throw new Error(`service ${name} ${why}`);
      }
      if (!h || st.health === "healthy") break;
      if (st.health === "unhealthy") throw new Error(`service ${name} is unhealthy`);
      if (Date.now() > deadline) throw new Error(`service ${name} did not become healthy`);
      await sleep(1000);
    }
    ctx.store.addEvent(id, "service", `${name} ${h ? "healthy" : "running"}`);
  }
}

export function serviceContainer(
  ctx: Context,
  run: Run,
  s: ServiceSpec,
  image: string,
): docker.ContainerSpec {
  const nets = networkNames(ctx, run);
  return {
    name: `${containerName(run.id)}-${s.name}`,
    image,
    command: s.command ?? [],
    ...(s.entrypoint ? { entrypoint: s.entrypoint } : {}),
    labels: { [LABEL_PARENT]: run.id, [LABEL_HOME]: ctx.homeLabel, [LABEL_RUN]: "" },
    gpuIds: serviceGpus(run, s),
    devices: s.role
      ? (run.lease?.roles.find((r) => r.role === s.role)?.devices.flatMap((d) => d.paths) ?? [])
      : [],
    gpuMode: ctx.gpuMode,
    cpus: s.cpus ?? null,
    memGB: s.memGB ?? null,
    mounts: [
      ...s.binds.map((b) => ({ source: b.source, target: b.target, mode: b.mode })),
      ...(run.spec.hooks.some((h) => h.service === s.name)
        ? [
            {
              source: join(ctx.dirs(run.id).orbit, "phases", "services", s.name),
              target: `/tmp/orbit-${run.id}-phases`,
              mode: "rw" as const,
            },
          ]
        : []),
    ],
    volumes: s.volumes.map((v) => ({
      name: volumeName(run.id, v.volume),
      target: v.target,
      mode: v.mode,
    })),
    env: s.env,
    workdir: s.workdir ?? null,
    network: s.noNetwork ? "none" : "bridge",
    ...(s.noNetwork
      ? {}
      : {
          networks: nets
            .filter((n) => s.networks.includes(n.short))
            .map((n) => ({ name: n.name, aliases: [s.name] })),
        }),
    ...(s.restart ? { restart: s.restart } : {}),
    ...(s.hostPid ? { hostPid: true } : {}),
    ...(s.hostCgroup ? { hostCgroup: true } : {}),
    user: null,
    init: s.init,
    shm: false,
    ...(s.shmGB ? { shmGB: s.shmGB } : {}),
    ...(s.healthcheck ? { healthcheck: s.healthcheck } : {}),
    readOnly: s.readOnly,
    tmpfs: s.tmpfs,
    capAdd: s.capAdd,
    capDrop: s.capDrop,
    securityOpt: s.securityOpt,
    ...(s.pidsLimit ? { pidsLimit: s.pidsLimit } : {}),
  };
}

/** A service's GPUs: its role's, or (with `gpusOf`) another role's, seen without leasing more. */
export function serviceGpus(run: Run, s: Pick<ServiceSpec, "role" | "gpusOf">): string[] {
  const of = s.role ?? s.gpusOf;
  if (!of) return [];
  if (of === "main" && !s.role) return mainGpus(run);
  return run.lease?.roles.find((x) => x.role === of)?.gpuIds ?? [];
}

export async function stopServices(ctx: Context, id: string, redactor: Redactor): Promise<void> {
  checkWatching(ctx);
  const initial = ctx.mustGet(id);
  if (initial.services.length === 0) return;
  const base = join(ctx.dirs(id).output, "services");
  const order = (serviceOrder(initial.spec.services) ?? initial.spec.services).slice().reverse();
  const stopErrors: string[] = [];
  for (const spec of order) {
    const containerId = initial.services.find((s) => s.name === spec.name)?.containerId;
    if (!containerId) continue;
    // An inspect or stop can outlive a user edit, a cancellation or this service instance.
    const current = () => {
      checkWatching(ctx);
      const run = ctx.mustGet(id);
      const svc = run.services.find((s) => s.name === spec.name && s.containerId === containerId);
      if (!svc || isTerminal(run.state))
        throw new WatchStopped(`service ${spec.name} is no longer active on this Run`);
      return { run, svc };
    };
    let { run, svc } = current();
    if (svc.stopState !== "done") {
      try {
        const st = await docker.inspectContainer(containerId);
        ({ run, svc } = current());
        if (svc.stopState === "done") continue;
        if (!svc.stopState) {
          if (!st) svc.failure = "container disappeared";
          else if (interrupted(st.status)) svc.failure = st.status;
          else if (!st.running && (st.exitCode !== 0 || st.oomKilled))
            svc.failure = `exited with code ${st.exitCode}${st.oomKilled ? " (out of memory)" : ""}`;
          else if (st.health === "unhealthy") svc.failure = "unhealthy";
        }
        svc.stopState = "running";
        ctx.save(run, "service", `${svc.name}: stopping`);
        checkWatching(ctx);
        await docker.stopContainer(containerId);
        current();
        const stopped = await docker.inspectContainer(containerId);
        if (stopped?.running) throw new Error("container did not stop");
        ({ run, svc } = current());
        svc.stopState = "done";
        delete svc.stopReason;
        ctx.save(run, "service", `${svc.name}: stopped`);
      } catch (e) {
        if (e instanceof WatchStopped) throw e;
        ({ run, svc } = current());
        // A listener can fail after the stop was committed. Still collect the service's evidence.
        if (svc.stopState !== "done") {
          svc.stopState = "failed";
          svc.stopReason = (e as Error).message;
          stopErrors.push(`${svc.name}: ${svc.stopReason}`);
          ctx.save(run, "service", `${svc.name}: stop failed (${svc.stopReason})`);
        }
      }
    }
    const dir = join(base, svc.name);
    checkWatching(ctx);
    checkedRecordDirectory(ctx.paths, "runs", id, "orbit", "output", "services", svc.name);
    realDirs(ctx.dirs(id).output, dir);
    const logs = trackLogs(
      ctx.control(id),
      docker.followLogs(containerId, join(dir, "log"), redactor, 0),
    );
    const complete = await drainLogs(logs);
    checkWatching(ctx);
    if (!complete) ctx.store.addEvent(id, "log", `${svc.name}: log collection incomplete`);
    const missing: string[] = [];
    for (const p of spec.collect) {
      const dest = safeJoin(dir, `.${p}`);
      const err = dest
        ? await copyCollected(containerId, p, dest, ctx.dirs(id).output)
        : "path leaves the output directory";
      checkWatching(ctx);
      if (err) missing.push(`${p} (${err})`);
    }
    const what = `${svc.name}: ${svc.failure ? `failed during the run (${svc.failure}); ` : ""}${spec.collect.length - missing.length}/${spec.collect.length} collected`;
    ctx.store.addEvent(
      id,
      "service",
      `${what}${missing.length ? `; missing ${missing.join("; ")}` : ""}`,
    );
  }
  if (stopErrors.length) throw new Error(stopErrors.join("; "));
}

export async function cleanupServices(
  ctx: Pick<Context, "store" | "homeLabel" | "stopped">,
  run: Run,
): Promise<boolean> {
  const children = await childContainers(ctx, run);
  if (children === null) return false;
  const removed = await Promise.all(children.map((c) => docker.removeContainer(c)));
  if (!removed.every(Boolean)) return false;
  const nets = await docker.networksWithLabel(LABEL_PARENT, run.id, ctx.homeLabel);
  if (nets === null) return false;
  const gone = await Promise.all(nets.map((n) => docker.removeNetwork(n)));
  // Volumes go last: the run's own container (removed before this) may still have used them.
  const attempt =
    run.spec.backend === "docker" &&
    ctx.store.eventsPage(run.id, { kind: "docker_prepare", limit: 1 }).length
      ? ctx.store.eventsPage(run.id, { kind: "network_start", limit: 1 })[0]?.seq
      : undefined;
  const vols =
    attempt !== undefined && !run.spec.volumes.length
      ? []
      : await docker.volumesWithLabel(
          LABEL_PARENT,
          run.id,
          ctx.homeLabel,
          attempt === undefined ? undefined : String(attempt),
        );
  if (vols === null) return false;
  const volsGone = await Promise.all(vols.map((v) => docker.removeVolume(v)));
  if (ctx.stopped || !gone.every(Boolean) || !volsGone.every(Boolean)) return false;
  if (children.length + nets.length + vols.length > 0)
    ctx.store.addEvent(
      run.id,
      "cleanup",
      `removed ${children.length} service container(s), ${nets.length} network(s) and ${vols.length} volume(s)`,
    );
  return true;
}

/** Docker name of a run's volume. */
export const volumeName = (runId: string, volume: string) => `orbit-${runId}-${volume}`;
