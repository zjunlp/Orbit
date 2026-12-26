import { existsSync } from "node:fs";
import { cp } from "node:fs/promises";
import { join } from "node:path";
import { checkedDataTree, ensureDataTree, runDirs } from "../config/paths.ts";
import type { RoleAllocation } from "../contracts/index.ts";
import {
  isTerminal,
  leaseRequest,
  type RemoteSubmit,
  type Run,
  type RunEvent,
  RunSpec,
} from "../contracts/index.ts";
import { REFUSAL_TTL_MS } from "../executor/control.ts";
import { createWithId } from "../lib/creation.ts";
import { UserError } from "../lib/errors.ts";
import { nowIso } from "../lib/ids.ts";
import { verifyInputs } from "../lib/input-pins.ts";
import { holdDirectory } from "../lib/safe-fs.ts";
import { safeJoin } from "../records/index.ts";
import { requireStateDisk } from "../resources/disk.ts";
import { cachedBundle, treeHash } from "../workspace/bundle.ts";
import type { RunContext } from "./context.ts";
import {
  type DispatchResult,
  placementSpec,
  type RemoteNode,
  remoteExecutionBlocker,
} from "./placement.ts";
import { hostNetworkError } from "./preflight.ts";
import { initializeRun, insertRun } from "./submission.ts";

type Context = RunContext;

export function remoteNodes(ctx: Context): RemoteNode[] {
  return [...(ctx.remote?.nodes() ?? [])].sort((a, b) => a.name.localeCompare(b.name));
}

export function refusal(ctx: Context, key: string): string | null {
  const r = ctx.refused.get(key);
  if (r && r.until > Date.now()) return r.why;
  ctx.refused.delete(key);
  return null;
}

export function placeRemote(ctx: Context, run: Run, node: string, roles: RoleAllocation[]): Run {
  run.state = "starting";
  run.remote = true;
  run.node = node;
  run.reason = null;
  run.lease = {
    id: `lease-${run.id}`,
    runId: run.id,
    node,
    gpuIds: roles.flatMap((x) => x.gpuIds),
    roles,
    cpus: leaseRequest(run.spec).cpus,
    memGB: leaseRequest(run.spec).memGB,
    state: "active",
    createdAt: nowIso(),
    releasedAt: null,
  };
  ctx.store.tx(() => {
    ctx.store.putSync({
      runId: run.id,
      node,
      eventSeq: 0,
      confirmed: false,
      cancel: false,
      done: false,
    });
    ctx.save(
      run,
      "placed",
      `node ${node}${roles.length ? `, roles ${roles.map((x) => `${x.role}:${x.gpuIds.length}`).join(" ")}` : ""}`,
    );
    ctx.store.afterCommit(() => {
      if (ctx.stopped) return;
      const pending = ctx.store.getSync(run.id);
      if (!pending || pending.done || pending.confirmed || pending.node !== node) return;
      // Only this initial handoff can prove no submission has left the primary.
      if (pending.cancel) {
        ctx.requeueRemote(run.id, "cancelled before remote dispatch");
        return;
      }
      void dispatchRemote(ctx, run.id).catch((e) =>
        console.error(`orbit: dispatch ${run.id}:`, (e as Error).message),
      );
    });
  });
  return run;
}

export async function dispatchRemote(ctx: Context, id: string): Promise<void> {
  const run = ctx.mustGet(id);
  const remote = ctx.remote;
  const r: DispatchResult = remote
    ? await remote
        .dispatch({ ...run, spec: placementSpec(run) })
        .catch((e) => ({ ok: false, kind: "unknown", message: (e as Error).message }) as const)
    : { ok: false, kind: "unreachable", message: "cluster not running" };
  if (ctx.stopped) return;
  const sync = ctx.store.getSync(id);
  if (!sync || sync.done || sync.node !== run.node) return;
  if (r.ok) {
    ctx.store.putSync({ ...sync, confirmed: true });
    ctx.store.addEvent(id, "dispatched", `accepted by ${run.node}`);
    if (r.removed) ctx.loseRemote(id, `node ${run.node} was removed`);
    else if (sync.cancel) void remote?.cancel(run).catch(() => {});
    return;
  }
  if (r.kind === "unknown") {
    ctx.store.addEvent(id, "dispatch", `${r.message}; checking with ${run.node}`);
    return;
  }
  if (r.kind === "rejected")
    ctx.refused.set(`${id}@${run.node}`, {
      why: `refused: ${r.message}`,
      until: Date.now() + REFUSAL_TTL_MS,
    });
  ctx.requeueRemote(id, `${run.node}: ${r.message}`);
}

