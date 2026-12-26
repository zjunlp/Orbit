import { basename, dirname, join } from "node:path";
import { checkedRecordDirectory, type RunDirs } from "../../config/paths.ts";
import type { Run, ServiceSpec } from "../../contracts/index.ts";
import { appendRunLog, type Control, GENERIC_DIRS, trackCreation } from "../control.ts";
import * as docker from "../docker.ts";
import type { ExecutionHost } from "../host.ts";
import { checkPreparing, PreparationCancelled } from "./phases.ts";

type ImageResult = string | number;
type ImageCommand = {
  owner: string;
  controller: AbortController;
  result: Promise<ImageResult>;
  users: Set<Control>;
};

const builds = new WeakMap<ExecutionHost, Map<string, ImageCommand>>();

function startCommand(
  owner: string,
  start: (signal: AbortSignal) => Promise<ImageResult>,
): ImageCommand {
  const controller = new AbortController();
  return { owner, controller, result: start(controller.signal), users: new Set() };
}

/** The owner must retain its workspace, log and staging until the CLI closes. */
async function waitForCommand(ctl: Control, command: ImageCommand, owner: boolean) {
  const leave = Promise.withResolvers<never>();
  command.users.add(ctl);
  ctl.stopImage = () => {
    delete ctl.stopImage;
    command.users.delete(ctl);
    if (!command.users.size) command.controller.abort();
    if (!owner) leave.reject(new PreparationCancelled("cancelled before start"));
  };
  try {
    return await (owner
      ? trackCreation(ctl, command.result)
      : Promise.race([command.result, leave.promise]));
  } finally {
    command.users.delete(ctl);
    delete ctl.stopImage;
  }
}

function projectName(run: Run, context: string, service?: ServiceSpec): string {
  const dir = basename(context);
  if (service) return `${dir}-${service.name}`;
  if (run.spec.project) return basename(run.spec.project);
  return GENERIC_DIRS.has(dir) ? `${basename(dirname(context))}-${dir}` : dir;
}

/** Resolve once. Later mounts, service preparation and Agent setup may outlive the tag. */
export async function ensureImage(
  ctx: ExecutionHost,
  run: Run,
  dirs: RunDirs,
  ctl: Control,
  service?: ServiceSpec,
): Promise<{ image: string; imageId: string }> {
  const prefix = service ? `service ${service.name}: ` : "";
  const timeoutMs = docker.imageDeadlineMs();
  const timeout = (operation: string) =>
    new Error(
      `${prefix}docker ${operation} timed out after ${timeoutMs / 60_000} min (ORBIT_IMAGE_DEADLINE_MIN)`,
    );
  function begin(kind: "pull" | "build", message: string) {
    checkPreparing(ctx, ctl);
    if (service) ctx.store.addEvent(run.id, kind, prefix + message);
    else ctx.save(ctx.mustGet(run.id), kind, message);
    checkPreparing(ctx, ctl);
    checkedRecordDirectory(ctx.paths, "runs", run.id);
  }

  const image = service ? service.image : run.spec.image;
  if (image) {
    const local = await docker.imageId(image);
    if (local) return { image, imageId: local };
    begin("pull", `pulling ${image}`);
    const pull = startCommand(run.id, (signal) =>
      docker.pullImage(image, dirs.log, timeoutMs, signal),
    );
    const code = await waitForCommand(ctl, pull, true);
    checkPreparing(ctx, ctl);
    if (code === docker.IMAGE_TIMEOUT) throw timeout(`pull ${image}`);
    if (code !== 0) throw new Error(`${prefix}docker pull ${image} failed with exit code ${code}`);
    const imageId = await docker.imageId(image);
    if (!imageId) throw new Error(`${prefix}docker pull ${image} returned no local image ID`);
    return { image, imageId };
  }

  const recipe = service ? null : ctx.snapshotDockerfile(run, dirs.workspace);
  const df = recipe ? join(dirs.workspace, recipe) : (service ?? run.spec).dockerfile;
  if (!df) throw new Error(`${prefix}missing Dockerfile`);
  if (recipe) ctx.store.addEvent(run.id, "image", `building from the code snapshot (${recipe})`);
  const context = service?.context ?? dirname(df);
  const hostNetwork = !service && run.spec.hostNetwork;
  const { tag, cached, unchanged } = await docker.planBuild(
    df,
    context,
    projectName(run, context, service),
    { source: service ? undefined : run.spec.dockerfile, hostNetwork },
  );
  checkPreparing(ctx, ctl);
  if (cached) {
    ctx.store.addEvent(run.id, "image", `${prefix}reusing ${tag}`);
    return { image: tag, imageId: cached };
  }
  let active = builds.get(ctx);
  if (!active) {
    active = new Map();
    builds.set(ctx, active);
  }
  const pending = unchanged && active.get(tag);
  let result: ImageResult;
  if (pending && !pending.controller.signal.aborted) {
    const message = `${prefix}waiting for ${tag} (build log in Run ${pending.owner})`;
    ctx.store.addEvent(run.id, "image", message);
    appendRunLog(ctx, run.id, `[orbit] ${message}\n`);
    checkPreparing(ctx, ctl);
    result = await waitForCommand(ctl, pending, false);
    checkPreparing(ctx, ctl);
    if (typeof result === "string") {
      const valid = await unchanged();
      checkPreparing(ctx, ctl);
      if (!valid)
        throw new Error(`${prefix}Docker build context changed while waiting. Retry the Run.`);
    }
  } else {
    begin("build", `building ${tag}`);
    appendRunLog(ctx, run.id, `[orbit] ${prefix}docker build -f ${df} ${context} for ${tag}\n`);
    const build = startCommand(run.id, (signal) =>
      docker.buildImage(df, context, tag, dirs.log, { unchanged, hostNetwork, timeoutMs, signal }),
    );
    if (unchanged) active.set(tag, build);
    try {
      result = await waitForCommand(ctl, build, true);
    } finally {
      if (active.get(tag) === build) active.delete(tag);
    }
  }
  checkPreparing(ctx, ctl);
  if (result === docker.IMAGE_TIMEOUT) throw timeout("build");
  if (typeof result === "number")
    throw new Error(`${prefix}docker build failed with exit code ${result}`);
  appendRunLog(ctx, run.id, `[orbit] ${prefix}build done\n`);
  return { image: tag, imageId: result };
}
