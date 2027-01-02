import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";
import type { AfterPhase, AfterStatus, RunPhase, RunSpec } from "../../contracts/index.ts";
import { nowIso } from "../../lib/ids.ts";
import { writePrivateJson } from "../../lib/private-json.ts";
import { readRegular, realDirs } from "../../lib/safe-fs.ts";
import { safeJoin } from "../../records/index.ts";
import { type Control, sleep } from "../control.ts";
import * as docker from "../docker.ts";
import type { ExecutionHost } from "../host.ts";

type Context = ExecutionHost;

export class PhaseFailure extends Error {
  state: "failed" | "timeout" | "skipped";
  exitCode?: number;
  constructor(
    message: string,
    state: "failed" | "timeout" | "skipped" = "failed",
    exitCode?: number,
  ) {
    super(message);
    this.state = state;
    this.exitCode = exitCode;
  }
}

export class WatchStopped extends Error {}
export function checkWatching(ctx: Pick<ExecutionHost, "stopped">): void {
  if (ctx.stopped) throw new WatchStopped("daemon stopped; phase remains resumable");
}

export class PreparationCancelled extends Error {}
export function checkPreparing(ctx: Pick<ExecutionHost, "stopped">, ctl: Control): void {
  checkWatching(ctx);
  if (ctl.cancel) throw new PreparationCancelled("cancelled before start");
}

export interface PhaseStep {
  name: RunPhase["name"];
  timeoutMs: number;
  skip?: () => string | undefined;
  reconcile?: boolean;
  /**
   * A phase found `running` after a daemon restart whose deadline already passed gets this fresh
   * budget instead of failing: evidence collection and service stops must not be lost because the
   * daemon was down. Default (with `reconcile`): 30 s to read what already happened.
   */
  resumeMs?: number;
  run: (deadline: number) => Promise<number> | Promise<void>;
}

/** Persist each transition in the existing Run document. Terminal phases are never replayed. */
export async function runPhased(
  ctx: Pick<Context, "mustGet" | "save" | "stopped">,
  id: string,
  steps: PhaseStep[],
): Promise<void> {
  let run = ctx.mustGet(id);
  for (const step of steps)
    if (!run.phases.some((p) => p.name === step.name))
      run.phases.push({
        name: step.name,
        state: "pending",
        startedAt: null,
        endedAt: null,
        attempts: 0,
      });
  ctx.save(run);
  for (const step of steps) {
    checkWatching(ctx);
    run = ctx.mustGet(id);
    const phase = run.phases.find((p) => p.name === step.name) as RunPhase;
    if (!["pending", "running"].includes(phase.state)) continue;
    const resuming = phase.state === "running";
    const skip = step.skip?.();
    if (skip && phase.state === "pending") {
      Object.assign(phase, { state: "skipped", reason: skip, endedAt: nowIso() });
      ctx.save(run, "phase", `${step.name}: skipped (${skip})`);
      continue;
    }
    if (phase.state === "pending") {
      Object.assign(phase, {
        state: "running",
        startedAt: nowIso(),
        deadlineAt: new Date(Date.now() + step.timeoutMs).toISOString(),
        attempts: phase.attempts + 1,
      });
      ctx.save(run, "phase", `${step.name}: running`);
    }
    const deadline = phase.deadlineAt ? Date.parse(phase.deadlineAt) : Date.now() + step.timeoutMs;
    const reconcile =
      resuming && (step.reconcile || step.resumeMs !== undefined) && Date.now() >= deadline;
    let result: Partial<RunPhase>;
    try {
      if (Date.now() >= deadline && !reconcile)
        throw new PhaseFailure("phase deadline exceeded", "timeout");
      const exitCode = await docker.withDeadline(
        reconcile ? Date.now() + (step.resumeMs ?? 30_000) : deadline,
        async () => (await step.run(deadline)) ?? undefined,
      );
      checkWatching(ctx);
      result =
        Date.now() > deadline && !reconcile
          ? { state: "timeout", reason: "phase deadline exceeded" }
          : { state: "done", ...(exitCode === undefined ? {} : { exitCode }) };
    } catch (error) {
      checkWatching(ctx);
      if (error instanceof WatchStopped) throw error;
      result =
        error instanceof PhaseFailure
          ? {
              state: error.state,
              reason: error.message,
              ...(error.exitCode === undefined ? {} : { exitCode: error.exitCode }),
            }
          : {
              state: Date.now() >= deadline ? "timeout" : "failed",
              reason: (error as Error).message,
            };
    }
    run = ctx.mustGet(id);
    Object.assign(run.phases.find((p) => p.name === step.name) as RunPhase, result, {
      endedAt: nowIso(),
    });
    ctx.save(
      run,
      "phase",
      `${step.name}: ${result.state}${result.reason ? ` (${result.reason})` : ""}`,
    );
  }
}

