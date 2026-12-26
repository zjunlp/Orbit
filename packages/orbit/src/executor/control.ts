// Helpers shared by the execution backends: names, stop intents, how a run ended, the run's
// secrets on the host and the GPUs of its own container.
import { checkedRecordDirectory } from "../config/paths.ts";
import type { Run, RunSpec, RunState } from "../contracts/index.ts";
import { RegistryError } from "../lib/private-json.ts";
import {
  appendLog,
  type ContainerStatus,
  containersWithLabel,
  inspectContainer,
  type LogFollower,
  stopContainer,
} from "./docker.ts";
import type { ExecutionHost } from "./host.ts";
import { LABEL_PARENT } from "./layout.ts";

export const containerName = (runId: string) => `orbit-${runId}`;

type DockerOwner = Pick<ExecutionHost, "store" | "homeLabel">;

/** New launches must save the main container ID before requesting a start. */
export function beforeContainerStart(ctx: DockerOwner, run: Run): boolean {
  return (
    !run.containerId &&
    !run.startedAt &&
    run.exitCode === null &&
    !!ctx.store.eventsPage(run.id, { kind: "docker_prepare", limit: 1 }).length
  );
}

/** Only a lease with the preparation marker can prove a Docker request was never issued. */
export function beforeDockerRequest(
  ctx: DockerOwner,
  run: Run,
  kind: "network_start" | "container_start",
): boolean {
  return (
    !(kind === "network_start" && run.services.length) &&
    beforeContainerStart(ctx, run) &&
    !ctx.store.eventsPage(run.id, { kind, limit: 1 }).length
  );
}

/** Resolve a lost create reply by name only after checking ownership. Act on the immutable ID. */
export async function inspectRunContainer(
  ctx: DockerOwner,
  run: Run,
): Promise<ContainerStatus | null> {
  if (run.containerId) return inspectContainer(run.containerId);
  if (beforeDockerRequest(ctx, run, "container_start")) return null;
  const st = await inspectContainer(containerName(run.id));
  if (!st || st.owner?.home !== ctx.homeLabel || st.owner?.run !== run.id) return null;
  if (st.owner.attempt !== undefined) {
    const start = ctx.store.eventsPage(run.id, { kind: "container_start", limit: 1 })[0];
    return start && st.owner.attempt === String(start.seq) ? st : null;
  }
  // Older releases only labelled the home and Run. Do not adopt an earlier use of the name.
  if (ctx.store.eventsPage(run.id, { kind: "docker_prepare", limit: 1 }).length) return null;
  return Date.parse(st.createdAt ?? "") >= Date.parse(run.lease?.createdAt ?? run.createdAt)
    ? st
    : null;
}

/** Old images could carry the opposite ownership label into a main or service container. */
export async function childContainers(
  ctx: Pick<ExecutionHost, "store" | "homeLabel" | "stopped">,
  parent: Run,
): Promise<string[] | null> {
  const ids = await containersWithLabel(
    LABEL_PARENT,
    parent.id,
    ctx.homeLabel,
    async (id, owner) => {
      if (ctx.stopped) return null;
      const other = ctx.store.getRun(owner);
      const recorded = parent.services.some((s) => s.containerId === id);
      if (!other) return ctx.store.hasActiveLeaseFor(owner) ? null : true;
      if (other.remote || other.spec.backend !== "docker") return true;
      if (other.containerId === id) return recorded ? null : false;
      if (recorded || other.containerId) return true;
      const main = await inspectRunContainer(ctx, other).catch(() => undefined);
      if (main === undefined) return null;
      return main?.id !== id;
    },
  );
  return ctx.stopped ? null : ids;
}

/** Per-run networks: for services, or for an after phase that has network when the run has none. */
export const usesRunNetworks = (s: RunSpec) =>
  s.services.length > 0 || (s.after?.network === true && !s.network);

export interface Control {
  timeout?: NodeJS.Timeout;
  setupTimeout?: NodeJS.Timeout;
  cancel?: "cancel" | "timeout";
  /** Withdraw this Run from its current image command. */
  stopImage?: () => void;
  /** A failure found by Orbit while the container runs (it is stopped, then collected). */
  fail?: string;
  logs?: Set<LogFollower>;
  /** Let startup and checkpoint creation finish before the next daemon inspects their resources. */
  creating?: Promise<unknown>;
}

export async function trackCreation<T>(ctl: Control, request: Promise<T>): Promise<T> {
  ctl.creating = request;
  try {
    return await request;
  } finally {
    delete ctl.creating;
  }
}

