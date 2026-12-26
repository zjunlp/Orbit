// `docker compose` as seen by process runs. Compose creates containers, networks and volumes through
// the Engine API, so the `docker run` rewrite cannot label them. The shim adds one override file to
// commands that create resources: Orbit labels on every service, network and volume, and GPU
// requests bound to the run's lease. It also checks that the declared limits fit the lease.
import { existsSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { LABEL_HOME, LABEL_PARENT, LABEL_RUN } from "../layout.ts";

/** Compose options before the subcommand that take a value. */
const VALUE = new Set([
  "-f",
  "--file",
  "-p",
  "--project-name",
  "--project-directory",
  "--env-file",
  "--profile",
  "--ansi",
  "--progress",
  "--parallel",
]);
/** Subcommands that create containers, networks or volumes. */
const CREATING = new Set(["up", "create", "run"]);
const DEFAULT_FILES = ["compose.yaml", "compose.yml", "docker-compose.yaml", "docker-compose.yml"];

export interface ComposeCall {
  /** Index of `compose` in the docker argv. */
  at: number;
  /** Index of the compose subcommand, or argv length when there is none. */
  sub: number;
  subcommand: string | null;
  files: string[];
  project: string | null;
  projectDir: string | null;
}

/** The compose call in a docker argv (`compose` at `at`), or null for other commands. */
export function composeCall(args: string[], at: number): ComposeCall | null {
  if (args[at] !== "compose") return null;
  const files: string[] = [];
  let project: string | null = null;
  let projectDir: string | null = null;
  let i = at + 1;
  for (; i < args.length; i++) {
    const a = args[i] as string;
    if (!a.startsWith("-")) break;
    const eq = a.indexOf("=");
    const name = a.startsWith("--") && eq > 0 ? a.slice(0, eq) : a;
    const takes = VALUE.has(name) && eq < 0;
    const value = takes ? (args[i + 1] ?? "") : eq > 0 ? a.slice(eq + 1) : "";
    if (name === "-f" || name === "--file") files.push(value);
    else if (name === "-p" || name === "--project-name") project = value;
    else if (name === "--project-directory") projectDir = value;
    if (takes) i++;
  }
  return { at, sub: i, subcommand: args[i] ?? null, files, project, projectDir };
}

export const createsResources = (c: ComposeCall) => CREATING.has(c.subcommand ?? "");

/**
 * The files compose reads when the call names none: `COMPOSE_FILE`, else the first default file in
 * the project directory with its `.override` companion. Null when neither exists (compose would
 * also search parent directories; such calls are refused instead of left untracked).
 */
export function implicitFiles(
  c: ComposeCall,
  env: NodeJS.ProcessEnv,
  cwd: string,
  exists: (path: string) => boolean = existsSync,
): string[] | null {
  const dir = c.projectDir ? resolve(cwd, c.projectDir) : cwd;
  if (env.COMPOSE_FILE)
    return env.COMPOSE_FILE.split(env.COMPOSE_PATH_SEPARATOR || ":")
      .filter(Boolean)
      .map((f) => (isAbsolute(f) ? f : resolve(dir, f)));
  const base = DEFAULT_FILES.find((f) => exists(join(dir, f)));
  if (!base) return null;
  const dot = base.lastIndexOf(".");
  const override = `${base.slice(0, dot)}.override${base.slice(dot)}`;
  return [join(dir, base), ...(exists(join(dir, override)) ? [join(dir, override)] : [])];
}

/** The docker argv with `-f` options inserted right before the compose subcommand. */
export function withFiles(args: string[], c: ComposeCall, files: string[]): string[] {
  return [...args.slice(0, c.sub), ...files.flatMap((f) => ["-f", f]), ...args.slice(c.sub)];
}

type Table = Record<string, unknown>;
const table = (v: unknown): Table =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Table) : {};

