// Orbit's conventions inside and around the containers it runs (design §4.1): the labels that
// mark its resources and where the Agent lives. Kept dependency-free: the per-run docker shim
// loads it on every docker call of a process run.
export const LABEL_RUN = "orbit.run";
export const LABEL_ATTEMPT = "orbit.attempt";
export const LABEL_HOME = "orbit.home";
/** Containers started by a process run (through the docker shim). */
export const LABEL_PARENT = "orbit.parent";

/** Where the Agent home lives inside the container (under the `/orbit` mount). */
export const AGENT_HOME = "/orbit/agent";

/** PATH inside a container: the Agent's directories first, then the image's own PATH. */
export function containerPath(pathDirs: string[], imagePath: string | null): string {
  const base = imagePath || "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
  return [...pathDirs, base].join(":");
}
