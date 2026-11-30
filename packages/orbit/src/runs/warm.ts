import { chmodSync, cpSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Run, WarmStep, WarmStepInput } from "../contracts/index.ts";
import { isTerminal, WarmStepRequest } from "../contracts/index.ts";
import type { ContainerSpec } from "../executor/docker.ts";
import { shellJoin } from "../executor/docker.ts";
import { nowIso } from "../lib/ids.ts";
import { readRegular, writePrivateFile } from "../lib/safe-fs.ts";
import type { RunContext } from "./context.ts";
import { UserError } from "./errors.ts";

type Context = Pick<RunContext, "dirs" | "mustGet" | "save">;
const keyOf = (index: number) => String(index).padStart(4, "0");
const active = (step: WarmStep) => step.state === "pending" || step.state === "running";
const controlDir = (ctx: Context, id: string) => join(ctx.dirs(id).root, "warm-control");
const stateDir = (ctx: Context, id: string) => join(ctx.dirs(id).root, "warm-state");

function timestamp(file: string): string | null {
  const text = readRegular(file, 40).trim();
  const seconds = Number(text);
  return text && Number.isFinite(seconds) && seconds > 0 && seconds <= 8_640_000_000_000
    ? new Date(seconds * 1000).toISOString()
    : null;
}

/** Refresh only this Run's step evidence. An uncertain command is never submitted again. */
export function refreshWarmRun(ctx: Context, run: Run, ended = false): Run {
  if (!run.spec.warm || !run.warm) return run;
  const state = stateDir(ctx, run.id);
  run.warm.readyAt ??= timestamp(join(state, "ready"));
  for (const step of run.warm.steps) {
    if (!active(step)) continue;
    const key = keyOf(step.index);
    step.startedAt ??= timestamp(join(state, `${key}.start`));
    const code = readRegular(join(state, `${key}.exit`), 32).trim();
    const end = timestamp(join(state, `${key}.end`));
    if (/^\d{1,3}$/.test(code) && Number(code) <= 255 && end) {
      step.exitCode = Number(code);
      step.endedAt = end;
      const cancelled = readRegular(join(state, `${key}.cancelled`), 32) === "yes\n";
      step.state = cancelled ? "cancelled" : step.exitCode === 0 ? "succeeded" : "failed";
      step.reason =
        readRegular(join(state, `${key}.reason`), 1000).trim() ||
        (step.exitCode === 124
          ? "step timeout"
          : step.exitCode === 0
            ? null
            : `exit code ${step.exitCode}`);
    } else if (ended || isTerminal(run.state)) {
      step.state = "lost";
      step.endedAt = run.endedAt ?? nowIso();
      step.reason =
        "environment ended without a complete receipt; this command will not be replayed";
    } else if (step.startedAt) step.state = "running";
  }
  return run;
}

export function getWarm(ctx: Context, id: string): Run {
  const run = ctx.mustGet(id);
  if (!run.spec.warm) throw new UserError("run is not a warm development environment");
  const before = JSON.stringify(run.warm);
  refreshWarmRun(ctx, run);
  if (JSON.stringify(run.warm) !== before) ctx.save(run, "warm", "step evidence updated");
  return run;
}

function appendStep(run: Run, input: WarmStepInput): WarmStep {
  const request = WarmStepRequest.parse(input);
  const step: WarmStep = {
    ...request,
    index: run.warm?.steps.length ?? 0,
    state: "pending",
    submittedAt: nowIso(),
    startedAt: null,
    endedAt: null,
    exitCode: null,
    reason: null,
    output: `warm/${keyOf(run.warm?.steps.length ?? 0)}`,
  };
  run.warm?.steps.push(step);
  return step;
}

function publishStep(ctx: Context, run: Run, step: WarmStep): void {
  const dir = controlDir(ctx, run.id);
  const key = keyOf(step.index);
  const script = [
    "#!/bin/sh",
    `export ORBIT_OUTPUT=/orbit/output/${step.output}/output`,
    `export ORBIT_METRICS=/orbit/output/${step.output}/metrics.jsonl`,
    `export ORBIT_WARM_STEP=${step.index}`,
    "cd /workspace || exit 125",
    `exec ${shellJoin(step.command)}`,
    "",
  ].join("\n");
  // The directory is mounted read-only in the container; only the daemon publishes requests.
  for (const [suffix, text] of [
    ["sh", script],
    ["timeout", String(Math.max(1, Math.ceil(step.timeoutMin * 60)))],
    ["reset", step.resetWorkspace ? "yes" : "no"],
  ])
    writePrivateFile(join(dir, `${key}.${suffix}`), text as string);
  const tmp = join(dir, `${key}.ready.tmp`);
  writeFileSync(tmp, "ready\n", { mode: 0o600 });
  renameSync(tmp, join(dir, `${key}.ready`));
}