export interface ComposeLease {
  runId: string;
  homeLabel: string;
  gpuIds: string[];
  gpuMode: "cdi" | "gpus";
  /** The run's CPU and memory lease; a service without a limit counts as 1 CPU / 1 GB. */
  cpus: number;
  memGB: number;
}

export interface ServiceUse {
  name: string;
  cpus: number | null;
  memGB: number | null;
  gpus: number;
  /** Leased cards bound to the service. */
  gpuIds?: string[];
}

export interface ComposeOverride {
  /** YAML (JSON flow style with compose merge tags). */
  text: string;
  services: ServiceUse[];
}

export class ComposeRefusal extends Error {}

const nanoCpus = (v: unknown): number | null => {
  const n = typeof v === "string" ? Number(v) : typeof v === "number" ? v : Number.NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
};

/** Compose's normalized memory value (bytes as a number or a numeric string) in GB. */
const bytesGB = (v: unknown): number | null => {
  const n = typeof v === "string" ? Number(v) : typeof v === "number" ? v : Number.NaN;
  return Number.isFinite(n) && n > 0 ? n / 1024 ** 3 : null;
};

const isGpu = (d: Table) =>
  (Array.isArray(d.capabilities) ? d.capabilities : []).some(
    (c) => c === "gpu" || (typeof c === "string" && c.startsWith("nvidia")),
  );

const GPU_DEVICE = /^(\/dev\/(nvidia|dri)|nvidia\.com\/)/;

/**
 * Ways to reach GPUs that bypass the reservation Orbit binds to the lease: privileged mode (every
 * host device), GPU device nodes or CDI names, and the NVIDIA runtime selecting cards by variable.
 */
function unmeteredGpus(svc: Table, reserved: boolean): string | null {
  if (svc.privileged === true) return "is privileged, which exposes every host device";
  const devices = (Array.isArray(svc.devices) ? svc.devices : []).map((d) =>
    typeof d === "string" ? d : String(table(d).source ?? ""),
  );
  const gpu = devices.find((d) => GPU_DEVICE.test(d));
  if (gpu) return `maps the GPU device ${gpu}; declare GPUs as a device reservation`;
  if (reserved) return null;
  const visible = table(svc.environment).NVIDIA_VISIBLE_DEVICES;
  if (
    svc.runtime === "nvidia" ||
    (typeof visible === "string" && !["void", "none", ""].includes(visible))
  )
    return "selects GPUs through the NVIDIA runtime; declare them as a device reservation";
  return null;
}

/** GPUs a normalized service asks for: -1 means all, 0 none. */
function gpuRequest(svc: Table): { count: number; rest: Table[] } {
  const reservations = table(table(table(svc.deploy).resources).reservations);
  const devices = (Array.isArray(reservations.devices) ? reservations.devices : []).map(table);
  const requests = [...devices.filter(isGpu), ...(Array.isArray(svc.gpus) ? svc.gpus : [])].map(
    table,
  );
  let count = 0;
  for (const r of requests) {
    const ids = Array.isArray(r.device_ids) ? r.device_ids.length : 0;
    const n = typeof r.count === "number" ? r.count : ids || -1;
    if (n < 0) return { count: -1, rest: devices.filter((d) => !isGpu(d)) };
    count += n;
  }
  return { count, rest: devices.filter((d) => !isGpu(d)) };
}

/**
 * The override for a resolved compose model (`docker compose config --format json`). Refuses GPU
 * requests beyond the cards given (`lease.gpuIds`: the run's cards not held by its other live
 * environments), GPU access that bypasses the reservation, and declared limits that do not fit.
 */
