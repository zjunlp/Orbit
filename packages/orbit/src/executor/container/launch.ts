import { createHash } from "node:crypto";
import { appendFileSync, existsSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import type { RunDirs } from "../../config/paths.ts";
import type { Run } from "../../contracts/index.ts";
import { nowIso } from "../../lib/ids.ts";
import { verifyInputs } from "../../lib/input-pins.ts";
import { pathDigest } from "../../lib/path-digest.ts";
import {
  type Control,
  containerName,
  envFile,
  GENERIC_DIRS,
  mainGpus,
  passEnv,
  usesRunNetworks,
} from "../control.ts";
import * as docker from "../docker.ts";
import type { ExecutionHost } from "../host.ts";
import { containerPath, LABEL_HOME, LABEL_RUN } from "../layout.ts";
import {
  AGENT_SETUP_BUDGET,
  AGENT_SETUP_DONE,
  AGENT_SETUP_FAILED,
  AGENT_SETUP_FILE,
  agentSetupBudgetSec,
  withAgentSetup,
} from "./agent-setup.ts";
import {
  checkWatching,
  keepsContainer,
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
  const previous = recovered ? new Set(ctx.store.events(id).map((e) => e.kind)) : undefined;
  const record = (kind: string, message: string, value: string | undefined) => {
    const ms = Date.parse(value ?? "");
    if (ms > 0 && !previous?.has(kind))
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

export async function launch(ctx: Context, id: string): Promise<void> {
  const ctl: Control = {};
  ctx.active.set(id, ctl);
  let run = ctx.mustGet(id);
  const dirs = ctx.dirs(id);
  const secrets = envFile(ctx, id);
  try {
    const image = await ensureImage(ctx, run, dirs);
    const imageId = await docker.imageId(image);
    ctx.store.addEvent(id, "image_ready", "execution image prepared");
    run = ctx.mustGet(id);
    await verifyInputs(run.spec.inputPins);
    if (ctl.cancel)
      return void (await ctx.finalize(run, "cancelled", null, "cancelled before start"));
    const spec = containerSpec(ctx, run, dirs, image);
    ctx.store.addEvent(id, "mounts_ready", "inputs checked and main mount specifications prepared");
    if (run.spec.checkpoint) {
      const volumes = (await docker.imageVolumes(image)).filter(
        (p) => !spec.mounts.some((m) => m.target === p),
      );
      if (volumes.length)
        throw new Error(`checkpoints do not support image volumes: ${volumes.join(", ")}`);
    }
    if (keepsContainer(run.spec)) writePhaseScript(join(dirs.orbit, "phases"));
    if (usesRunNetworks(run.spec)) {
      // Before the run's container: a failure here is the environment's, not the method's.
      ctx.store.addEvent(id, "network_start", "preparing networks, volumes and services");
      await startServices(ctx, id, dirs, ctl);
      if (ctl.cancel)
        return void (await ctx.finalize(
          ctx.mustGet(id),
          "cancelled",
          null,
          "cancelled before start",
        ));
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
      if (h.pathDirs.length) {
        const imagePath = h.env.PATH ?? run.spec.env.PATH ?? (await docker.imagePath(image));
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
    if (Object.keys(secretEnv).length > 0) {
      writeFileSync(secrets, docker.envFileText(secretEnv), { mode: 0o600 });
      spec.envFile = secrets;
    }
    ctx.store.addEvent(id, "container_start", "creating and starting the Docker container");
    const containerId = await docker
      .startContainer(spec)
      .finally(() => rmSync(secrets, { force: true }));
    checkWatching(ctx);
    run = ctx.mustGet(id);
    run.image = image;
    run.imageId = imageId;
    run.containerId = containerId;
    run.state = "running";
    run.startedAt = nowIso();
    ctx.save(run, "started", `container ${containerId.slice(0, 12)}`);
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
      appendFileSync(dirs.log, `[orbit] ${ctl.fail}\n`);
      void docker.stopContainer(containerId);
    } else ctx.armTimeout(run);
    await watch(ctx, id, containerId, false);
  } catch (e) {
    if (e instanceof WatchStopped) return;
    const msg = (e as Error).message;
    appendFileSync(dirs.log, `\n[orbit] ${ctx.redactor(run).apply(msg)}\n`);
    await ctx.finalize(ctx.mustGet(id), "failed", null, msg);
  } finally {
    ctx.active.delete(id);
  }
}

export async function ensureImage(ctx: Context, run: Run, dirs: RunDirs): Promise<string> {
  const image = run.spec.image;
  if (image) {
    // Pulled here, without the time limit of `docker run`, with progress in the run log.
    if (await docker.imageExists(image)) return image;
    ctx.save(run, "pull", `pulling ${image}`);
    const code = await docker.pullImage(image, dirs.log, docker.imageDeadlineMs());
    if (code === docker.IMAGE_TIMEOUT)
      throw new Error(
        `docker pull ${image} made no progress within ${docker.imageDeadlineMs() / 60_000} min and was stopped (ORBIT_IMAGE_DEADLINE_MIN)`,
      );
    if (code !== 0) throw new Error(`docker pull ${image} failed with exit code ${code}`);
    return image;
  }
  const df = buildFile(ctx, run, dirs);
  if (df !== run.spec.dockerfile)
    ctx.store.addEvent(
      run.id,
      "image",
      `building from the code snapshot (${relative(dirs.workspace, df)})`,
    );
  const dir = basename(dirname(df));
  const name = run.spec.project
    ? basename(run.spec.project)
    : GENERIC_DIRS.has(dir)
      ? `${basename(dirname(dirname(df)))}-${dir}`
      : dir;
  const tag = bundleTag(ctx, df, name) ?? docker.dockerfileTag(df, dirname(df), name);
  if (await docker.imageExists(tag)) {
    ctx.store.addEvent(run.id, "image", `reusing ${tag}`);
    return tag;
  }
  ctx.save(run, "build", `building ${tag}`);
  appendFileSync(dirs.log, `[orbit] docker build -f ${df} -t ${tag}\n`);
  const code = await docker.buildImage(df, dirname(df), tag, dirs.log, {
    hostNetwork: run.spec.hostNetwork,
    timeoutMs: docker.imageDeadlineMs(),
  });
  if (code === docker.IMAGE_TIMEOUT)
    throw new Error(
      `docker build made no progress within ${docker.imageDeadlineMs() / 60_000} min and was stopped (ORBIT_IMAGE_DEADLINE_MIN)`,
    );
  if (code !== 0) throw new Error(`docker build failed with exit code ${code}`);
  appendFileSync(dirs.log, "[orbit] build done\n");
  return tag;
}

export function buildFile(_ctx: Context, run: Run, dirs: RunDirs): string {
  const df = run.spec.dockerfile as string;
  if (!run.code) return df;
  // The repository root is a real path; the Dockerfile may have been given through a symlink.
  const rel = relative(run.code.repo, realOr(df));
  if (rel.startsWith("..") || isAbsolute(rel)) return df;
  const inSnapshot = join(dirs.workspace, rel);
  return existsSync(inSnapshot) ? inSnapshot : df;
}

export function bundleTag(ctx: Context, df: string, name: string): string | null {
  const rel = df.startsWith(`${ctx.paths.bundles}/`)
    ? df.slice(ctx.paths.bundles.length + 1)
    : null;
  if (!rel) return null;
  const hash = createHash("sha256").update(rel).digest("hex").slice(0, 12);
  const repo =
    name
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^[^a-z0-9]+/, "") || "run";
  return `orbit-local/${repo}:b${hash}`;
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
    labels: { [LABEL_RUN]: run.id, [LABEL_HOME]: ctx.homeLabel },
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

export const realOr = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};