/** Called before docker run, while the original project snapshot is still untouched. */
export function prepareWarm(ctx: Context, id: string, container: ContainerSpec): void {
  const run = ctx.mustGet(id);
  if (!run.spec.warm) return;
  const dirs = ctx.dirs(id);
  const control = controlDir(ctx, id);
  const state = stateDir(ctx, id);
  const baseline = join(dirs.root, "warm-baseline");
  for (const dir of [control, state, baseline, dirs.workspace]) mkdirSync(dir, { recursive: true });
  if (run.code) cpSync(dirs.workspace, baseline, { recursive: true, verbatimSymlinks: true });
  run.warm = { startupMs: null, readyAt: null, closing: false, steps: [] };
  const first = appendStep(run, {
    requestId: "initial",
    name: "Initial command",
    command: run.spec.command,
    timeoutMin: Math.min(run.spec.warm.initialStepTimeoutMin, run.spec.timeoutMin ?? 10),
  });
  writeFileSync(join(control, "loop.sh"), supervisorScript(run), { mode: 0o600 });
  if (!container.mounts.some((m) => m.target === "/workspace"))
    container.mounts.push({ source: dirs.workspace, target: "/workspace", mode: "rw" });
  container.mounts.push(
    { source: control, target: "/orbit-warm-control", mode: "ro" },
    { source: state, target: "/orbit-warm-state", mode: "rw" },
    { source: baseline, target: "/orbit-warm-baseline", mode: "ro" },
  );
  container.workdir = "/workspace";
  container.entrypoint = "";
  container.privatePid = true;
  container.command = ["/bin/sh", "/orbit-warm-control/loop.sh"];
  // Root-started development commands may create state; it must remain readable to the daemon.
  chmodSync(state, 0o777);
  ctx.save(run, "warm", "one Docker container reserved for serial development steps");
  publishStep(ctx, run, first);
}

export function submitWarmStep(ctx: Context, id: string, input: WarmStepInput): Run {
  const request = WarmStepRequest.parse(input);
  const run = getWarm(ctx, id);
  const prior = run.warm?.steps.find((step) => step.requestId === request.requestId);
  if (prior) {
    if (JSON.stringify(WarmStepRequest.parse(prior)) !== JSON.stringify(request))
      throw new UserError("requestId already belongs to a different command");
    return run;
  }
  if (run.remote || run.state !== "running" || !run.containerId || !run.warm?.readyAt)
    throw new UserError("warm environment is not ready on this node");
  if (run.stopRequested || run.warm.closing) throw new UserError("warm environment is closing");
  if (run.warm.steps.some(active)) throw new UserError("a command is already pending or running");
  if (run.warm.steps.some((step) => step.state === "lost"))
    throw new UserError("a command has uncertain execution; close this environment");
  if (run.warm.steps.length >= (run.spec.warm?.maxSteps ?? 0))
    throw new UserError("warm environment step limit reached");
  const step = appendStep(run, request);
  ctx.save(run, "warm", `step ${step.index + 1}: submitted (${step.name ?? step.requestId})`);
  try {
    publishStep(ctx, run, step);
  } catch (error) {
    // Persistence precedes publication. Even an interrupted publication is never auto-replayed.
    step.state = "lost";
    step.reason = `request publication uncertain: ${(error as Error).message}`;
    step.endedAt = nowIso();
    run.warm.closing = true;
    ctx.save(run, "warm", step.reason);
    writePrivateFile(join(controlDir(ctx, id), "close"), "close\n");
    throw error;
  }
  return run;
}

export function closeWarm(ctx: Context, id: string): Run {
  const run = getWarm(ctx, id);
  if (isTerminal(run.state)) return run;
  if (!run.warm || run.state !== "running")
    throw new UserError("environment has not started; cancel its Run instead");
  run.warm.closing = true;
  ctx.save(run, "warm", "environment will close after its current command");
  writePrivateFile(join(controlDir(ctx, id), "close"), "close\n");
  return run;
}

