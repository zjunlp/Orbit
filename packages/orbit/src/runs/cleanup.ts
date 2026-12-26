import { setImmediate } from "node:timers/promises";
import { checkedRecordDirectory, type recordRemoval } from "../config/paths.ts";
import { isTerminal, type Run, type RunState } from "../contracts/index.ts";
import { cleanupServices } from "../executor/container/services.ts";
import {
  beforeDockerRequest,
  inspectRunContainer,
  safeReason,
  usesRunNetworks,
} from "../executor/control.ts";
import * as docker from "../executor/docker.ts";
import { cleanupProcess, redactLog } from "../executor/process/backend.ts";
import { agentHomeDir, finishHarness } from "../harness/index.ts";
import { builtinRegistry } from "../harness/registry.ts";
import { StorageUnavailable } from "../lib/errors.ts";
import { nowIso } from "../lib/ids.ts";
import { RegistryError, registryVersion } from "../lib/private-json.ts";
import { directoryIdentity } from "../lib/safe-fs.ts";
import { captureFeedback, dirBytes } from "../records/index.ts";
import type { RunContext } from "./context.ts";

type Context = RunContext;
const QUEUED_CANCELLATION = "cancelled while queued";

export async function removeDir(
  dir: ReturnType<typeof recordRemoval>,
  run: Run,
  homeLabel: string,
): Promise<boolean> {
  try {
    await dir.remove();
    return true;
  } catch (error) {
    if (!dir.present()) return true;
    const cause = error instanceof StorageUnavailable ? error.cause : error;
    const code = (cause as NodeJS.ErrnoException | undefined)?.code;
    if (code !== "EACCES" && code !== "EPERM") return false;
  }
  const image = run.imageId ?? run.image ?? run.spec.image;
  if (!image || !(await docker.imageExists(image))) return false;
  if (!dir.present()) return true;
  if (!(await docker.emptyDirAsRoot(dir.path, image, homeLabel))) return false;
  await dir.remove();
  return true;
}

export async function finalize(
  ctx: Context,
  run: Run,
  state: RunState,
  exitCode: number | null,
  reason: string | null,
): Promise<Run> {
  if (ctx.stopped) return run;
  ctx.disarmTimeout(run.id);
  // Already ended (e.g. a later step of the same watcher threw): only retry its cleanup.
  const fresh = ctx.mustGet(run.id);
  if (isTerminal(fresh.state)) return finishCleanup(ctx, fresh);
  // Persist the outcome before cleanup. A broken profile must not undo an exit.
  const queuedCancellation = fresh.state === "queued" && state === "cancelled";
  fresh.state = state;
  fresh.exitCode = exitCode;
  fresh.reason = queuedCancellation
    ? QUEUED_CANCELLATION
    : reason === null
      ? null
      : safeReason(ctx, fresh, reason);
  fresh.endedAt = nowIso();
  // The final usage sample belongs to the execution snapshot; other fields may have changed.
  fresh.usage = run.usage ?? fresh.usage;
  ctx.save(fresh, state, fresh.reason ?? (exitCode !== null ? `exit code ${exitCode}` : state));
  const result = await finishCleanup(ctx, fresh);
  // Manual Runs never claimed queue capacity. Group stops notified the scheduler at commit.
  const excluded =
    queuedCancellation &&
    !fresh.lease &&
    (fresh.placement?.mode === "manual" || fresh.stopRequested === "cancel");
  if (!ctx.stopped && !excluded) void ctx.tick();
  return result;
}

async function finishCleanup(ctx: Context, run: Run): Promise<Run> {
  if (run.cleanup === "done") return run;
  await cleanup(ctx, run);
  return ctx.stopped ? run : ctx.mustGet(run.id);
}