export async function waitMain(
  ctx: Context,
  id: string,
  containerId: string,
): Promise<{ exitCode: number; running: boolean }> {
  const file = join(ctx.dirs(id).orbit, "phases", "main.exit");
  for (let i = 0; ; i++) {
    checkWatching(ctx);
    const code = readCode(file);
    if (code !== null) return { exitCode: code, running: true };
    if (i % 5 === 0) {
      const st = await docker.inspectContainer(containerId).catch(() => undefined);
      if (st === null) return { exitCode: -1, running: false };
      if (st && !st.running) return { exitCode: readCode(file) ?? st.exitCode, running: false };
    }
    await sleep(250);
  }
}

export async function stopMain(_ctx: unknown, containerId: string): Promise<void> {
  const code = await docker.execWait(
    containerId,
    [
      "sh",
      "-c",
      `p=$(cat /orbit/phases/main.pid 2>/dev/null) || exit 125
kill -TERM -"$p" 2>/dev/null || kill -TERM "$p" 2>/dev/null || exit 0
for i in 1 2 3 4 5 6 7 8 9 10; do
  kill -0 -"$p" 2>/dev/null || kill -0 "$p" 2>/dev/null || exit 0
  sleep 1
done
kill -KILL -"$p" 2>/dev/null || kill -KILL "$p" 2>/dev/null || true`,
    ],
    15_000,
  );
  if (code === 125) await docker.stopContainer(containerId);
}

/** The claim and watchdog live in the container, surviving both daemon and Docker-client exits. */
export const DURABLE_COMMAND = `d=$1; seconds=$2; shift 2
if ! mkdir -m 0777 "$d" 2>/dev/null; then test -d "$d" && exit 0; exit 125; fi
exec > "$d/log" 2>&1
if command -v setsid >/dev/null 2>&1; then setsid "$@" & else "$@" & fi
pid=$!
echo "$pid" > "$d/pid"
(
  sleep "$seconds"
  test -f "$d/exit" && exit 0
  touch "$d/timeout"
  kill -TERM -"$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null
  sleep 1
  kill -KILL -"$pid" 2>/dev/null || kill -KILL "$pid" 2>/dev/null
) &
watchdog=$!
wait "$pid"
code=$?
if test -f "$d/timeout"; then wait "$watchdog"; else kill "$watchdog" 2>/dev/null || true; fi
kill -KILL -"$pid" 2>/dev/null || true
echo "$code" > "$d/exit.tmp"
mv "$d/exit.tmp" "$d/exit"
`;

/**
 * Daemon-only phase state: receipts and markers that decide whether a phase already ran. It lives
 * beside the run's `/orbit` mount, never inside it, so a process in the container cannot forge them.
 */
