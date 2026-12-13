// Container paths of the Agent CLI. Kept dependency-free for the per-run docker shim.
/** Where the Agent home lives inside the container (under the `/orbit` mount). */
export const AGENT_HOME = "/orbit/agent";

/** PATH inside a container: the Agent's directories first, then the image's own PATH. */
export function containerPath(pathDirs: string[], imagePath: string | null): string {
  const base = imagePath || "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
  return [...pathDirs, base].join(":");
}