function finishAuth(ctx: Context, run: Run, name: string, refresh: boolean): void {
  const dir = checkedRecordDirectory(ctx.paths, "runs", run.id, "orbit", "agent");
  try {
    const entry = ctx.deps.auth?.get(name);
    const agent = run.transcript?.agent ?? entry?.profile.harness;
    const def = agent ? (ctx.deps.agents ?? builtinRegistry()).get(agent) : null;
    if (run.transcript && (!def || agentHomeDir(def, ".") !== run.transcript.home))
      throw new RegistryError(ctx.paths.agents, "restore the Run's Agent definition for cleanup");
    // Never import an earlier Run's login into a profile that has since been replaced.
    const original =
      entry &&
      entry.profile.harness === agent &&
      entry.profile.updatedAt <= (run.startedAt ?? run.createdAt);
    const { refreshed } = finishHarness(refresh && original ? entry : null, dir, def);
    if (refreshed) {
      ctx.deps.auth?.updateSecret(name, refreshed);
      ctx.store.addEvent(run.id, "auth", `refreshed login saved to profile ${name}`);
    }
  } catch (error) {
    // Built-in credential files are known even when user definitions cannot be read.
    if (error instanceof RegistryError) finishHarness(null, dir);
    throw error;
  }
}

function version(file: string) {
  try {
    return registryVersion(file);
  } catch {
    return null; // Inaccessible. A repaired path or the ordinary retry limit wakes it.
  }
}

type RegistryBlock = { file: string; version: ReturnType<typeof version> };
type PrivateProblem = { message: string; registry?: RegistryBlock };

function privateProblem(error: unknown, fallback: string): PrivateProblem {
  if (!(error instanceof RegistryError)) return { message: fallback };
  return { message: error.message, registry: { file: error.file, version: version(error.file) } };
}

async function finishPrivate(ctx: Context, run: Run): Promise<PrivateProblem | null> {
  // A queued cancellation never prepared an Agent or started a log.
  if (run.state === "cancelled" && !run.lease && !run.startedAt && !run.transcript) return null;
  let problem: PrivateProblem | null = null;
  if (run.spec.backend === "process") {
    try {
      await redactLog(ctx, run);
    } catch (error) {
      problem = privateProblem(error, "process log redaction failed");
    }
  }
  const name = run.spec.auth;
  if (!name || ctx.stopped) return problem;
  try {
    finishAuth(ctx, run, name, !problem && run.cleanup === "pending");
  } catch (error) {
    problem ??= privateProblem(error, "Agent credential cleanup failed");
  }
  return problem;
}

// Queued cancellations have no watcher in ctx.active. Share the entire attempt until its
// confirmation is saved, including trajectory and feedback collection after the Docker scan.
const processCleanups = new WeakMap<Context, Map<string, Promise<void>>>();

// Delay only automatic retries of this Run. No successful resource check is ever reused.
const MAX_RETRY_MS = 15_000;
type Delay = { since: number; ms: number; registry?: RegistryBlock };
const delayed = new WeakMap<Context, Map<string, Delay>>();

function defer(ctx: Context, id: string, registry?: RegistryBlock) {
  let waits = delayed.get(ctx);
  if (!waits) {
    waits = new Map();
    delayed.set(ctx, waits);
  }
  const previous = waits.get(id);
  // One immediate retry for transient resource errors, then 3, 6, 12 and 15 seconds.
  const next = previous && !previous.registry ? Math.max(previous.ms * 2, 3000) : 0;
  const ms = registry ? MAX_RETRY_MS : Math.min(next, MAX_RETRY_MS);
  waits.set(id, { since: performance.now(), ms, registry });
}

/** An explicit reconciliation can wake blocked Runs even during a background cleanup pass. */
export function wakeRetries(ctx: Context): boolean {
  const waits = delayed.get(ctx);
  if (!waits?.size) return false;
  waits.clear();
  return true;
}

export function cleanup(ctx: Context, run: Run): Promise<void> {
  if (ctx.stopped) return Promise.resolve();
  if (run.spec.backend !== "process") return cleanupRun(ctx, run);
  let attempts = processCleanups.get(ctx);
  if (!attempts) {
    attempts = new Map();
    processCleanups.set(ctx, attempts);
  }
  const current = attempts.get(run.id);
  if (current) return current;
  const task = cleanupRun(ctx, run).finally(() => attempts.delete(run.id));
  attempts.set(run.id, task);
  return task;
}

