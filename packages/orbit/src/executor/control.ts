// Helpers shared by the execution backends: names, stop intents, how a run ended, the run's
// secrets on the host and the GPUs of its own container.
import { join } from "node:path";
import type { Run, RunSpec, RunState } from "../contracts/index.ts";
import type { ExecutionHost } from "./host.ts";

export const containerName = (runId: string) => `orbit-${runId}`;

/** Per-run networks: for services, or for an after phase that has network when the run has none. */
export const usesRunNetworks = (s: RunSpec) =>
  s.services.length > 0 || (s.after?.network === true && !s.network);

export interface Control {
  timeout?: NodeJS.Timeout;
  setupTimeout?: NodeJS.Timeout;
  cancel?: "cancel" | "timeout";
  /** A failure found by Orbit while the container runs (it is stopped, then collected). */
  fail?: string;
  logs?: { kill(): unknown };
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

export const LOG_DRAIN_TIMEOUT_MS = 15_000;

export const STOP_GRACE_MS = 10_000;

export const PROC_POLL_MS = 2000;

export const REFUSAL_TTL_MS = 10 * 60_000;

export const DOCKER_RETRY_MS = 5000;

/** Directory names too generic to name an image after (the task directory is used instead). */
export const GENERIC_DIRS = new Set([
  "environment",
  "tests",
  "docker",
  "env",
  "verifier",
  "solution",
]);

/** Private env file of a run's secrets, removed once its container or process started. */
export function envFile(ctx: Pick<ExecutionHost, "paths" | "store">, id: string): string {
  return join(ctx.paths.tmp, `${id}.env`);
}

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
