import {
  appendFileSync,
  createReadStream,
  createWriteStream,
  mkdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import type { RunDirs } from "../../config/paths.ts";
import type { Run } from "../../contracts/index.ts";
import { which } from "../../lib/exec.ts";
import { nowIso } from "../../lib/ids.ts";
import { verifyInputs } from "../../lib/input-pins.ts";
import { cleanupServices } from "../container/services.ts";
import {
  type Control,
  envFile,
  outcome,
  PROC_POLL_MS,
  passEnv,
  STOP_GRACE_MS,
  sleep,
} from "../control.ts";
import * as docker from "../docker.ts";
import type { ExecutionHost } from "../host.ts";
import { AGENT_HOME, LABEL_PARENT } from "../layout.ts";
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

export async function launchProcess(
  ctx: Context,
  run: Run,
  dirs: RunDirs,
  ctl: Control,
): Promise<void> {
  const id = run.id;
  const secrets = envFile(ctx, id);
  try {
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
    if (run.spec.auth) {
      ctx.store.addEvent(id, "agent_prepare", "preparing Agent on host");
      const h = await ctx.prepareAgent(run, dirs);
      if (h.setup)
        throw new Error(
          "this Agent installs inside a container; process runs need an Agent mounted from the host",
        );
      if (Object.keys(h.secretEnv).length > 0)
        writeFileSync(secrets, docker.envFileText(h.secretEnv), { mode: 0o600 });
      cfg.auth = {
        mounts: h.mounts,
        agentDir: dirs.agent,
        env: h.env,
        envFile: Object.keys(h.secretEnv).length > 0 ? secrets : null,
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
    await verifyInputs(run.spec.inputPins);
    const current = ctx.mustGet(id);
    if (current.state !== "starting" || current.lease?.state !== "active") return;
    if (ctl.cancel || current.stopRequested)
      return void (await ctx.finalize(current, "cancelled", null, "cancelled before start"));
    appendFileSync(dirs.log, `[orbit] process in ${cwd}\n`);
    const child = spawnProcess({ command: run.spec.command, cwd, env, log: dirs.log });
    const exited = new Promise<number | null>((done) => {
      child.once("error", (e) => {
        appendFileSync(dirs.log, `[orbit] ${e.message}\n`);
        done(127);
      });
      child.once("exit", (code, signal) =>
        done(code ?? (signal ? 128 + signalNumber(signal) : null)),
      );
    });
    const pid = child.pid;
    const start = pid ? procStart(pid) : null;
    const fresh = ctx.mustGet(id);
    fresh.proc = pid && start ? { pid, start } : null;
    fresh.state = "running";
    fresh.startedAt = nowIso();
    ctx.save(fresh, "started", pid ? `process ${pid}` : "process failed to start");
    if (ctl.cancel) void stopProcess(ctx, fresh);
    ctx.armTimeout(fresh);
    await watchProcess(ctx, id, exited);
  } catch (e) {
    const msg = (e as Error).message;
    appendFileSync(dirs.log, `\n[orbit] ${ctx.redactor(run).apply(msg)}\n`);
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
    const children = (await docker.containersWithLabel(LABEL_PARENT, id)) ?? [];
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

export async function stopProcess(_ctx: Context, run: Run): Promise<void> {
  const proc = run.proc;
  if (proc && procAlive(proc)) {
    killGroup(proc.pid, "SIGTERM");
    setTimeout(() => {
      if (groupAlive(proc)) killGroup(proc.pid, "SIGKILL");
    }, STOP_GRACE_MS).unref();
  }
  const children = await docker.containersWithLabel(LABEL_PARENT, run.id);
  await Promise.all((children ?? []).map((c) => docker.stopContainer(c)));
}

export async function cleanupProcess(ctx: Context, run: Run): Promise<boolean> {
  const proc = run.proc;
  if (proc && groupAlive(proc)) {
    killGroup(proc.pid, "SIGKILL");
    for (let i = 0; i < 20 && groupAlive(proc); i++) await sleep(250);
  }
  rmSync(envFile(ctx, run.id), { force: true });
  if (proc && groupAlive(proc)) return false;
  if (!(await cleanupServices(ctx, run))) return false;
  const snapshots = await docker.imagesWithLabel(LABEL_PARENT, run.id);
  if (snapshots === null) return false;
  const removed = await Promise.all(snapshots.map((id) => docker.removeImage(id)));
  if (snapshots.length && removed.every(Boolean))
    ctx.store.addEvent(run.id, "cleanup", `removed ${snapshots.length} native snapshot image(s)`);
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
  const log = ctx.dirs(run.id).log;
  const tmp = `${log}.redact`;
  try {
    await pipeline(createReadStream(log), r.stream(), createWriteStream(tmp));
    renameSync(tmp, log);
  } catch {
    rmSync(tmp, { force: true });
  }
}

export function signalNumber(signal: NodeJS.Signals): number {
  return (
    ({ SIGHUP: 1, SIGINT: 2, SIGKILL: 9, SIGTERM: 15 } as Record<string, number>)[signal] ?? 15
  );
}