/** Launch requires a committed lease. Old or inconsistent records still take the full cleanup path. */
function neverLaunched(ctx: Context, run: Run): boolean {
  return (
    run.state === "cancelled" &&
    run.reason === QUEUED_CANCELLATION &&
    !run.remote &&
    !run.lease &&
    !run.startedAt &&
    !run.containerId &&
    !run.proc &&
    !run.transcript &&
    !run.services.length &&
    !run.phases.length &&
    !run.after &&
    !ctx.store.hasActiveLeaseFor(run.id)
  );
}

async function removeDockerResources(ctx: Context, run: Run): Promise<boolean> {
  let id = run.containerId;
  if (!id) {
    const container = await inspectRunContainer(ctx, run).catch(() => undefined);
    if (container === undefined || ctx.stopped) return false;
    id = container?.id ?? null;
  }
  if (id && !(await docker.removeContainer(id))) return false;
  return (
    !usesRunNetworks(run.spec) ||
    beforeDockerRequest(ctx, run, "network_start") ||
    cleanupServices(ctx, run)
  );
}

async function cleanupRun(ctx: Context, run: Run): Promise<void> {
  // On repeated resource removal failures avoid reprocessing a large process log every tick.
  let problem = run.cleanup === "pending" ? await finishPrivate(ctx, run) : null;
  if (ctx.stopped) return;
  const envCleared = docker.clearContainerEnv(ctx.paths, run);
  const removed =
    neverLaunched(ctx, run) ||
    (run.spec.backend === "process"
      ? await cleanupProcess(ctx, run)
      : await removeDockerResources(ctx, run));
  if (ctx.stopped) return;
  if (run.cleanup === "failed" && removed && envCleared) problem = await finishPrivate(ctx, run);
  if (ctx.stopped) return;
  let fresh = ctx.store.getRun(run.id);
  if (!fresh || fresh.cleanup === "done") return;
  if (!removed || !envCleared || problem) {
    defer(ctx, run.id, removed && envCleared ? problem?.registry : undefined);
    if (fresh.cleanup !== "failed") {
      fresh.cleanup = "failed";
      ctx.save(
        fresh,
        "cleanup",
        problem
          ? `${problem.message}; private cleanup will retry before lease release`
          : !envCleared
            ? "temporary environment cleanup failed; lease kept until it succeeds"
            : run.spec.backend === "process"
              ? "process or child Docker resources still present; lease kept until they are gone"
              : "container removal failed; lease kept until it succeeds",
      );
    }
    return;
  }
  await ctx.trajectory(run.id, true).catch(() => null);
  const feedback = run.spec.feedbackFile
    ? await captureFeedback(ctx.dirs(run.id).output, run.spec.feedbackFile).catch(() => null)
    : undefined;
  if (ctx.stopped) return;
  fresh = ctx.store.getRun(run.id);
  if (!fresh || fresh.cleanup === "done") return;
  if (feedback !== undefined) fresh.feedback = feedback;
  fresh.cleanup = "done";
  const lease = fresh.lease;
  ctx.store.tx(() => {
    if (lease && lease.state === "active") {
      lease.state = "released";
      lease.releasedAt = nowIso();
      ctx.store.putLease(lease);
    }
    const what =
      run.spec.backend === "process"
        ? "process and child Docker resources gone"
        : "container removed";
    ctx.save(fresh, "cleanup", lease ? `${what}, lease released` : "done");
  });
  delayed.get(ctx)?.delete(run.id);
  scheduleMeasurement(ctx, fresh);
}

const measurementWarnings = new WeakSet<Context>();
const measurements = new WeakMap<Context, Map<string, symbol>>();

function measurementOwners(ctx: Context) {
  let active = measurements.get(ctx);
  if (!active) {
    active = new Map();
    measurements.set(ctx, active);
  }
  return active;
}

export function scheduleMeasurement(ctx: Context, run: Run): void {
  if (!ctx.stopped) void measure(ctx, run).catch(() => warnMeasurement(ctx));
}

/** A post-cleanup write supersedes any scan that started before it. */
export function changingRunFiles(ctx: Context, id: string) {
  const run = ctx.mustGet(id);
  if (run.cleanup !== "done" || run.remote) return;
  if (run.sizeBytes !== null) {
    run.sizeBytes = null;
    ctx.save(run);
  }
  const active = measurementOwners(ctx);
  const write = Symbol();
  active.set(id, write);
  return {
    [Symbol.dispose]() {
      if (active.get(id) !== write) return;
      active.delete(id);
      scheduleMeasurement(ctx, run);
    },
  };
}

