import type { RunSpec } from "../contracts/index.ts";

/** Docker and compose-backed process Runs share one local concurrency limit. */
export const holdsDocker = (spec: Pick<RunSpec, "backend" | "composeProjects">) =>
  spec.backend === "docker" || spec.composeProjects !== undefined;

/** Local admission only. Keep the submitted spec intact for execution and validation. */
export function reservation(spec: RunSpec, env = process.env): RunSpec {
  if (!holdsDocker(spec) || !spec.tags.bench || !spec.tags.job || spec.resources.gpus > 0)
    return spec;
  const cpus = Number(env.ORBIT_BENCH_RESERVATION_CPUS);
  const memGB = Number(env.ORBIT_BENCH_RESERVATION_MEM_GB);
  if (!Number.isFinite(cpus) || !Number.isFinite(memGB) || cpus <= 0 || memGB <= 0) return spec;
  return {
    ...spec,
    resources: {
      ...spec.resources,
      cpus: Math.min(spec.resources.cpus, cpus),
      memGB: Math.min(spec.resources.memGB, memGB),
    },
  };
}
