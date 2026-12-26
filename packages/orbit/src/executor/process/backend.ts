import { randomUUID } from "node:crypto";
import {
  createWriteStream,
  lstatSync,
  mkdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { checkedRecordDirectory, type RunDirs, recordRemoval } from "../../config/paths.ts";
import type { Run } from "../../contracts/index.ts";
import { which } from "../../lib/exec.ts";
import { nowIso } from "../../lib/ids.ts";
import { verifyInputs } from "../../lib/input-pins.ts";
import { REDACTED } from "../../lib/redact.ts";
import { readPrivateRecord } from "../../lib/safe-fs.ts";
import { openRecordFile } from "../../records/index.ts";
import { cleanupServices } from "../container/services.ts";
import {
  type Control,
  childContainers,
  outcome,
  PROC_POLL_MS,
  passEnv,
  STOP_GRACE_MS,
  safeReason,
  sleep,
} from "../control.ts";
import * as docker from "../docker.ts";
import type { ExecutionHost } from "../host.ts";
import { AGENT_HOME } from "../layout.ts";
import { containerCgroups, startUsage, stopUsage } from "../sampling.ts";
import {
  dockerConfigDir,
  groupAlive,
  killGroup,
  procAlive,
  processEnv,
  procStart,
  readExitFile,
  spawnProcess,
  writeShim,
} from "./group.ts";
import type { ShimConfig } from "./shim.ts";

type Context = ExecutionHost;

/** `$ORBIT_AGENT_HANDOFF` of a process run with an Agent (design §4.4). */
export interface AgentHandoff {
  schema: "orbit.agent-handoff/1";
  /** Container path of the Agent home; `agentDir` is its host directory, kept with the run. */
  home: string;
  agentDir: string;
  version: string | null;
  mounts: { source: string; target: string; mode: "ro" | "rw" }[];
  env: Record<string, string>;
  /** Private `KEY=VALUE` file of the Agent's secrets, removed during cleanup. */
  envFile: string | null;
  pathDirs: string[];
}

const handoffFile = (dirs: RunDirs) => join(dirs.root, "agent.json");

function recordStart(ctx: Context, run: Run, pid: number, start: string): Run {
  const running: Run = { ...run, state: "running", proc: { pid, start }, startedAt: nowIso() };
  try {
    ctx.save(running, "started", `process ${pid}`);
    return running;
  } catch (error) {
    // An observer may have failed after the transaction committed.
    if (!(error instanceof AggregateError)) throw error;
    const saved = ctx.mustGet(run.id);
    if (
      saved.state !== "running" ||
      saved.proc?.pid !== pid ||
      saved.proc.start !== start ||
      saved.lease?.state !== "active"
    )
      throw error;
    console.error(`orbit: run ${run.id}: process start was saved but a change listener failed`);
    return saved;
  }
}

export async function launchProcess(
  ctx: Context,
  run: Run,
  dirs: RunDirs,
  ctl: Control,
): Promise<void> {
  const id = run.id;
  try {
    if (ctl.cancel || run.stopRequested)
      return void (await ctx.finalize(run, "cancelled", null, "cancelled before start"));
    const binDir = join(dirs.root, "bin");
    const home = join(dirs.root, "home");
    mkdirSync(binDir, { recursive: true });
    mkdirSync(home, { recursive: true });
    const gpuIds = run.lease?.gpuIds ?? [];
    const cfg: ShimConfig = {
      realDocker: which("docker") ?? "docker",
      dockerConfig: dockerConfigDir(),
      runId: id,
      homeLabel: ctx.homeLabel,
      gpuIds,
      gpuMode: ctx.gpuMode,
      hostNetwork: run.spec.hostNetwork,
      auth: null,
      compose: {
        dir: join(dirs.root, "compose"),
        cpus: run.spec.resources.cpus,
        memGB: run.spec.resources.memGB,
        sequential: run.spec.composeProjects === "sequential",
      },
    };
    if (run.spec.auth) ctx.store.addEvent(id, "agent_prepare", "preparing Agent on host");
    const h = run.spec.auth ? await ctx.prepareAgent(run, dirs) : null;
    if (h?.setup)
      throw new Error(
        "this Agent installs inside a container; process runs need an Agent mounted from the host",
      );
    // Finish the asynchronous checks before creating the process's private input.
    await verifyInputs(run.spec.inputPins);
    if (ctx.stopped) return;
    const current = ctx.mustGet(id);
    if (current.state !== "starting" || current.lease?.state !== "active") return;
    if (ctl.cancel || current.stopRequested)
      return void (await ctx.finalize(current, "cancelled", null, "cancelled before start"));
    if (h) {
      cfg.auth = {
        mounts: h.mounts,
        agentDir: dirs.agent,
        env: h.env,
        envFile: docker.writeProcessEnv(ctx.paths, id, h.secretEnv),
        pathDirs: h.pathDirs,
      };
      // A runner that starts the Agent itself (e.g. inside an upstream environment) reads what the
      // shim would inject: the same CLI, home, environment and credentials. No secret is in here.
      const handoff: AgentHandoff = {
        schema: "orbit.agent-handoff/1",
        home: AGENT_HOME,
        version: h.cli?.version ?? null,
        ...cfg.auth,
      };
      writeFileSync(handoffFile(dirs), `${JSON.stringify(handoff, null, 2)}\n`, { mode: 0o600 });
      ctx.store.addEvent(id, "agent_ready", "host Agent preparation complete");
    }
    writeShim(binDir, join(dirs.root, "shim.json"), ctx.shim as string[], cfg);
    const cwd =
      run.spec.cwd ??
      (run.code ? join(dirs.workspace, run.code.subdir) : (run.spec.project ?? dirs.root));
    const env = processEnv({
      binDir,
      home,
      exitFile: join(dirs.root, "exit-code"),
      extra: {
        ...run.spec.env,
        ...passEnv(ctx, run),
        ORBIT_RUN_ID: id,
        ORBIT_OUTPUT: dirs.output,
        ORBIT_METRICS: dirs.metrics,
        ORBIT_RUN_CPUS: String(run.spec.resources.cpus),
        ORBIT_RUN_MEM_GB: String(run.spec.resources.memGB),
        ORBIT_RUN_GPUS: String(gpuIds.length),
        PYTHONUNBUFFERED: "1",
        CUDA_VISIBLE_DEVICES: gpuIds.join(","),
        ...(run.spec.auth ? { ORBIT_AGENT_HANDOFF: handoffFile(dirs) } : {}),
      },
    });
    if (!docker.appendLog(dirs.log, `[orbit] process in ${cwd}\n`))
      throw new Error("cannot write process log");
    const child = spawnProcess({
      command: run.spec.command,
      cwd,
      env,
      log: dirs.log,
      waitForStart: true,
    });
    const exited = new Promise<number | null>((done, reject) => {
      child.once("error", reject);
      child.once("exit", (code, signal) =>
        done(code ?? (signal ? 128 + signalNumber(signal) : null)),
      );
    });
    try {
      const pid = child.pid;
      const start = pid ? procStart(pid) : null;
      if (!pid || !start || !child.stdin) throw new Error("cannot identify process before start");
      const running = recordStart(ctx, current, pid, start);
      ctl.cancel ??= running.stopRequested ?? undefined;
      if (!ctx.stopped && !ctl.cancel) {
        ctx.armTimeout(running);
        child.stdin.end("\n");
      } else child.stdin.end();
    } catch (error) {
      child.stdin?.destroy();
      await exited;
      throw error;
    }
    if (ctx.stopped) return void (await exited);
    await watchProcess(ctx, id, exited);
  } catch (e) {
    if (ctx.stopped) return;
    const msg = (e as Error).message;
    docker.appendLog(dirs.log, `\n[orbit] ${safeReason(ctx, run, msg)}\n`);
    await ctx.finalize(ctx.mustGet(id), "failed", null, msg);
  } finally {
    ctx.active.delete(id);
  }
}

export async function watchProcess(
  ctx: Context,
  id: string,
  exited: Promise<number | null> | null,
): Promise<void> {
  const dispose = startUsage(ctx, id, async () => {
    const r = ctx.mustGet(id);
    const children = (await childContainers(ctx, r)) ?? [];
    return {
      cgroups: await containerCgroups(ctx, children),
      group: r.proc ? { pgid: r.proc.pid, since: Number(r.proc.start) } : null,
      gpus: (r.lease?.gpuIds.length ?? 0) > 0,
    };
  });
  return waitForProcess(ctx, id, exited).finally(dispose);
}

async function waitForProcess(ctx: Context, id: string, exited: Promise<number | null> | null) {
  const ctl = ctx.control(id);
  let code: number | null = null;
  if (exited) code = await exited;
  else {
    for (;;) {
      const r = ctx.mustGet(id);
      if (!r.proc || !procAlive(r.proc)) break;
      await sleep(PROC_POLL_MS);
    }
  }
  ctx.disarmTimeout(id);
  if (exited) ctx.store.addEvent(id, "command", "main process exit observed");
  const run = ctx.mustGet(id);
  await stopUsage(ctx, run, false);
  code = readExitFile(join(ctx.dirs(id).root, "exit-code")) ?? code;
  const reason = code === 0 ? null : code === null ? "exit status unknown" : `exit code ${code}`;
  await ctx.finalize(run, ...outcome(run, ctl, code, reason));
}

export async function stopProcess(ctx: Context, run: Run): Promise<void> {
  const proc = run.proc;
  if (proc && procAlive(proc)) {
    killGroup(proc.pid, "SIGTERM");
    setTimeout(() => {
      if (groupAlive(proc)) killGroup(proc.pid, "SIGKILL");
    }, STOP_GRACE_MS).unref();
  }
  const children = await childContainers(ctx, run);
  await Promise.all((children ?? []).map((c) => docker.stopContainer(c)));
}

// Older process inputs contain one credential and no marker. Require both handoff records
// and a known secret before removing one. Never echo file contents or JSON parse errors.
function legacyInput(ctx: Context, run: Run, file: string, text: string): boolean {
  const value = /^[A-Za-z_][A-Za-z0-9_]*=([^\r\n]+)\n$/.exec(text)?.[1];
  if (!value || value === REDACTED) return false;
  const root = checkedRecordDirectory(ctx.paths, "runs", run.id);
  const handoff = JSON.parse(readPrivateRecord(join(root, "agent.json"))) as AgentHandoff;
  const shim = JSON.parse(readPrivateRecord(join(root, "shim.json"))) as ShimConfig;
  return (
    handoff.schema === "orbit.agent-handoff/1" &&
    handoff.envFile === file &&
    handoff.agentDir === ctx.dirs(run.id).agent &&
    shim.runId === run.id &&
    shim.homeLabel === ctx.homeLabel &&
    shim.auth?.envFile === file &&
    ctx.redactor(run).apply(value) === REDACTED
  );
}

function clearInput(ctx: Context, run: Run): boolean {
  try {
    if (docker.clearProcessEnv(ctx.paths, run, (file, text) => legacyInput(ctx, run, file, text)))
      return true;
  } catch {}
  if (run.cleanup === "pending" && !ctx.stopped)
    ctx.store.addEvent(
      run.id,
      "cleanup",
      "Could not verify or remove the process environment. Check ORBIT_HOME/tmp and restore the original directory or credentials before retrying.",
    );
  return false;
}

export async function cleanupProcess(ctx: Context, run: Run): Promise<boolean> {
  const proc = run.proc;
  if (proc && groupAlive(proc)) {
    killGroup(proc.pid, "SIGKILL");
    for (let i = 0; i < 20 && groupAlive(proc); i++) await sleep(250);
  }
  if (ctx.stopped || (proc && groupAlive(proc))) return false;
  const cleared = clearInput(ctx, run);
  const removed = await cleanupChildren(ctx, run);
  return cleared && removed;
}

async function cleanupChildren(ctx: Context, run: Run): Promise<boolean> {
  let queue = snapshotQueues.get(ctx);
  if (!queue) {
    queue = { checking: 0, scanning: false, groupWaitMs: MAX_GROUP_WAIT_MS, pending: new Map() };
    snapshotQueues.set(ctx, queue);
  }
  queue.checking++;
  try {
    if (!(await cleanupServices(ctx, run)) || ctx.stopped) return false;
  } finally {
    queue.checking--;
  }
  if (run.cleanup === "failed") {
    const images = await docker.snapshotImages([run.id], ctx.homeLabel);
    return removeSnapshots(ctx, run.id, images?.get(run.id) ?? null);
  }
  const pending = queue.pending.get(run.id) ?? Promise.withResolvers<boolean>();
  queue.pending.set(run.id, pending);
  if (!queue.scanning) {
    queue.scanning = true;
    const wait = Math.max(queue.checking ? 125 : 0, run.spec.group ? queue.groupWaitMs : 0);
    void drainSnapshots(ctx, queue, wait);
  }
  return pending.promise;
}

// Solve and Verify often finish a few hundred milliseconds apart. On small image stores,
// shrink the collection window to at most a tenth of the previous successful scan time.
const MAX_GROUP_WAIT_MS = 600;
interface SnapshotQueue {
  checking: number;
  scanning: boolean;
  groupWaitMs: number;
  pending: Map<string, PromiseWithResolvers<boolean>>;
}
const snapshotQueues = new WeakMap<Context, SnapshotQueue>();

// A filtered Docker image list still scans the local image store. Only share a scan between
// Runs whose processes and child resources were already gone when the scan started.
async function drainSnapshots(ctx: Context, queue: SnapshotQueue, waitMs: number) {
  if (waitMs) await delay(waitMs);
  while (queue.pending.size) {
    const batch = queue.pending;
    queue.pending = new Map();
    try {
      const start = performance.now();
      const images = ctx.stopped
        ? null
        : await docker.snapshotImages([...batch.keys()], ctx.homeLabel);
      if (images)
        queue.groupWaitMs = Math.min(
          MAX_GROUP_WAIT_MS,
          Math.floor((performance.now() - start) / 10),
        );
      for (const [id, result] of batch)
        result.resolve(removeSnapshots(ctx, id, images?.get(id) ?? null));
    } catch (error) {
      for (const result of batch.values()) result.reject(error);
    }
  }
  queue.scanning = false;
}

async function removeSnapshots(ctx: Context, runId: string, snapshots: string[] | null) {
  if (ctx.stopped || snapshots === null) return false;
  const removed = await Promise.all(snapshots.map((id) => docker.removeImage(id)));
  if (ctx.stopped) return false;
  if (snapshots.length && removed.every(Boolean))
    ctx.store.addEvent(runId, "cleanup", `removed ${snapshots.length} native snapshot image(s)`);
  return removed.every(Boolean);
}

export async function recoverProcess(ctx: Context, run: Run): Promise<void> {
  if (!run.proc) {
    if (run.stopRequested)
      await ctx.finalize(run, ...outcome(run, { cancel: run.stopRequested }, null, null));
    else await ctx.finalize(run, "lost", null, "process never started before daemon restart");
    return;
  }
  const alive = procAlive(run.proc);
  ctx.save(
    run,
    "recovered",
    alive ? "reattached to process after daemon restart" : "collected after daemon restart",
  );
  const ctl = ctx.control(run.id);
  ctl.cancel ??= run.stopRequested ?? undefined;
  if (alive) {
    if (ctl.cancel) void stopProcess(ctx, run);
    else ctx.armTimeout(run);
  }
  void watchProcess(ctx, run.id, null)
    .catch((e) => console.error(`orbit: run ${run.id}:`, (e as Error).message))
    .finally(() => ctx.active.delete(run.id));
}

export async function redactLog(ctx: Context, run: Run): Promise<void> {
  const r = ctx.redactor(run);
  if (r.empty) return;
  using scope = new DisposableStack();
  const root = recordRemoval(scope, ctx.paths, "runs", run.id);
  const log = ctx.dirs(run.id).log;
  const record = await openRecordFile(log, "log");
  if (!record) return;
  const { handle, source } = record;
  const tmp = `${log}.${randomUUID()}.redact`;
  try {
    if (source.nlink !== 1n) throw new Error("process log has other links");
    await pipeline(
      handle.createReadStream(),
      r.stream(),
      createWriteStream(tmp, { flags: "wx", mode: 0o600 }),
    );
    if (!root.present()) throw new Error("process log directory disappeared");
    const current = lstatSync(log, { bigint: true });
    if (
      current.dev !== source.dev ||
      current.ino !== source.ino ||
      current.ctimeNs !== source.ctimeNs
    )
      throw new Error("process log changed during redaction");
    renameSync(tmp, log);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST" && root.present())
      rmSync(tmp, { force: true });
    throw error;
  } finally {
    await handle.close();
  }
}

export function signalNumber(signal: NodeJS.Signals): number {
  return (
    ({ SIGHUP: 1, SIGINT: 2, SIGKILL: 9, SIGTERM: 15 } as Record<string, number>)[signal] ?? 15
  );
}