export function phaseStateDir(ctx: Pick<Context, "dirs">, id: string): string {
  const dir = join(ctx.dirs(id).root, "phase-state");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export async function durableCommand(
  ctx: Context,
  id: string,
  containerId: string,
  key: string,
  command: string[],
  timeoutMs: number,
  options: {
    env?: Record<string, string>;
    secretEnv?: Record<string, string>;
    deadline?: number;
    cancel?: () => boolean;
  } = {},
): Promise<number> {
  checkWatching(ctx);
  const receipt = join(phaseStateDir(ctx, id), `${key}.result.json`);
  const result = (code: number, timedOut: boolean) => {
    if (timedOut) throw new PhaseFailure(`${key} deadline exceeded`, "timeout", code);
    return code;
  };
  if (existsSync(receipt)) {
    const saved = JSON.parse(readFileSync(receipt, "utf8")) as { code: number; timedOut: boolean };
    if (Number.isInteger(saved.code) && typeof saved.timedOut === "boolean")
      return result(saved.code, saved.timedOut);
    throw new PhaseFailure("invalid saved command result");
  }
  const service = ctx.mustGet(id).services.find((s) => s.containerId === containerId);
  const mounted =
    service && existsSync(join(ctx.dirs(id).orbit, "phases", "services", service.name));
  const parent = mounted ? `/tmp/orbit-${id}-phases` : "/tmp";
  const dir = mounted ? `${parent}/${key}` : `/tmp/orbit-${id}-${key}`;
  const q = docker.shellJoin([dir]);
  const deadline = Math.ceil(Math.min(options.deadline ?? Infinity, Date.now() + timeoutMs));
  const st = await docker.inspectContainer(containerId);
  checkWatching(ctx);
  if (!st?.running) throw new PhaseFailure("container disappeared or stopped");
  const probe = [
    "sh",
    "-c",
    `d=${q}; if test -f "$d/exit"; then cat "$d/exit"; test ! -f "$d/timeout" || echo timeout; elif test -d "$d"; then echo pending; else echo absent; fi`,
  ];
  // Retry only the read. A missing reply proves neither absence nor a running command.
  const query = async (stage: "initial" | "poll") => {
    for (let attempt = 1; attempt <= 3; attempt++) {
      const start = Date.now();
      const left = deadline - start;
      // Reconciliation may still read a completed command after its deadline.
      if (left <= 0 && (stage === "poll" || attempt > 1)) return null;
      const limit = left > 0 ? Math.min(left, attempt === 1 ? 10_000 : 30_000) : undefined;
      const read = await docker.execRead(containerId, probe, limit);
      checkWatching(ctx);
      const text = read.stdout.trim();
      if (read.code === 0 && text) {
        if (text === "absent" || text === "pending") return text;
        const match = /^(\d{1,3})(\ntimeout)?$/.exec(text);
        if (!match || Number(match[1]) > 255)
          throw new PhaseFailure("invalid container command status");
        return { code: Number(match[1]), timedOut: Boolean(match[2]) };
      }
      if (read.code !== 0 && read.code !== 124)
        throw new PhaseFailure("container disappeared or status is unavailable");
      ctx.store.addEvent(
        id,
        "log",
        `${key} ${stage} status read ${attempt}: ${Date.now() - start} ms, exit ${read.code}, ${text ? "partial" : "empty"} output`,
      );
      if (Date.now() >= deadline || options.cancel?.()) return null;
    }
    throw new PhaseFailure(`${key} status is unavailable after 3 reads`);
  };
  let status = await query("initial");
  if (status === "absent") {
    if (options.cancel?.()) throw new PhaseFailure("run cancelled", "skipped");
    const left = deadline - Date.now();
    if (left <= 0) throw new PhaseFailure(`${key} deadline exceeded`, "timeout");
    const writable = await docker.execWait(
      containerId,
      ["sh", "-c", `test -w ${docker.shellJoin([parent])}`],
      Math.min(60_000, left),
    );
    checkWatching(ctx);
    if (options.cancel?.()) throw new PhaseFailure("run cancelled", "skipped");
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new PhaseFailure(`${key} deadline exceeded`, "timeout");
    if (writable !== 0) throw new PhaseFailure("durable command status directory is not writable");
    const err = await docker.withContainerEnv(ctx.paths, id, "after", options.secretEnv, (file) =>
      docker.execDetached(
        containerId,
        ["sh", "-c", DURABLE_COMMAND, "sh", dir, String(remaining / 1000), ...command],
        options.env ?? {},
        file,
      ),
    );
    if (err) throw new PhaseFailure(`cannot start ${key}: ${err}`);
  }
  for (;;) {
    checkWatching(ctx);
    if (status === "absent" || status === "pending") status = await query("poll");
    if (status && typeof status === "object") {
      const dest = join(ctx.dirs(id).orbit, "phases", `${key}.log`);
      await docker.copyFromContainer(containerId, `${dir}/log`, dest);
      checkWatching(ctx);
      writePrivateJson(receipt, status);
      return result(status.code, status.timedOut);
    }
    const cancelled = Boolean(options.cancel?.());
    if (cancelled || Date.now() >= deadline) {
      await docker.withDeadline(Date.now() + 6000, () =>
        docker.execWait(
          containerId,
          [
            "sh",
            "-c",
            `d=${q}; p=$(cat "$d/pid" 2>/dev/null) || exit 0; kill -TERM -"$p" 2>/dev/null || kill -TERM "$p" 2>/dev/null; sleep 1; kill -KILL -"$p" 2>/dev/null || kill -KILL "$p" 2>/dev/null || true`,
          ],
          5000,
        ),
      );
      await docker.withDeadline(Date.now() + 10_000, () =>
        docker.copyFromContainer(
          containerId,
          `${dir}/log`,
          join(ctx.dirs(id).orbit, "phases", `${key}.log`),
        ),
      );
      throw new PhaseFailure(
        cancelled ? "run cancelled" : `${key} deadline exceeded`,
        cancelled ? "skipped" : "timeout",
      );
    }
    await sleep(250);
  }
}

export async function runHooks(
  ctx: Context,
  id: string,
  containerId: string,
  which: "main" | "services",
) {
  const run = ctx.mustGet(id);
  const errors: PhaseFailure[] = [];
  for (const [i, h] of run.spec.hooks.entries()) {
    if (Boolean(h.service) !== (which === "services")) continue;
    const target = h.service
      ? run.services.find((s) => s.name === h.service)?.containerId
      : containerId;
    const where = h.service ?? "main";
    try {
      if (!target) throw new PhaseFailure("service not running");
      const deadline = run.phases.find((p) => p.name === "finalize")?.deadlineAt;
      const code = await durableCommand(
        ctx,
        id,
        target,
        `hook-${i}`,
        ["sh", "-c", h.command],
        h.timeoutSec * 1000,
        { deadline: deadline ? Date.parse(deadline) : undefined },
      );
      if (code !== 0) throw new PhaseFailure(`exit code ${code}`, "failed", code);
      checkWatching(ctx);
      ctx.store.addEvent(id, "hook", `hook ${i + 1} (${where}): done`);
    } catch (e) {
      checkWatching(ctx);
      const error = e instanceof PhaseFailure ? e : new PhaseFailure((e as Error).message);
      errors.push(error);
      checkWatching(ctx);
      ctx.store.addEvent(id, "hook", `hook ${i + 1} (${where}): ${error.message}`);
    }
  }
  if (errors.length)
    throw new PhaseFailure(
      errors.map((e) => e.message).join("; "),
      errors.some((e) => e.state === "timeout") ? "timeout" : "failed",
    );
}

export function setAfter(ctx: Context, id: string, status: AfterStatus, message: string): void {
  const run = ctx.mustGet(id);
  run.after = status;
  ctx.save(run, "after", message);
}

export function skipAfter(ctx: Context, id: string, why: string): void {
  setAfter(
    ctx,
    id,
    { state: "skipped", exitCode: null, reason: why, startedAt: null, endedAt: nowIso() },
    `after phase skipped: ${why}`,
  );
}

export async function runAfter(
  ctx: Context,
  id: string,
  containerId: string,
  _ctl: Control,
): Promise<void> {
  const run = ctx.mustGet(id);
  const a = run.spec.after as AfterPhase;
  if (run.after && run.after.state !== "running") return;
  const durableMarker = join(phaseStateDir(ctx, id), "after-durable");
  const legacy = run.after?.state === "running" && !existsSync(durableMarker);
  let startedAt = run.after?.startedAt ?? null;
  let status: AfterStatus;
  try {
    const phaseDeadline = run.phases.find((p) => p.name === "finalize")?.deadlineAt;
    if (!startedAt && phaseDeadline && Date.now() >= Date.parse(phaseDeadline))
      throw new PhaseFailure("after deadline exceeded before start", "timeout");
    if (!startedAt) {
      for (const c of a.copy) {
        const error = await docker.copyToContainer(containerId, c.source, c.target);
        checkWatching(ctx);
        if (error) throw new Error(`copy to ${c.target}: ${error}`);
      }
      if (a.network !== undefined && a.network !== run.spec.network) {
        const nets = await docker.containerNetworks(containerId);
        checkWatching(ctx);
        if (!nets) throw new Error("cannot inspect container networks");
        if (a.network) {
          if (!(await docker.connectNetwork("bridge", containerId)))
            throw new Error("cannot connect network");
        } else
          for (const n of nets) {
            checkWatching(ctx);
            if (!(await docker.disconnectNetwork(n, containerId)))
              throw new Error(`cannot disconnect ${n}`);
          }
      }
      checkWatching(ctx);
      writeFileSync(durableMarker, "1");
      startedAt = nowIso();
      setAfter(
        ctx,
        id,
        { state: "running", exitCode: null, reason: null, startedAt, endedAt: null },
        "after phase started",
      );
    }
    const secrets: Record<string, string> = {};
    for (const k of a.passEnv) if (process.env[k] !== undefined) secrets[k] = process.env[k];
    const deadline = Math.min(
      Date.parse(startedAt) + a.timeoutMin * 60_000,
      phaseDeadline ? Date.parse(phaseDeadline) : Infinity,
    );
    // Older Runs used after.exit without a per-command claim. Wait for that original command.
    // Only a run started by an older Orbit (no durable marker) may use it: the file is in the
    // container-writable /orbit mount, so a current run never trusts it.
    const oldExit = join(ctx.dirs(id).orbit, "phases", "after.exit");
    let code = legacy ? readCode(oldExit) : null;
    if (code === null && legacy) {
      while (code === null && Date.now() < deadline) {
        checkWatching(ctx);
        if (!(await docker.inspectContainer(containerId))?.running)
          throw new Error("container disappeared");
        await sleep(250);
        code = readCode(oldExit);
      }
      if (code === null) {
        await docker.withDeadline(Date.now() + 40_000, () => docker.stopContainer(containerId));
        throw new PhaseFailure("after deadline exceeded", "timeout");
      }
    }
    code ??= await durableCommand(ctx, id, containerId, "after", a.command, a.timeoutMin * 60_000, {
      env: a.env,
      secretEnv: secrets,
      deadline,
    });
    status = {
      state: code === 0 ? "succeeded" : "failed",
      exitCode: code,
      reason: code === 0 ? null : `exit code ${code}`,
      startedAt,
      endedAt: nowIso(),
    };
  } catch (e) {
    checkWatching(ctx);
    status = {
      state: e instanceof PhaseFailure && e.state === "timeout" ? "timeout" : "error",
      exitCode: null,
      reason: (e as Error).message,
      startedAt,
      endedAt: nowIso(),
    };
  }
  checkWatching(ctx);
  setAfter(
    ctx,
    id,
    status,
    `after phase ${status.state}${status.reason ? `: ${status.reason}` : ""}`,
  );
}

export async function runRender(
  ctx: Context,
  id: string,
  containerId: string,
  deadline: number,
): Promise<number> {
  const render = ctx.mustGet(id).spec.after?.render;
  if (!render) return 0;
  const code = await durableCommand(
    ctx,
    id,
    containerId,
    "render",
    render.command,
    render.timeoutMin * 60_000,
    { deadline, cancel: () => ctx.control(id).cancel === "cancel" },
  );
  if (code !== 0) throw new PhaseFailure(`render exit code ${code}`, "failed", code);
  return code;
}

export async function collectAfter(ctx: Context, id: string, containerId: string): Promise<void> {
  const a = ctx.mustGet(id).spec.after;
  if (!a) return;
  const failures: string[] = [];
  for (const [name, paths] of [
    ["after", a.collect],
    ["render", a.render?.collect ?? []],
  ] as const) {
    const missing: string[] = [];
    for (const p of paths) {
      const dest = safeJoin(join(ctx.dirs(id).output, name), `.${p}`);
      const error = dest
        ? await copyCollected(containerId, p, dest, ctx.dirs(id).output)
        : "leaves output";
      if (error) missing.push(`${p} (${error})`);
    }
    failures.push(...missing);
    if (paths.length)
      ctx.store.addEvent(
        id,
        "collect",
        `${name}: ${paths.length - missing.length}/${paths.length} collected${missing.length ? `; missing ${missing.join("; ")}` : ""}`,
      );
  }
  if (failures.length) throw new PhaseFailure(failures.join("; "));
}

/**
 * Retry-safe directory copies: Docker always sees a fresh target, then evidence is replaced; a failed
 * copy leaves nothing at `dest`. Every directory from `root` (the output directory) down to `dest`
 * is made real first.
 */
export async function copyCollected(
  containerId: string,
  path: string,
  dest: string,
  root: string,
): Promise<string | null> {
  realDirs(root, dirname(dest));
  const temporary = `${dest}.orbit-collect`;
  rmSync(temporary, { recursive: true, force: true });
  const error = await docker.copyFromContainer(containerId, path, temporary);
  if (error) {
    // Whatever the run itself left at the destination is not collected evidence.
    rmSync(temporary, { recursive: true, force: true });
    rmSync(dest, { recursive: true, force: true });
    return error;
  }
  rmSync(dest, { recursive: true, force: true });
  renameSync(temporary, dest);
  return null;
}

/**
 * The container command: `mkdirs` first (best effort), and with an after phase the phase script,
 * which keeps the container once the command has exited.
 */
export function runCommand(s: RunSpec): string[] {
  const main = s.commandUser ? commandAsUser(s.command, s.commandUser, s.mkdirs) : s.command;
  let cmd = keepsContainer(s) ? ["/bin/sh", "/orbit/phases/run.sh", ...main] : main;
  if (s.mkdirs.length)
    cmd = [
      "/bin/sh",
      "-c",
      `mkdir -p ${docker.shellJoin(s.mkdirs)} 2>/dev/null; exec "$@"`,
      "sh",
      ...cmd,
    ];
  return cmd;
}

/** Keep private host ancestors intact; the command account owns only this run's writable files. */
export function commandAsUser(command: string[], user: string, directories: string[]): string[] {
  const script = `set -eu
if [ "$(id -u)" != 0 ]; then echo 'commandUser requires root initialization' >&2; exit 125; fi
command -v runuser >/dev/null || { echo 'commandUser requires runuser in the image' >&2; exit 125; }
account=$1; host_group=$2; shift 2
id -u "$account" >/dev/null
mkdir -p /orbit/agent /orbit/output
chmod o+x /orbit
for path in /orbit/agent /orbit/output; do
  chown -hR "$account:$host_group" "$path"
  find -P "$path" -type d -exec chmod u+rwx,g+rws,o-rwx {} +
  find -P "$path" -type f -exec chmod u+rw,g+rw,o-rwx {} +
done
touch /orbit/metrics.jsonl
chown "$account:$host_group" /orbit/metrics.jsonl
chmod 0660 /orbit/metrics.jsonl
${directories.length ? `chown -- "$account:$host_group" ${docker.shellJoin(directories)}` : ""}
user_home=$(getent passwd "$account" | cut -d: -f6)
[ -n "$user_home" ] || { echo 'commandUser has no home directory' >&2; exit 125; }
umask 0007
exec runuser -u "$account" -- env HOME="$user_home" "$@"`;
  return ["/bin/sh", "-c", script, "sh", user, String(userInfo().gid), ...command];
}

/** Runs whose container stays once the command exits: for hooks and an after phase. */
export const keepsContainer = (s: RunSpec) => Boolean(s.after) || s.hooks.length > 0;

/**
 * PID 1's child in a run with an after phase: start the command in its own session (so a timeout
 * can stop all of it), record its exit code, then keep the container for the after phase.
 */
export const PHASE_SCRIPT = `#!/bin/sh
d=/orbit/phases
if command -v setsid >/dev/null 2>&1; then setsid "$@" & else "$@" & fi
pid=$!
echo "$pid" > "$d/main.pid"
wait "$pid"
code=$?
echo "$code" > "$d/main.exit"
while :; do sleep 3600; done
`;

export function writePhaseScript(dir: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "run.sh"), PHASE_SCRIPT, { mode: 0o755 });
  // The run's own user (an image's USER, not root) writes main.pid and main.exit here; the files
  // that decide whether a phase already ran live in `phaseStateDir`, outside the container.
  chmodSync(dir, 0o777);
}

/** A small integer file the phase scripts write, or null while it does not exist (yet). */
export function readCode(file: string): number | null {
  try {
    const n = Number.parseInt(readRegular(file, 128).trim(), 10);
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}