export function requeueRemote(ctx: Context, id: string, why: string): void {
  const run = ctx.mustGet(id);
  if (!run.remote || isTerminal(run.state)) return;
  const cancelled = ctx.store.getSync(id)?.cancel ?? false;
  run.remote = false;
  delete run.recordSync;
  run.node = ctx.node;
  run.lease = null;
  run.state = cancelled ? "cancelled" : "queued";
  run.reason = cancelled ? "cancelled" : why;
  if (cancelled) {
    run.endedAt = nowIso();
    run.cleanup = "done";
  }
  ctx.store.tx(() => {
    ctx.store.deleteSync(id);
    ctx.save(run, cancelled ? "cancelled" : "requeued", why);
  });
  void ctx.tick();
}

export function loseRemote(ctx: Context, id: string, why: string): void {
  const run = ctx.mustGet(id);
  if (!run.remote) return;
  const sync = ctx.store.getSync(id);
  const lost = !isTerminal(run.state);
  const unconfirmed = run.cleanup !== "done";
  const changed = lost || (unconfirmed && run.cleanup !== "failed");
  if (lost) {
    run.state = "lost";
    run.reason = why;
    run.endedAt = nowIso();
  }
  if (unconfirmed) run.cleanup = "failed";
  ctx.store.tx(() => {
    // Losing contact is not evidence of removal. A returning worker can still confirm cleanup.
    if (sync) ctx.store.putSync({ ...sync, done: unconfirmed ? false : sync.done });
    if (changed) ctx.save(run, lost ? "lost" : "cleanup", why);
  });
  if (changed) void ctx.tick();
}

export function applyRemote(
  ctx: Context,
  id: string,
  remote: Run,
  events: RunEvent[],
  trajectoryAtRead?: Run["trajectory"],
): Run {
  const run = ctx.mustGet(id);
  const sync = ctx.store.getSync(id);
  // Requeued or already synchronized: ignore a late worker response.
  if (!run.remote || !sync || sync.done) return run;
  const queuedThere = remote.state === "queued";
  const lost = run.state === "lost";
  if (!lost) {
    run.state = queuedThere ? "starting" : remote.state;
    run.reason = queuedThere ? `queued on ${run.node}: ${remote.reason ?? ""}` : remote.reason;
    run.exitCode = remote.exitCode;
    run.startedAt = remote.startedAt;
    run.endedAt = remote.endedAt;
  }
  run.image = remote.image ?? run.image;
  run.imageId = remote.imageId ?? run.imageId;
  run.containerId = remote.containerId;
  const cleaned = isTerminal(remote.state) && remote.cleanup === "done";
  run.cleanup = lost && !cleaned ? "failed" : remote.cleanup;
  run.stopRequested = sync.cancel ? "cancel" : (remote.stopRequested ?? run.stopRequested);
  run.after = remote.after;
  run.phases = remote.phases;
  run.usage = remote.usage;
  run.transcript = remote.transcript;
  run.feedback = remote.feedback;
  // A direct trajectory read or rebuild can publish newer metadata while a page is in flight.
  if (
    trajectoryAtRead === undefined ||
    JSON.stringify(trajectoryAtRead) === JSON.stringify(run.trajectory)
  ) {
    run.trajectory = remote.trajectory;
    run.tokens = remote.tokens;
  }
  // The worker's local node name may differ from its SSH alias on the primary.
  const lease = remote.lease ? { ...remote.lease, node: run.node } : run.lease;
  if (lease)
    run.lease = cleaned
      ? { ...lease, state: "released", releasedAt: lease.releasedAt ?? remote.endedAt ?? nowIso() }
      : { ...lease, state: "active", releasedAt: null };
  const fresh = events.filter((e) => e.seq > (sync?.eventSeq ?? 0));
  const saved = ctx.store.tx(() => {
    ctx.store.putRun(run);
    const out: RunEvent[] = [];
    for (const e of fresh) {
      const event = ctx.store.addEvent(id, e.kind, e.message, e.at);
      // Local samplers also record history without publishing a Run change per sample.
      if (event.kind !== "resource_sample") out.push(event);
    }
    ctx.store.putSync({
      ...sync,
      confirmed: true,
      eventSeq: fresh.at(-1)?.seq ?? sync.eventSeq,
      cancel: sync.cancel && !isTerminal(remote.state),
    });
    return out;
  });
  if (saved.length === 0) ctx.changed(run);
  for (const event of saved) ctx.changed(run, event);
  if (isTerminal(run.state)) void ctx.tick();
  return run;
}

export function submitRemote(ctx: Context, input: RemoteSubmit): Promise<Run> {
  // A retried submission while the first is still being received joins it.
  const pending = ctx.receiving.get(input.id);
  if (pending) return pending;
  const p = receiveRemote(ctx, input).finally(() => ctx.receiving.delete(input.id));
  ctx.receiving.set(input.id, p);
  return p;
}