/** A Docker command may already be running when the database rejects its identity. */
export async function saveContainerStart(
  ctx: ExecutionHost,
  run: Run,
  id: string,
  kind: "service" | "started",
  message: string,
): Promise<void> {
  try {
    ctx.save(run, kind, message);
  } catch (error) {
    if (ctx.stopped) return;
    if (error instanceof AggregateError) {
      const saved = ctx.mustGet(run.id);
      if (
        kind === "started"
          ? saved.containerId === id && saved.state === "running"
          : saved.services.some((s) => s.containerId === id)
      ) {
        console.error(
          `orbit: run ${run.id}: container start was saved but a change listener failed`,
        );
        return;
      }
    }
    // A service can stop before the main command starts. For the main command, record failure
    // before removal: an unrecorded stop could look like a normal exit after a restart.
    if (kind === "service") await stopContainer(id).catch(() => {});
    throw error;
  }
}

/** Final state and reason from the exit code and what Orbit requested. */
export function outcome(
  run: Run,
  ctl: Control,
  code: number | null,
  reason: string | null,
): [RunState, number | null, string | null] {
  if (ctl.fail) return ["failed", code, ctl.fail];
  if (ctl.cancel === "cancel") return ["cancelled", code, "cancelled"];
  if (ctl.cancel === "timeout") return ["failed", code, `timeout after ${run.spec.timeoutMin} min`];
  return [code === 0 ? "succeeded" : "failed", code, reason];
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A private registry can fail while handling another error. Never echo the unfiltered cause. */
export function safeReason(ctx: Pick<ExecutionHost, "redactor">, run: Run, reason: string): string {
  try {
    return ctx.redactor(run).apply(reason);
  } catch (error) {
    if (!(error instanceof RegistryError)) throw error;
    return "Details withheld because credential redaction was unavailable";
  }
}

export const LOG_DRAIN_TIMEOUT_MS = 15_000;
const LOG_STOP_TIMEOUT_MS = 2_000;

export function appendRunLog(ctx: ExecutionHost, id: string, text: string): void {
  if (ctx.stopped) return;
  try {
    checkedRecordDirectory(ctx.paths, "runs", id);
    if (appendLog(ctx.dirs(id).log, text)) return;
  } catch {}
  ctx.store.addEvent(id, "log", "cannot append to the Run log; output may be incomplete");
}

export function trackLogs(control: Control, follower: LogFollower): LogFollower {
  control.logs ??= new Set();
  const active = control.logs;
  active.add(follower);
  void follower.done.then(() => active.delete(follower));
  return follower;
}

async function waitForLogs(logs: LogFollower, ms: number) {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms);
  });
  try {
    return await Promise.race([logs.done, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function interrupt(logs: LogFollower) {
  logs.stop();
  await waitForLogs(logs, LOG_STOP_TIMEOUT_MS);
}

export async function drainLogs(logs: LogFollower): Promise<boolean> {
  const complete = await waitForLogs(logs, LOG_DRAIN_TIMEOUT_MS);
  if (complete !== undefined) return complete;
  await interrupt(logs);
  return false;
}

export async function stopLogFollowers(control: Control): Promise<void> {
  if (control.logs?.size) await Promise.all([...control.logs].map(interrupt));
}

export const STOP_GRACE_MS = 10_000;

export const PROC_POLL_MS = 2000;

export const REFUSAL_TTL_MS = 10 * 60_000;

export const DOCKER_RETRY_MS = 5000;

/** Node fires overflowing delays almost immediately. Keep the active timer cancellable at each step. */
export function armDeadline(
  ctl: Control,
  key: "timeout" | "setupTimeout",
  id: string,
  deadline: number,
  expire: () => void,
): void {
  const maxDelay = 2_147_483_647;
  let reported = false;
  const schedule = (delay: number) => {
    const timer = setTimeout(
      () => {
        if (ctl[key] !== timer) return;
        if (delay > maxDelay) return schedule(deadline - Date.now());
        try {
          expire();
        } catch {
          if (ctl[key] !== timer) return;
          if (!reported)
            console.error(`orbit: could not apply deadline for ${id}. Check storage. Will retry.`);
          reported = true;
          schedule(DOCKER_RETRY_MS);
        }
      },
      Math.min(maxDelay, Math.max(0, Math.ceil(delay))),
    ).unref();
    ctl[key] = timer;
  };
  schedule(deadline - Date.now());
}

/** Directory names too generic to name an image after (the task directory is used instead). */
export const GENERIC_DIRS = new Set([
  "environment",
  "tests",
  "docker",
  "env",
  "verifier",
  "solution",
]);

export function passEnv(
  ctx: Pick<ExecutionHost, "paths" | "store">,
  run: Run,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of run.spec.passEnv) {
    const v = process.env[k];
    if (v !== undefined) out[k] = v;
    else ctx.store.addEvent(run.id, "env", `${k} is not set in the daemon environment`);
  }
  return out;
}

/**
 * GPUs of the run's own container: its `main` role on leases written by role, else the whole lease
 * (a single-container run, or a lease from before roles existed).
 */
export function mainGpus(run: Run): string[] {
  const roles = run.lease?.roles ?? [];
  const main = roles.find((x) => x.role === "main");
  return main ? main.gpuIds : (run.lease?.gpuIds ?? []);
}
