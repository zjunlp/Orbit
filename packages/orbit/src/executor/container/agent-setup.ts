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
