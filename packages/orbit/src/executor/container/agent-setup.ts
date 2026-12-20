import { lstatSync } from "node:fs";
import { join } from "node:path";
import type { RunDirs } from "../../config/paths.ts";

// An Agent that installs itself inside the run's container (`install` definitions): the install
// script runs before the command, and its failure or time limit is the environment's, not the
// method's (the run reason starts with AGENT_INSTALL_FAILED).
/** The Agent's install script, in the Agent home (mounted at /orbit/agent). */
export const AGENT_SETUP_FILE = ".orbit-setup.sh";
/** Written by the wrapper when the install script fails; the run is then an environment failure. */
export const AGENT_SETUP_FAILED = ".orbit-setup.failed";
export const AGENT_SETUP_DONE = ".orbit-setup.done";
/** Daemon-only files under the run root, outside the container mounts. */
export const AGENT_SETUP_BUDGET = "agent-setup-budget-sec";
export const AGENT_SETUP_TIMEOUT = "agent-setup-timeout";
/** Reason prefix of a run whose Agent could not be installed. */
export const AGENT_INSTALL_FAILED = "Agent install failed";

export function agentSetupBudgetSec(): number {
  const seconds = Number(process.env.ORBIT_AGENT_SETUP_TIMEOUT_SEC ?? 900);
  return Number.isInteger(seconds) && seconds > 0 && seconds <= 2_147_483 ? seconds : 900;
}

/** Advisory timing only. The command can change the setup markers in the mounted Agent home. */
export function agentSetupTiming(dirs: Pick<RunDirs, "root" | "agent">) {
  const file = (path: string) => lstatSync(path, { throwIfNoEntry: false });
  try {
    const budget = file(join(dirs.root, AGENT_SETUP_BUDGET));
    if (!budget?.isFile()) return null;
    const timeout = file(join(dirs.root, AGENT_SETUP_TIMEOUT));
    if (timeout?.isFile()) return { failed: true, at: timeout.mtime.toISOString() };
    if (!file(dirs.agent)?.isDirectory()) return null;
    const failed = file(join(dirs.agent, AGENT_SETUP_FAILED));
    const done = file(join(dirs.agent, AGENT_SETUP_DONE));
    if (failed && done) return null;
    const marker = failed ?? done;
    if (!marker?.isFile() || marker.mtimeMs < budget.mtimeMs || marker.mtime.getTime() > Date.now())
      return null;
    return { failed: Boolean(failed), at: marker.mtime.toISOString() };
  } catch {
    // An inaccessible marker must not affect execution or cleanup.
    return null;
  }
}

/**
 * Run the Agent install script, then the command. npm and uv install into the Agent home and the
 * user's ~/.local, which are put first on PATH so the CLI is found without root.
 */
export function withAgentSetup(command: string[]): string[] {
  const script = [
    "a=/orbit/agent",
    `export PATH="\${NPM_CONFIG_PREFIX:+$NPM_CONFIG_PREFIX/bin:}\${HOME:-/tmp}/.local/bin:$PATH"`,
    `sh "$a/${AGENT_SETUP_FILE}" > "$a/setup.log" 2>&1; c=$?`,
    `if [ "$c" -ne 0 ]; then echo "$c" > "$a/${AGENT_SETUP_FAILED}"; echo "[orbit] ${AGENT_INSTALL_FAILED} (exit $c):" >&2; tail -n 40 "$a/setup.log" >&2; exit 125; fi`,
    `: > "$a/${AGENT_SETUP_DONE}" || exit 125`,
    'exec "$@"',
  ].join("\n");
  return ["/bin/sh", "-c", script, "sh", ...command];
}
