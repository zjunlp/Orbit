import { realpathSync, rmSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import type { RunDirs } from "../../config/paths.ts";
import type { Run } from "../../contracts/index.ts";
import { nowIso } from "../../lib/ids.ts";
import { verifyInputs } from "../../lib/input-pins.ts";
import { pathDigest } from "../../lib/path-digest.ts";
import {
  appendRunLog,
  type Control,
  containerName,
  mainGpus,
  passEnv,
  safeReason,
  saveContainerStart,
  trackCreation,
  usesRunNetworks,
} from "../control.ts";
import * as docker from "../docker.ts";
import type { ExecutionHost } from "../host.ts";
import { containerPath, LABEL_ATTEMPT, LABEL_HOME, LABEL_PARENT, LABEL_RUN } from "../layout.ts";
import {
  AGENT_SETUP_BUDGET,
  AGENT_SETUP_DONE,
  AGENT_SETUP_FAILED,
  AGENT_SETUP_FILE,
  agentSetupBudgetSec,
  withAgentSetup,
} from "./agent-setup.ts";
import { ensureImage } from "./images.ts";
import {
  checkPreparing,
  checkWatching,
  keepsContainer,
  PreparationCancelled,
  runCommand,
  stopMain,
  WatchStopped,
  writePhaseScript,
} from "./phases.ts";
import { networkNames, startServices, volumeName } from "./services.ts";
import { watch } from "./watch.ts";

type Context = ExecutionHost;

/** Reuse Docker's own timestamps. Recovery may re-inspect after either event was saved. */
export function recordContainerTimes(
  ctx: Context,
  id: string,
  status: docker.ContainerStatus,
  recovered: boolean,
): void {
  const record = (kind: string, message: string, value: string | undefined) => {
    const ms = Date.parse(value ?? "");
    if (ms > 0 && (!recovered || !ctx.store.eventsPage(id, { kind, limit: 1 }).length))
      ctx.store.addEvent(id, kind, message, new Date(ms).toISOString());
  };
  record("container_created", "Docker container created", status.createdAt);
  record("container_running", "Docker container started", status.startedAt);
}

function inspectMounts(run: Run) {
  const changed: string[] = [];
  const mounts = run.spec.mounts.map((m) => {
    if (!m.digest || !m.source) return m;
    try {
      // Bind the checked root even if the original symlink moves during launch preparation.
      const source = realpathSync(m.source);
      if (pathDigest(source).digest === m.digest) return { ...m, source };
    } catch {
      // A missing or unreadable source also fails the pin.
    }
    changed.push(m.target);
    return m;
  });
  return { changed, mounts };
}

/** Targets of digest-pinned mounts whose source no longer has the pinned content. */
export function changedMounts(run: Run): string[] {
  return inspectMounts(run).changed;
}

export async function launch(ctx: Context, initial: Run, ctl: Control): Promise<void> {
  const { id } = initial;
  let run = initial;
  try {
    checkPreparing(ctx, ctl);
    const dirs = ctx.dirs(id);
    const { image, imageId } = await ensureImage(ctx, run, dirs, ctl).finally(() =>
      checkPreparing(ctx, ctl),
    );
    ctx.store.addEvent(id, "image_ready", "execution image prepared");
    run = ctx.mustGet(id);
    await verifyInputs(run.spec.inputPins);
    checkPreparing(ctx, ctl);
    const spec = containerSpec(ctx, run, dirs, imageId);
    ctx.store.addEvent(id, "mounts_ready", "inputs checked and main mount specifications prepared");
    if (run.spec.checkpoint) {
      const volumes = (await docker.imageVolumes(imageId)).filter(
        (p) => !spec.mounts.some((m) => m.target === p),
      );
      checkPreparing(ctx, ctl);
      if (volumes.length)
        throw new Error(`checkpoints do not support image volumes: ${volumes.join(", ")}`);
    }
    if (keepsContainer(run.spec)) writePhaseScript(join(dirs.orbit, "phases"));
    if (usesRunNetworks(run.spec)) {
      // Before the run's container: a failure here is the environment's, not the method's.
      const attempt = ctx.store.addEvent(
        id,
        "network_start",
        "preparing networks, volumes and services",
      );
      await startServices(ctx, id, dirs, ctl, attempt.seq);
      checkPreparing(ctx, ctl);
      run = ctx.mustGet(id);
      spec.networks = networkNames(ctx, run)
        .filter((n) => run.spec.runNetworks.includes(n.short))
        .map((n) => ({ name: n.name, aliases: ["main"] }));
      ctx.store.addEvent(id, "network_ready", "networks, volumes and services prepared");
    }
    const secretEnv = passEnv(ctx, run);
    if (run.spec.auth) {
      ctx.store.addEvent(id, "agent_prepare", "preparing Agent on host");
      const h = await ctx.prepareAgent(run, dirs);
      checkPreparing(ctx, ctl);
      if (h.pathDirs.length) {
        const imagePath = h.env.PATH ?? run.spec.env.PATH ?? (await docker.imagePath(imageId));
        checkPreparing(ctx, ctl);
        h.env.PATH = containerPath(h.pathDirs, imagePath);
      }
      if (h.setup) {
        // An Agent that installs inside the run: the install script runs before the command, and a
        // failure is recorded as the environment's (see `AGENT_INSTALL_FAILED`), not the method's.
        // A checkpoint may carry the previous setup result in the restored Agent home.
        rmSync(join(dirs.agent, AGENT_SETUP_DONE), { force: true });
        rmSync(join(dirs.agent, AGENT_SETUP_FAILED), { force: true });
        writeFileSync(join(dirs.agent, AGENT_SETUP_FILE), `${h.setup}\n`, { mode: 0o700 });
        writeFileSync(join(dirs.root, AGENT_SETUP_BUDGET), String(agentSetupBudgetSec()));
        spec.command = withAgentSetup(spec.command);
        ctx.store.addEvent(run.id, "harness", "installing the Agent CLI inside the container");
      }
      spec.mounts.push(...h.mounts);
      Object.assign(spec.env, h.env);
      Object.assign(secretEnv, h.secretEnv);
      ctx.store.addEvent(id, "agent_ready", "host Agent preparation complete");
    }
    checkPreparing(ctx, ctl);
    const attempt = ctx.store.addEvent(
      id,
      "container_start",
      "creating and starting the Docker container",
    );
    spec.labels[LABEL_ATTEMPT] = String(attempt.seq);
    const containerId = await trackCreation(
      ctl,
      docker.withContainerEnv(ctx.paths, id, "main", secretEnv, (file) =>
        docker.startContainer(file ? { ...spec, envFile: file } : spec, (created) => {
          checkWatching(ctx);
          const current = ctx.mustGet(id);
          current.image = image;
          current.imageId = imageId;
          current.containerId = created;
          ctx.save(current);
          checkPreparing(ctx, ctl);
        }),
      ),
    );
    checkWatching(ctx);
    run = ctx.mustGet(id);
    run.image = image;
    run.imageId = imageId;
    run.containerId = containerId;
    run.state = "running";
    run.startedAt = nowIso();
    await saveContainerStart(
      ctx,
      run,
      containerId,
      "started",
      `container ${containerId.slice(0, 12)}`,
    );
    checkWatching(ctx);
    if (ctl.cancel)
      void (keepsContainer(run.spec)
        ? stopMain(ctx, containerId)
        : docker.stopContainer(containerId));

    const st = await docker.inspectContainer(containerId);
    checkWatching(ctx);
    if (st) recordContainerTimes(ctx, id, st, false);
    const want = [...mainGpus(run)].sort().join(",");
    const got = [...(st?.gpuIds ?? [])].sort().join(",");
    if (want !== got) {
      // Stop it, then collect logs and outputs as for any failure before the container goes.
      ctl.fail = `GPU mapping mismatch: leased [${want}] but container has [${got}]`;
      appendRunLog(ctx, id, `[orbit] ${ctl.fail}\n`);
      void docker.stopContainer(containerId);
    } else ctx.armTimeout(run);
    await watch(ctx, id, containerId, false);
  } catch (e) {
    if (ctx.stopped || e instanceof WatchStopped) return;
    const current = ctx.mustGet(id);
    if (e instanceof PreparationCancelled)
      return void (await ctx.finalize(current, "cancelled", null, e.message));
    const msg = (e as Error).message;
    appendRunLog(ctx, id, `\n[orbit] ${safeReason(ctx, run, msg)}\n`);
    if (current.state === "starting" && current.stopRequested === "cancel")
      await ctx.finalize(current, "cancelled", null, "cancelled during startup");
    else await ctx.finalize(current, "failed", null, msg);
  } finally {
    ctx.active.delete(id);
  }
}

export function containerSpec(
  ctx: Context,
  run: Run,
  dirs: RunDirs,
  image: string,
): docker.ContainerSpec {
  const s = run.spec;
  const mounts: docker.ContainerSpec["mounts"] = [
    { source: dirs.orbit, target: "/orbit", mode: "rw" },
  ];
  let workdir = "/orbit";
  if (run.code) {
    mounts.push({ source: dirs.workspace, target: "/workspace", mode: "rw" });
    workdir = join("/workspace", run.code.subdir);
  } else if (s.project) {
    mounts.push({ source: s.project, target: "/workspace", mode: "ro" });
    workdir = "/workspace";
  }
  const inputs = inspectMounts(run);
  if (inputs.changed.length)
    throw new Error(`mounted content changed since submission: ${inputs.changed.join(", ")}`);
  for (const m of inputs.mounts) {
    const source = m.source ?? ctx.datasetPath(m.dataset as string);
    if (!source) throw new Error(`dataset ${m.dataset} is not registered on ${ctx.node}`);
    mounts.push({ source, target: m.target, mode: m.mode });
  }
  const workdirOut = s.workdir === "image" ? null : (s.workdir ?? workdir);
  const volumes = s.volumeMounts.map((v) => ({
    name: volumeName(run.id, v.volume),
    target: v.target,
    mode: v.mode,
  }));
  const env: Record<string, string> = {
    ...s.env,
    ORBIT_RUN_ID: run.id,
    ORBIT_OUTPUT: "/orbit/output",
    ORBIT_METRICS: "/orbit/metrics.jsonl",
    ORBIT_RUN_CPUS: String(s.resources.cpus),
    ORBIT_RUN_MEM_GB: String(s.resources.memGB),
    ORBIT_RUN_GPUS: String(mainGpus(run).length),
    PYTHONUNBUFFERED: "1",
  };
  let user: string | null = null;
  if (!s.root) {
    const u = userInfo();
    user = `${u.uid}:${u.gid}`;
    env.HOME ??= "/tmp";
  }
  return {
    name: containerName(run.id),
    image,
    command: runCommand(s),
    ...(s.entrypoint ? { entrypoint: s.entrypoint } : {}),
    labels: { [LABEL_RUN]: run.id, [LABEL_HOME]: ctx.homeLabel, [LABEL_PARENT]: "" },
    gpuIds: mainGpus(run),
    devices: run.lease?.roles.find((r) => r.role === "main")?.devices.flatMap((d) => d.paths) ?? [],
    gpuMode: ctx.gpuMode,
    cpus: s.resources.cpus,
    memGB: s.resources.memGB,
    mounts,
    env,
    workdir: workdirOut,
    network: !s.network ? "none" : s.hostNetwork ? "host" : "bridge",
    user,
    ...(volumes.length ? { volumes } : {}),
    ...(s.pidsLimit ? { pidsLimit: s.pidsLimit } : {}),
    ...(s.shmGB ? { shmGB: s.shmGB } : {}),
  };
}