export function cancelWarmStep(ctx: Context, id: string, requestId: string): Run {
  const run = getWarm(ctx, id);
  const step = run.warm?.steps.find((s) => s.requestId === requestId);
  if (!step) throw new UserError("warm command not found");
  if (!active(step) || isTerminal(run.state)) return run;
  writePrivateFile(join(controlDir(ctx, id), `${keyOf(step.index)}.cancel`), "cancel\n");
  ctx.save(run, "warm", `step ${step.index + 1}: cancellation requested`);
  return run;
}

export function supervisorScript(run: Run): string {
  const policy = run.spec.warm;
  if (!policy) throw new Error("warm policy missing");
  return `#!/bin/sh
set -u
control=/orbit-warm-control
state=/orbit-warm-state
for tool in timeout setsid date find cp mkdir sleep; do
  command -v "$tool" >/dev/null 2>&1 || { echo "warm environments require $tool" >&2; exit 125; }
done
umask 022
started=$(date +%s)
printf '%s\\n' "$started" > "$state/ready"
idle=$started
index=0
while [ "$index" -lt ${policy.maxSteps} ]; do
  now=$(date +%s)
  [ "$((now - started))" -lt ${Math.ceil((run.spec.timeoutMin ?? 60) * 60)} ] || exit 124
  key=$(printf '%04d' "$index")
  if [ ! -f "$control/$key.ready" ]; then
    [ ! -f "$control/close" ] || exit 0
    [ "$((now - idle))" -lt ${Math.ceil(policy.idleTimeoutMin * 60)} ] || exit 0
    sleep 0.2
    continue
  fi
  mkdir "$state/$key.claim" || { echo 'uncertain prior execution; refusing replay' >&2; exit 125; }
  date +%s > "$state/$key.start"
  output="/orbit/output/warm/$key"
  mkdir -p "$output/output" || exit 125
  code=0
  if [ "$(cat "$control/$key.reset")" = yes ]; then
    if ! find /workspace -mindepth 1 -maxdepth 1 -exec rm -rf -- {} + || ! cp -a /orbit-warm-baseline/. /workspace/; then
      printf '%s\\n' 'workspace reset failed; environment closed' > "$state/$key.reason"
      code=125
    fi
  fi
  if [ "$code" -eq 0 ] && [ -f "$control/$key.cancel" ]; then
    code=130
    printf 'yes\\n' > "$state/$key.cancelled"
  elif [ "$code" -eq 0 ]; then
    seconds=$(cat "$control/$key.timeout")
    setsid timeout -k 2 "$seconds" /bin/sh "$control/$key.sh" > "$output/log.txt" 2>&1 &
    child=$!
    while kill -0 "$child" 2>/dev/null; do
      now=$(date +%s)
      if [ -f "$control/$key.cancel" ] || [ "$((now - started))" -ge ${Math.ceil((run.spec.timeoutMin ?? 60) * 60)} ]; then
        printf 'yes\\n' > "$state/$key.cancelled"
        kill -TERM "-$child" 2>/dev/null || true
        sleep 0.2
        kill -KILL "-$child" 2>/dev/null || true
        break
      fi
      sleep 0.2
    done
    wait "$child" || code=$?
    cat "$output/log.txt"
  fi
  # No command-owned background processes may cross a step boundary.
  for process in /proc/[0-9]*; do
    pid=\${process##*/}
    [ "$pid" = 1 ] || [ "$pid" = "$$" ] || kill -KILL "$pid" 2>/dev/null || true
  done
  sleep 0.1
  remaining=no
  for process in /proc/[0-9]*; do
    pid=\${process##*/}
    [ "$pid" != 1 ] && [ "$pid" != "$$" ] || continue
    IFS= read -r stat < "$process/stat" 2>/dev/null || continue
    fields=\${stat##*) }
    status=\${fields%% *}
    [ "$status" = Z ] || [ "$status" = X ] || remaining=yes
  done
  if [ "$remaining" = yes ]; then
    printf '%s\\n' 'background process cleanup unconfirmed; environment closed' > "$state/$key.reason"
    code=125
  fi
  printf '%s\\n' "$code" > "$state/$key.exit"
  date +%s > "$state/$key.end"
  [ "$code" -ne 125 ] || exit 125
  index=$((index + 1))
  idle=$(date +%s)
done
`;
}