export async function receiveRemote(ctx: Context, input: RemoteSubmit): Promise<Run> {
  const existing = ctx.store.getRun(input.id);
  if (existing) {
    if (existing.origin !== input.origin)
      throw new UserError(`run ${input.id} already exists on ${ctx.node}`);
    return existing;
  }
  const spec = RunSpec.parse(input.spec);
  const blocker = remoteExecutionBlocker(spec, Boolean(ctx.staticChains));
  if (blocker) throw new UserError(blocker);
  await requireStateDisk(ctx.paths);
  if (spec.project && !input.workspace)
    throw new UserError("a project run needs its code snapshot");
  const bundle = (hash: string) => {
    checkedDataTree(ctx.paths, "runs");
    const dir = cachedBundle(ctx.paths.bundles, hash);
    if (!dir) throw new UserError(`bundle ${hash.slice(0, 12)} not uploaded`);
    return dir;
  };
  spec.resources.node = ctx.node;
  if (input.inputBundle || spec.solveInputs) {
    if (!input.inputBundle || !spec.solveInputs)
      throw new UserError("missing solve input bundle or digest");
    const path = bundle(input.inputBundle);
    spec.solveInputs = { path, digest: spec.solveInputs.digest };
    spec.inputPins = [spec.solveInputs];
    await verifyInputs(spec.inputPins);
    checkedDataTree(ctx.paths, "runs");
    for (const [index, mount] of spec.mounts.entries()) {
      const file = join(path, String(index));
      if (mount.mode !== "ro" || mount.source !== `/inputs/${index}` || !existsSync(file))
        throw new UserError("invalid staged solve mount");
      mount.source = file;
    }
  } else if (spec.mounts.some((m) => m.source)) {
    throw new UserError("host path mounts are not portable");
  }
  delete spec.manual;
  delete spec.agent;
  if (input.dockerfile) {
    const df = safeJoin(bundle(input.dockerfile.bundle), input.dockerfile.path);
    if (!df || !existsSync(df)) throw new UserError("dockerfile missing from its bundle");
    spec.dockerfile = df;
  }
  if (input.agentBundle) spec.agentBundle = bundle(input.agentBundle);
  if (spec.auth && ctx.deps.auth?.get(spec.auth)?.profile.hostNetwork) spec.hostNetwork = true;
  if (spec.hostNetwork) {
    const err = hostNetworkError(spec);
    if (err) throw new UserError(err);
  }
  const checked = RunSpec.safeParse(spec);
  if (!checked.success) throw new UserError(checked.error.issues[0]?.message ?? "invalid run spec");
  const workspace = input.workspace ? bundle(input.workspace) : null;
  const why = await ctx.localBlocker(checked.data);
  if (why) throw new UserError(why);
  // A Dockerfile and its workspace may share a tree. Solve inputs have their own pin check.
  for (const hash of new Set([input.dockerfile?.bundle, input.agentBundle, input.workspace])) {
    if (!hash) continue;
    const dir = bundle(hash);
    using scope = new DisposableStack();
    const verify = holdDirectory(scope, dir);
    const actual = await treeHash(dir);
    checkedDataTree(ctx.paths, "runs");
    verify();
    if (actual !== hash)
      throw new UserError(`cached code bundle ${hash.slice(0, 12)} has changed on the worker`);
  }

  return createWithId(
    ensureDataTree(ctx.paths, "runs"),
    async (id, keep, reserved) => {
      const dirs = runDirs(ctx.paths, id);
      const log = initializeRun(dirs);
      // Asynchronously: a large snapshot must not stall heartbeats and other requests.
      if (workspace)
        await cp(workspace, dirs.workspace, { recursive: true, verbatimSymlinks: true });
      const run: Run = {
        id: input.id,
        spec: checked.data,
        state: "queued",
        reason: null,
        exitCode: null,
        node: ctx.node,
        image: spec.image ?? null,
        containerId: null,
        lease: null,
        code: input.code,
        proc: null,
        cleanup: "pending",
        checkpoint: null,
        remote: false,
        origin: input.origin,
        imageId: null,
        note: "",
        folder: "",
        usage: null,
        trajectory: null,
        tokens: null,
        services: [],
        after: null,
        phases: [],
        stopRequested: null,
        sizeBytes: null,
        createdAt: nowIso(),
        startedAt: null,
        endedAt: null,
      };
      await requireStateDisk(ctx.paths);
      ctx.store.tx(() =>
        insertRun(ctx, run, keep, { root: reserved, log }, `from ${input.origin}`),
      );
      void ctx.tick();
      return run;
    },
    input.id,
  );
}