function warnMeasurement(ctx: Context) {
  if (ctx.stopped || measurementWarnings.has(ctx)) return;
  measurementWarnings.add(ctx);
  console.error(
    "orbit: could not measure or save Run sizes. Check storage and permissions. Missing sizes retry on restart.",
  );
}

async function measure(
  ctx: Context,
  { id, createdAt }: Pick<Run, "id" | "createdAt">,
): Promise<void> {
  const active = measurementOwners(ctx);
  if (active.has(id)) return;
  const root = checkedRecordDirectory(ctx.paths, "runs", id);
  const identity = directoryIdentity(root);
  if (!identity) return;
  const scan = Symbol();
  active.set(id, scan);
  let bytes: number | null;
  try {
    bytes = await dirBytes(root);
    if (active.get(id) !== scan) return;
  } catch (error) {
    // Deletion commits before removing the files. A scan that lost the race needs no retry.
    if (ctx.stopped || active.get(id) !== scan || ctx.store.getRun(id)?.createdAt !== createdAt)
      return;
    throw error;
  } finally {
    if (active.get(id) === scan) active.delete(id);
  }
  if (bytes === null || ctx.stopped) return;
  if (directoryIdentity(checkedRecordDirectory(ctx.paths, "runs", id)) !== identity) return;
  const run = ctx.store.getRun(id);
  if (
    !run ||
    run.createdAt !== createdAt ||
    (run.remote && run.recordSync !== "complete") ||
    run.cleanup !== "done" ||
    run.sizeBytes === bytes
  )
    return;
  run.sizeBytes = bytes;
  ctx.save(run);
  measurementWarnings.delete(ctx);
}

export async function measureMissing(ctx: Context): Promise<void> {
  try {
    await setImmediate();
    if (ctx.stopped) return;
    for (const page of ctx.store.unmeasuredRunPages()) {
      for (const run of page) {
        if (ctx.stopped) return;
        try {
          await measure(ctx, run);
        } catch (error) {
          if (!(error instanceof StorageUnavailable)) throw error;
          warnMeasurement(ctx);
        }
      }
      await setImmediate();
      if (ctx.stopped) return;
    }
  } catch {
    warnMeasurement(ctx);
  }
}

export async function retryCleanup(ctx: Context): Promise<void> {
  // Recover pending process Runs together. Retry failures individually so a broken image
  // inspection from another Run cannot keep its neighbours' leases indefinitely.
  const pending = ctx.store.pendingCleanup();
  if (!pending.length) {
    delayed.delete(ctx);
    return;
  }
  const waits = delayed.get(ctx);
  const versions = new Map<string, ReturnType<typeof version>>();
  const canGroup = (run?: Run) => run?.spec.backend === "process" && run.cleanup === "pending";
  const retry = async ({ id, cleanup: status }: Run) => {
    if (ctx.active.has(id) || processCleanups.get(ctx)?.has(id)) return;
    const wait = waits?.get(id);
    if (wait && status === "failed" && performance.now() - wait.since < wait.ms) {
      if (!wait.registry) return;
      const { file } = wait.registry;
      // Many Runs can be waiting for the same file. Check its metadata once per pass.
      if (!versions.has(file)) versions.set(file, version(file));
      if (versions.get(file) === wait.registry.version) return;
    }
    const current = ctx.store.getRun(id);
    if (current && !current.remote && current.cleanup === status && isTerminal(current.state))
      await cleanup(ctx, current);
  };
  let failure: PromiseRejectedResult | undefined;
  for (let i = 0; i < pending.length && !ctx.stopped; ) {
    const start = i++;
    if (canGroup(pending[start])) while (i - start < 4 && canGroup(pending[i])) i++;
    const results = await Promise.allSettled(pending.slice(start, i).map(retry));
    failure ??= results.find((result) => result.status === "rejected");
  }
  if (failure) throw failure.reason;
}
