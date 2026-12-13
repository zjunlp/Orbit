// Docker labels that mark Orbit's resources. Kept dependency-free: the per-run docker shim loads it
// on every docker call of a process run.
export const LABEL_RUN = "orbit.run";
export const LABEL_HOME = "orbit.home";
/** Containers started by a process run (through the docker shim). */
export const LABEL_PARENT = "orbit.parent";