export function composeOverride(model: unknown, lease: ComposeLease): ComposeOverride {
  const labels = { [LABEL_PARENT]: lease.runId, [LABEL_HOME]: lease.homeLabel };
  const services: Record<string, string> = {};
  const uses: ServiceUse[] = [];
  for (const [name, raw] of Object.entries(table(table(model).services))) {
    const svc = table(raw);
    const limits = table(table(table(svc.deploy).resources).limits);
    const cpus = nanoCpus(limits.cpus) ?? nanoCpus(svc.cpus);
    const memGB = bytesGB(limits.memory) ?? bytesGB(svc.mem_limit);
    const { count, rest } = gpuRequest(svc);
    const unmetered = unmeteredGpus(svc, count !== 0);
    if (unmetered) throw new ComposeRefusal(`orbit: compose service ${name} ${unmetered}`);
    const gpus = count < 0 ? lease.gpuIds.length : count;
    if (count !== 0 && lease.gpuIds.length === 0)
      throw new ComposeRefusal(
        `orbit: compose service ${name} requests GPUs but none of this run's leased GPUs is free (leased GPUs held by its other environments are not shared)`,
      );
    if (gpus > lease.gpuIds.length)
      throw new ComposeRefusal(
        `orbit: compose service ${name} requests ${gpus} GPU(s); ${lease.gpuIds.length} of this run's leased GPUs are free`,
      );
    // Services of one environment share its cards, like compose itself (the lease counts their max).
    const ids = lease.gpuIds.slice(0, gpus);
    uses.push({ name, cpus, memGB, gpus, ...(ids.length ? { gpuIds: ids } : {}) });
    const parts = [`"labels": ${JSON.stringify({ ...labels, [LABEL_RUN]: "" })}`];
    if (count === 0) {
      // Like Orbit's own containers: no lease, no GPU through a default NVIDIA runtime.
      parts.push(`"environment": ${JSON.stringify({ NVIDIA_VISIBLE_DEVICES: "void" })}`);
    } else if (lease.gpuMode === "cdi") {
      const devices = ids.map((id) => `nvidia.com/gpu=${id}`);
      parts.push(`"devices": ${JSON.stringify(devices)}`);
      parts.push(
        `"deploy": {"resources": {"reservations": {"devices": !override ${JSON.stringify(rest)}}}}`,
      );
      if (svc.gpus !== undefined) parts.push(`"gpus": !reset []`);
    } else {
      const devices = [...rest, { driver: "nvidia", device_ids: ids, capabilities: ["gpu"] }];
      parts.push(
        `"deploy": {"resources": {"reservations": {"devices": !override ${JSON.stringify(devices)}}}}`,
      );
      if (svc.gpus !== undefined) parts.push(`"gpus": !reset []`);
    }
    services[name] = `{${parts.join(", ")}}`;
  }
  const cpus = uses.reduce((sum, s) => sum + (s.cpus ?? 1), 0);
  const memGB = uses.reduce((sum, s) => sum + (s.memGB ?? 1), 0);
  // Rounding in compose's normalization must not refuse a plan that fits exactly.
  if (cpus > lease.cpus + 1e-6 || memGB > lease.memGB + 1e-3)
    throw new ComposeRefusal(
      `orbit: compose project declares ${round(cpus)} CPUs / ${round(memGB)} GB (services without limits count 1 / 1); this run leased ${lease.cpus} / ${lease.memGB}`,
    );
  const owned = (kind: "networks" | "volumes") =>
    Object.entries(table(table(model)[kind]))
      .filter(([, v]) => !table(v).external)
      .map(([k]) => `${JSON.stringify(k)}: {"labels": ${JSON.stringify(labels)}}`);
  const sections = [
    `"services": {${Object.entries(services)
      .map(([k, v]) => `${JSON.stringify(k)}: ${v}`)
      .join(", ")}}`,
  ];
  const networks = owned("networks");
  const volumes = owned("volumes");
  if (networks.length) sections.push(`"networks": {${networks.join(", ")}}`);
  if (volumes.length) sections.push(`"volumes": {${volumes.join(", ")}}`);
  return { text: `{${sections.join(", ")}}\n`, services: uses };
}

const round = (n: number) => Math.round(n * 100) / 100;
