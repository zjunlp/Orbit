// Orbit inspects the Compose file for the lease, namespace policy and optional
// sidecar recording. Harbor passes the original file to Docker Compose.
import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";

export interface ComposeService {
  name: string;
  cpus?: number;
  memGB?: number;
  build?: { context: string; dockerfile: string };
}

export interface ComposePlan {
  services: ComposeService[];
  mainCpus?: number;
  mainMemGB?: number;
  mainGpus: number;
  hostNamespaces: boolean;
}

type Table = Record<string, unknown>;
const isTable = (v: unknown): v is Table =>
  Boolean(v) && typeof v === "object" && !Array.isArray(v);
export function composeFile(envDir: string): string | null {
  for (const f of ["docker-compose.yaml", "docker-compose.yml"])
    if (existsSync(join(envDir, f))) return join(envDir, f);
  return null;
}

function value(v: unknown, vars: Record<string, string>) {
  if (typeof v !== "string") return v;
  return v.replace(
    /\$\$|\$\{([A-Za-z_][A-Za-z0-9_]*)(?:(:?-)([^}]*))?\}|\$([A-Za-z_][A-Za-z0-9_]*)/g,
    (m, braced?: string, op?: string, def?: string, bare?: string) => {
      if (m === "$$") return "$";
      const name = (braced ?? bare) as string;
      const v = vars[name];
      if (op === ":-" && !v) return def ?? "";
      if (op === "-" && v === undefined) return def ?? "";
      return v ?? "";
    },
  );
}

function sizeGB(v: unknown): number | null {
  if (typeof v === "number") return v / 1024 ** 3;
  if (typeof v !== "string") return null;
  const m = /^(\d+(?:\.\d+)?)\s*([kmgt]?)b?$/i.exec(v.trim());
  if (!m) return null;
  const pow = { "": 0, k: 1, m: 2, g: 3, t: 4 }[(m[2] as string).toLowerCase()] as number;
  return (Number(m[1]) * 1024 ** pow) / 1024 ** 3;
}

/** Compose `build`: a context path, or `{context, dockerfile}`; relative to the compose file. */
function buildOf(v: unknown, envDir: string): { context: string; dockerfile: string } {
  const b = isTable(v) ? v : { context: v };
  const ctx = typeof b.context === "string" ? b.context : ".";
  const context = isAbsolute(ctx) ? ctx : resolve(envDir, ctx);
  const df = typeof b.dockerfile === "string" ? b.dockerfile : "Dockerfile";
  return { context, dockerfile: isAbsolute(df) ? df : resolve(context, df) };
}

function gpuCount(service: Table, vars: Record<string, string>): number {
  const deploy = service.deploy;
  const resources = isTable(deploy) && deploy.resources;
  const reservations = isTable(resources) && resources.reservations;
  const devices = isTable(reservations) && reservations.devices;
  let count = 0;
  for (const device of Array.isArray(devices) ? devices : []) {
    if (!Array.isArray(device?.capabilities) || !device.capabilities.includes("gpu")) continue;
    const n = Number(value(device.count, vars));
    if (Number.isInteger(n) && n > 0) count += n;
  }
  return count;
}

export function parseCompose(
  file: string,
  vars: Record<string, string>,
  problems: string[],
  allowHost = false,
): ComposePlan {
  const doc: unknown = parseYaml(readFileSync(file, "utf8"), { merge: true });
  const services = isTable(doc) && isTable(doc.services) ? doc.services : {};
  const plan: ComposePlan = { services: [], mainGpus: 0, hostNamespaces: false };
  const main = services.main;
  if (isTable(main)) plan.mainGpus = gpuCount(main, vars);
  for (const [name, raw] of Object.entries(services)) {
    const s = isTable(raw) ? raw : {};
    if (value(s.pid, vars) === "host" || value(s.cgroup, vars) === "host") {
      plan.hostNamespaces = true;
      if (!allowHost)
        problems.push(
          `compose service ${name}: sharing the host PID/cgroup namespace needs -c hostNamespaces=allow`,
        );
    }
    const resources = isTable(s.deploy) && s.deploy.resources;
    const limits = isTable(resources) && isTable(resources.limits) ? resources.limits : {};
    // Match the normalized project checked against the lease by the Docker shim.
    const cpus = Number(value(limits.cpus ?? s.cpus, vars));
    const memGB = sizeGB(value(limits.memory ?? s.mem_limit, vars));
    if (name === "main") {
      if (Number.isFinite(cpus) && cpus > 0) plan.mainCpus = cpus;
      if (memGB && memGB > 0) plan.mainMemGB = memGB;
      continue;
    }
    // A Process Run has one GPU allocation. Additional services can only share it.
    if (s["x-orbit-role"] !== undefined || gpuCount(s, vars) > plan.mainGpus)
      problems.push(`compose service ${name}: services with their own GPU role are not supported`);
    const service: ComposeService = { name };
    if (Number.isFinite(cpus) && cpus > 0) service.cpus = cpus;
    if (memGB && memGB > 0) service.memGB = memGB;
    // Record only sidecars that run their Dockerfile's unmodified command and files.
    if (s.build && !s.command && !s.entrypoint && !s.volumes) {
      const build = isTable(s.build)
        ? { context: value(s.build.context, vars), dockerfile: value(s.build.dockerfile, vars) }
        : value(s.build, vars);
      service.build = buildOf(build, dirname(file));
    }
    plan.services.push(service);
  }
  return plan;
}
