// The subset of Docker Compose that Harbor task environments use for service containers next to the
// Agent's (`main`): build/image, command, environment, limits, health checks, dependencies, networks
// and container hardening. Anything else is reported, so the task is listed as unsupported rather
// than run under different conditions.
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import {
  type Healthcheck,
  LeaseRole,
  type NetworkSpec,
  type ServiceSpec,
  type VolumeMount,
} from "../../../contracts/index.ts";

export interface ComposeOptions {
  /**
   * Allow `pid: host` / `cgroup: host` (a resource monitor watching sibling containers). It sees
   * every process on the machine, so the benchmark registration must opt in.
   */
  hostNamespaces?: boolean;
  /** Registration requirements apply even when Harbor interprets Compose itself. */
  registrationProblems?: string[];
}

export interface ComposePlan {
  services: ServiceSpec[];
  networks: NetworkSpec[];
  /** Networks `main` joins. */
  runNetworks: string[];
  /** Services `main` waits for. */
  dependsOn: string[];
  /** `main`'s own environment and working directory from the compose file. */
  env: Record<string, string>;
  workdir: string | null;
  /** Top-level named volumes, created per run. */
  volumes: string[];
  /** Volumes and the PID limit of `main`. */
  mainVolumes: VolumeMount[];
  mainPidsLimit: number | null;
  /** `main`'s own GPU reservation (`deploy`), its `x-gpu-memory-gb` and `shm_size`. */
  mainGpus: number;
  mainGpuMemGB: number | null;
  mainShmGB: number | null;
  /**
   * Who leases the GPUs that reservations without `x-orbit-role` share: `main`, or the service that
   * became their role. Null without such reservations.
   */
  sharedGpuOwner: string | null;
}

type Table = Record<string, unknown>;
const isTable = (v: unknown): v is Table =>
  Boolean(v) && typeof v === "object" && !Array.isArray(v);
const NAME = /^[a-z0-9]([a-z0-9_-]{0,40}[a-z0-9])?$/;

/** Keys Orbit maps; `expose` and `pull_policy` change nothing for containers on a private network. */
const MAIN_KEYS = new Set([
  "deploy",
  "shm_size",
  "x-gpu-memory-gb",
  "build",
  "image",
  "command",
  "environment",
  "working_dir",
  "depends_on",
  "networks",
  "expose",
  "volumes",
  "pids_limit",
]);
const SERVICE_KEYS = new Set([
  "entrypoint",
  "build",
  "image",
  "command",
  "environment",
  "working_dir",
  "cpus",
  "mem_limit",
  "healthcheck",
  "depends_on",
  "networks",
  "expose",
  "pull_policy",
  "init",
  "read_only",
  "tmpfs",
  "cap_add",
  "cap_drop",
  "security_opt",
  "pids_limit",
  "shm_size",
  "volumes",
  "restart",
  "pid",
  "cgroup",
  "network_mode",
  "deploy",
  "x-orbit-role",
  "x-gpu-memory-gb",
]);

/** Only explicit NVIDIA GPU reservations are translated; all other deploy semantics fail closed. */
function gpuReservation(
  s: Table,
  problems: string[],
  label: string,
): Pick<ServiceSpec, "role" | "gpus" | "gpuMemGB"> {
  const out: Pick<ServiceSpec, "role" | "gpus" | "gpuMemGB"> = {};
  if (s["x-orbit-role"] !== undefined) {
    const role = LeaseRole.safeParse(s["x-orbit-role"]);
    if (!role.success || role.data === "main")
      problems.push(`${label}: x-orbit-role must be a valid role other than main`);
    else out.role = role.data;
  }
  const section = (v: unknown, key: string, path: string): unknown => {
    if (!isTable(v)) {
      problems.push(`${label}: ${path} must be a mapping`);
      return undefined;
    }
    for (const k of Object.keys(v))
      if (k !== key) problems.push(`${label}: ${path}.${k} is not supported`);
    if (v[key] === undefined) problems.push(`${label}: ${path}.${key} is required`);
    return v[key];
  };
  if (s.deploy !== undefined) {
    const resources = section(s.deploy, "resources", "deploy");
    const reservations =
      resources === undefined ? undefined : section(resources, "reservations", "deploy.resources");
    const devices =
      reservations === undefined
        ? undefined
        : section(reservations, "devices", "deploy.resources.reservations");
    if (devices !== undefined) {
      const path = "deploy.resources.reservations.devices";
      if (!Array.isArray(devices) || devices.length !== 1 || !isTable(devices[0]))
        problems.push(`${label}: ${path} requires exactly one NVIDIA GPU reservation`);
      else {
        const device = devices[0];
        for (const key of Object.keys(device))
          if (!["driver", "count", "capabilities"].includes(key))
            problems.push(`${label}: ${path}.${key} is not supported`);
        const count =
          typeof device.count === "string" && /^\d+$/.test(device.count)
            ? Number(device.count)
            : device.count;
        if (device.driver !== "nvidia") problems.push(`${label}: ${path}.driver must be nvidia`);
        if (typeof count !== "number" || !Number.isSafeInteger(count) || count <= 0)
          problems.push(
            `${label}: ${path}.count must be a positive integer (all and device_ids are not supported)`,
          );
        else out.gpus = count;
        if (
          !Array.isArray(device.capabilities) ||
          device.capabilities.length !== 1 ||
          device.capabilities[0] !== "gpu"
        )
          problems.push(`${label}: ${path}.capabilities must be [gpu]`);
      }
    }
  }
  if (s["x-gpu-memory-gb"] !== undefined) {
    const raw = s["x-gpu-memory-gb"];
    const memory = typeof raw === "string" && /^\d+(?:\.\d+)?$/.test(raw) ? Number(raw) : raw;
    if (typeof memory !== "number" || !Number.isFinite(memory) || memory <= 0)
      problems.push(`${label}: x-gpu-memory-gb must be a positive number`);
    else out.gpuMemGB = memory;
    if (!out.gpus) problems.push(`${label}: x-gpu-memory-gb needs a GPU reservation`);
  }
  return out;
}

/**
 * Service `volumes`: a top-level named volume, or a host path relative to the compose file (bind).
 * Short (`src:target[:ro]`) and long (`{type, source, target, read_only}`) syntax.
 */
function volumesOf(
  v: unknown,
  named: Set<string>,
  envDir: string,
  problems: string[],
  label: string,
): { volumes: VolumeMount[]; binds: { source: string; target: string; mode: "ro" | "rw" }[] } {
  const volumes: VolumeMount[] = [];
  const binds: { source: string; target: string; mode: "ro" | "rw" }[] = [];
  for (const raw of Array.isArray(v) ? v : []) {
    let source: string | undefined;
    let target: string | undefined;
    let ro = false;
    if (typeof raw === "string") {
      const parts = raw.split(":");
      [source, target] = parts;
      const mode = parts[2];
      if (parts.length > 3 || (mode && mode !== "ro" && mode !== "rw")) {
        problems.push(`${label}: volume ${raw} is not supported`);
        continue;
      }
      ro = mode === "ro";
    } else if (isTable(raw)) {
      const extra = Object.keys(raw).filter(
        (k) => !["type", "source", "target", "read_only"].includes(k),
      );
      if (extra.length || (raw.type !== "volume" && raw.type !== "bind")) {
        problems.push(`${label}: volume ${JSON.stringify(raw)} is not supported`);
        continue;
      }
      source = typeof raw.source === "string" ? raw.source : undefined;
      target = typeof raw.target === "string" ? raw.target : undefined;
      ro = raw.read_only === true;
    }
    if (!source || !target?.startsWith("/")) {
      problems.push(
        `${label}: volume ${JSON.stringify(raw)} needs a source and an absolute target`,
      );
      continue;
    }
    const mode = ro ? "ro" : "rw";
    if (named.has(source)) volumes.push({ volume: source, target, mode });
    else if (source.startsWith(".") || source.startsWith("/")) {
      const path = isAbsolute(source) ? source : resolve(envDir, source);
      if (!path.startsWith(`${resolve(envDir)}/`))
        problems.push(`${label}: bind ${source} leaves the task environment directory`);
      else if (!existsSync(path)) problems.push(`${label}: bind source ${source} not found`);
      else binds.push({ source: path, target, mode });
    } else problems.push(`${label}: volume ${source} is not declared at the top level`);
  }
  return { volumes, binds };
}

export function composeFile(envDir: string): string | null {
  for (const f of ["docker-compose.yaml", "docker-compose.yml"])
    if (existsSync(join(envDir, f))) return join(envDir, f);
  return null;
}

/**
 * `${VAR}`, `${VAR:-default}`, `${VAR-default}` and `$$` as Compose interpolates them; unknown
 * variables without a default are reported (Compose would use an empty string).
 */
export function interpolate(text: string, vars: Record<string, string>, problems: string[]) {
  return text.replace(
    /\$\$|\$\{([A-Za-z_][A-Za-z0-9_]*)(?:(:?-)([^}]*))?\}|\$([A-Za-z_][A-Za-z0-9_]*)/g,
    (m, braced?: string, op?: string, def?: string, bare?: string) => {
      if (m === "$$") return "$";
      const name = (braced ?? bare) as string;
      const v = vars[name];
      if (op === ":-" && !v) return def ?? "";
      if (op === "-" && v === undefined) return def ?? "";
      if (v === undefined) {
        problems.push(`compose variable \${${name}} is not set`);
        return "";
      }
      return v;
    },
  );
}

const deepInterpolate = (v: unknown, vars: Record<string, string>, problems: string[]): unknown => {
  if (typeof v === "string") return interpolate(v, vars, problems);
  if (Array.isArray(v)) return v.map((x) => deepInterpolate(x, vars, problems));
  if (isTable(v))
    return Object.fromEntries(
      Object.entries(v).map(([k, x]) => [k, deepInterpolate(x, vars, problems)]),
    );
  return v;
};

/** Compose durations: `1m30s`, `5s`, `500ms`, or a number of seconds. */
export function durationSec(v: unknown): number | null {
  if (typeof v === "number") return v;
  if (typeof v !== "string" || !v.trim()) return null;
  let total = 0;
  let rest = v.trim();
  const unit: Record<string, number> = { h: 3600, m: 60, s: 1, ms: 0.001, us: 1e-6, ns: 1e-9 };
  while (rest) {
    const m = /^(\d+(?:\.\d+)?)(ms|us|ns|h|m|s)/.exec(rest);
    if (!m) return null;
    total += Number(m[1]) * (unit[m[2] as string] as number);
    rest = rest.slice(m[0].length);
  }
  return total;
}

/** Compose byte sizes (`12g`, `4096m`, `4096M`, `512mb`, bytes) in GB. */
export function sizeGB(v: unknown): number | null {
  if (typeof v === "number") return v / 1024 ** 3;
  if (typeof v !== "string") return null;
  const m = /^(\d+(?:\.\d+)?)\s*([kmgt]?)b?$/i.exec(v.trim());
  if (!m) return null;
  const pow = { "": 0, k: 1, m: 2, g: 3, t: 4 }[(m[2] as string).toLowerCase()] as number;
  return (Number(m[1]) * 1024 ** pow) / 1024 ** 3;
}

function envOf(v: unknown, problems: string[], label: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (Array.isArray(v)) {
    for (const x of v) {
      const s = String(x);
      const i = s.indexOf("=");
      if (i < 0) problems.push(`${label}: environment entry ${s} without a value`);
      else out[s.slice(0, i)] = s.slice(i + 1);
    }
  } else if (isTable(v)) {
    for (const [k, x] of Object.entries(v)) {
      if (x === null) problems.push(`${label}: environment ${k} without a value`);
      else out[k] = String(x);
    }
  }
  return out;
}

const strings = (v: unknown): string[] =>
  Array.isArray(v) ? v.map(String) : typeof v === "string" ? [v] : [];

/** Compose `command`: a list, or a string split on whitespace when it has no quotes. */
function command(v: unknown, problems: string[], label: string): string[] | undefined {
  if (v === undefined || v === null) return undefined;
  if (Array.isArray(v)) return v.map(String);
  const s = String(v);
  if (/["'\\]/.test(s)) {
    problems.push(`${label}: quoted string commands are not supported (use a list)`);
    return undefined;
  }
  return s.split(/\s+/).filter(Boolean);
}

function healthcheck(v: unknown, problems: string[], label: string): Healthcheck | undefined {
  if (!isTable(v) || v.disable === true) return undefined;
  const test = v.test;
  let cmd: string[] | null = null;
  if (typeof test === "string") cmd = ["/bin/sh", "-c", test];
  else if (Array.isArray(test) && test[0] === "CMD") cmd = test.slice(1).map(String);
  else if (Array.isArray(test) && test[0] === "CMD-SHELL")
    cmd = ["/bin/sh", "-c", String(test[1] ?? "")];
  else if (Array.isArray(test) && test[0] === "NONE") return undefined;
  if (!cmd?.length) {
    problems.push(`${label}: healthcheck test is not supported`);
    return undefined;
  }
  return {
    command: cmd,
    intervalSec: durationSec(v.interval) ?? 30,
    timeoutSec: durationSec(v.timeout) ?? 30,
    startPeriodSec: durationSec(v.start_period) ?? 0,
    retries: typeof v.retries === "number" ? v.retries : 3,
  };
}

/** `depends_on` names; only the started and healthy conditions are supported. */
function dependsOn(v: unknown, problems: string[], label: string): string[] {
  if (Array.isArray(v)) return v.map(String);
  if (!isTable(v)) return [];
  for (const [k, c] of Object.entries(v)) {
    const cond = isTable(c) ? (c.condition ?? "service_started") : "service_started";
    if (cond !== "service_started" && cond !== "service_healthy")
      problems.push(`${label}: depends_on ${k} condition ${String(cond)} is not supported`);
  }
  return Object.keys(v);
}

const networkList = (v: unknown): string[] =>
  Array.isArray(v) ? v.map(String) : isTable(v) ? Object.keys(v) : ["default"];

/**
 * Translate `environment/docker-compose.yaml` into Orbit services. `vars` are what Harbor
 * interpolates with (CONTEXT_DIR, CPUS, MEMORY and the task environment's variables).
 */
export function parseCompose(
  file: string,
  envDir: string,
  mainDockerfile: string | null,
  mainImage: string | null,
  vars: Record<string, string>,
  problems: string[],
  options: ComposeOptions = {},
): ComposePlan {
  const plan: ComposePlan = {
    services: [],
    networks: [],
    runNetworks: ["default"],
    dependsOn: [],
    env: {},
    workdir: null,
    volumes: [],
    mainVolumes: [],
    mainPidsLimit: null,
    mainGpus: 0,
    mainGpuMemGB: null,
    mainShmGB: null,
    sharedGpuOwner: null,
  };
  let doc: unknown;
  try {
    doc = parseYaml(readFileSync(file, "utf8"));
  } catch (e) {
    problems.push(`docker-compose.yaml: ${(e as Error).message.split("\n")[0]}`);
    return plan;
  }
  const top = deepInterpolate(isTable(doc) ? doc : {}, vars, problems) as Table;
  for (const k of Object.keys(top))
    if (!["services", "networks", "volumes", "name", "version"].includes(k) && !k.startsWith("x-"))
      problems.push(`compose top-level ${k} is not supported`);
  const nets = isTable(top.networks) ? top.networks : {};
  for (const [name, cfg] of Object.entries(nets)) {
    const c = isTable(cfg) ? cfg : {};
    for (const k of Object.keys(c))
      if (k !== "internal") problems.push(`compose network ${name}: ${k} is not supported`);
    if (!NAME.test(name)) problems.push(`compose network name ${name} is not supported`);
    plan.networks.push({ name, internal: c.internal === true });
  }
  const vols = isTable(top.volumes) ? top.volumes : {};
  for (const [name, cfg] of Object.entries(vols)) {
    // Only plain per-project volumes: external, driver or named-elsewhere ones are shared state.
    if (isTable(cfg) && Object.keys(cfg).length)
      problems.push(`compose volume ${name}: ${Object.keys(cfg).join(", ")} is not supported`);
    if (!NAME.test(name)) problems.push(`compose volume name ${name} is not supported`);
    plan.volumes.push(name);
  }
  const named = new Set(plan.volumes);
  const services = isTable(top.services) ? top.services : {};
  for (const [name, raw] of Object.entries(services)) {
    const s = isTable(raw) ? raw : {};
    const label = `compose service ${name}`;
    if (!options.hostNamespaces && (s.pid === "host" || s.cgroup === "host"))
      (options.registrationProblems ?? problems).push(
        `${label}: sharing the host PID/cgroup namespace needs -c hostNamespaces=allow`,
      );
    if (name === "main") {
      for (const k of Object.keys(s))
        if (!MAIN_KEYS.has(k)) problems.push(`${label}: ${k} is not supported`);
      if (s.build !== undefined) {
        const b = buildOf(s.build, envDir);
        if (!mainDockerfile || b.dockerfile !== resolve(mainDockerfile))
          problems.push(`${label}: a build other than environment/Dockerfile is not supported`);
      }
      // Harbor tasks repeat their prebuilt [environment] docker_image here.
      if (s.image !== undefined && s.image !== mainImage)
        problems.push(`${label}: an image other than [environment] docker_image is not supported`);
      plan.env = envOf(s.environment, problems, label);
      plan.workdir = typeof s.working_dir === "string" ? s.working_dir : null;
      plan.dependsOn = dependsOn(s.depends_on, problems, label);
      plan.runNetworks = networkList(s.networks);
      const mv = volumesOf(s.volumes, named, envDir, problems, label);
      plan.mainVolumes = mv.volumes;
      if (mv.binds.length) problems.push(`${label}: bind mounts are not supported`);
      if (typeof s.pids_limit === "number") plan.mainPidsLimit = s.pids_limit;
      if (s["x-orbit-role"] !== undefined)
        problems.push(`${label}: x-orbit-role is not supported (main is the run's own role)`);
      const gpu = gpuReservation({ ...s, "x-orbit-role": undefined }, problems, label);
      plan.mainGpus = gpu.gpus ?? 0;
      plan.mainGpuMemGB = gpu.gpuMemGB ?? null;
      if (s.shm_size !== undefined) {
        const gb = sizeGB(s.shm_size);
        if (gb) plan.mainShmGB = gb;
        else problems.push(`${label}: shm_size ${String(s.shm_size)} is not a size`);
      }
      continue;
    }
    for (const k of Object.keys(s))
      if (!SERVICE_KEYS.has(k)) problems.push(`${label}: ${k} is not supported`);
    if (!NAME.test(name)) {
      problems.push(`${label}: the name is not a lowercase DNS label`);
      continue;
    }
    const svc: ServiceSpec = {
      name,
      env: envOf(s.environment, problems, label),
      dependsOn: dependsOn(s.depends_on, problems, label),
      networks: networkList(s.networks),
      init: s.init === true,
      readOnly: s.read_only === true,
      tmpfs: strings(s.tmpfs),
      capAdd: strings(s.cap_add),
      capDrop: strings(s.cap_drop),
      securityOpt: strings(s.security_opt),
      collect: [],
      ...volumesOf(s.volumes, named, envDir, problems, label),
      hostPid: false,
      hostCgroup: false,
      noNetwork: false,
      gpuFeatures: [],
      devices: [],
      ...gpuReservation(s, problems, label),
    };
    if (s.restart !== undefined) {
      const r = String(s.restart);
      if (/^(no|always|unless-stopped|on-failure(:\d+)?)$/.test(r)) svc.restart = r;
      else problems.push(`${label}: restart ${r} is not supported`);
    }
    for (const [key, field] of [
      ["pid", "hostPid"],
      ["cgroup", "hostCgroup"],
    ] as const) {
      if (s[key] === undefined) continue;
      if (s[key] !== "host") problems.push(`${label}: ${key} ${String(s[key])} is not supported`);
      else if (options.hostNamespaces) svc[field] = true;
    }
    if (s.network_mode !== undefined) {
      if (s.network_mode !== "none")
        problems.push(`${label}: network_mode ${String(s.network_mode)} is not supported`);
      else if (s.networks !== undefined)
        problems.push(`${label}: network_mode none with networks is not supported`);
      else {
        svc.noNetwork = true;
        svc.networks = [];
      }
    }
    if (s.build !== undefined) {
      const b = buildOf(s.build, envDir);
      if (!existsSync(b.dockerfile)) problems.push(`${label}: ${b.dockerfile} not found`);
      svc.dockerfile = b.dockerfile;
      svc.context = b.context;
    } else if (typeof s.image === "string") svc.image = s.image;
    else problems.push(`${label}: needs build or image`);
    const cmd = command(s.command, problems, label);
    if (cmd) svc.command = cmd;
    if (s.entrypoint !== undefined) {
      // Docker takes one executable; the rest of a list entrypoint goes before the command. As in
      // Compose, setting an entrypoint drops the image's default command.
      const entry = command(s.entrypoint, problems, label);
      if (entry?.length) {
        svc.entrypoint = entry[0] as string;
        svc.command = [...entry.slice(1), ...(cmd ?? [])];
        if (!svc.command.length) delete svc.command;
      } else if (entry) problems.push(`${label}: an empty entrypoint is not supported`);
    }
    if (typeof s.working_dir === "string") svc.workdir = s.working_dir;
    const cpus = typeof s.cpus === "string" ? Number(s.cpus) : s.cpus;
    if (typeof cpus === "number" && Number.isFinite(cpus) && cpus > 0) svc.cpus = cpus;
    else if (s.cpus !== undefined)
      problems.push(`${label}: cpus ${String(s.cpus)} is not a number`);
    if (s.mem_limit !== undefined) {
      const gb = sizeGB(s.mem_limit);
      if (gb) svc.memGB = gb;
      else problems.push(`${label}: mem_limit ${String(s.mem_limit)} is not a size`);
    }
    const h = healthcheck(s.healthcheck, problems, label);
    if (h) svc.healthcheck = h;
    if (typeof s.pids_limit === "number") svc.pidsLimit = s.pids_limit;
    if (s.shm_size !== undefined) {
      const gb = sizeGB(s.shm_size);
      if (gb) svc.shmGB = gb;
      else problems.push(`${label}: shm_size ${String(s.shm_size)} is not a size`);
    }
    if (svc.role && plan.services.some((x) => x.role === svc.role))
      problems.push(`${label}: x-orbit-role ${svc.role} is already assigned to another service`);
    plan.services.push(svc);
  }
  shareGpus(plan, problems);
  // Compose refuses to wait for the health of a service without a health check.
  for (const [name, raw] of Object.entries(services)) {
    const d = isTable(raw) ? raw.depends_on : undefined;
    if (!isTable(d)) continue;
    for (const [dep, c] of Object.entries(d))
      if (
        isTable(c) &&
        c.condition === "service_healthy" &&
        !plan.services.find((x) => x.name === dep)?.healthcheck
      )
        problems.push(
          `compose service ${name}: depends on ${dep} being healthy, but it has no healthcheck`,
        );
  }
  return plan;
}

/**
 * Reservations without `x-orbit-role` follow Compose on one host: every `count: N` reservation gets
 * the same first N cards. Orbit leases them once, for `main` when it reserves, else for the first
 * reserving service outside the host namespaces (it becomes a role of that name); the others (e.g. a
 * resource monitor measuring that GPU) see the same cards through `gpusOf`. A reservation with
 * `x-orbit-role` keeps its own cards.
 */
function shareGpus(plan: ComposePlan, problems: string[]): void {
  const members = plan.services.filter((s) => !s.role && (s.gpus ?? 0) > 0);
  if (!members.length && !plan.mainGpus) return;
  if (!members.length) {
    plan.sharedGpuOwner = "main";
    return;
  }
  const counts = new Set([
    ...members.map((s) => s.gpus),
    ...(plan.mainGpus ? [plan.mainGpus] : []),
  ]);
  if (counts.size > 1)
    problems.push("compose GPU reservations without x-orbit-role must request the same count");
  const memory = [plan.mainGpuMemGB ?? 0, ...members.map((s) => s.gpuMemGB ?? 0)].reduce(
    (a, b) => a + b,
    0,
  );
  let owner: ServiceSpec | undefined;
  if (!plan.mainGpus) {
    owner = members.find((s) => !s.hostPid && !s.hostCgroup);
    if (!owner) {
      problems.push(
        "compose GPU reservations without x-orbit-role need main or a service outside the host namespaces to own them",
      );
      return;
    }
    if (
      !LeaseRole.safeParse(owner.name).success ||
      plan.services.some((s) => s.role === owner?.name)
    )
      problems.push(`compose service ${owner.name}: cannot become the GPU role (use x-orbit-role)`);
    owner.role = owner.name;
    if (memory) owner.gpuMemGB = memory;
  } else if (memory) plan.mainGpuMemGB = memory;
  const of = owner?.role ?? "main";
  plan.sharedGpuOwner = of;
  for (const s of members) {
    if (s === owner) continue;
    delete s.gpus;
    delete s.gpuMemGB;
    s.gpusOf = of;
  }
}

/** Compose `build`: a context path, or `{context, dockerfile}`; relative to the compose file. */
function buildOf(v: unknown, envDir: string): { context: string; dockerfile: string } {
  const b = isTable(v) ? v : { context: v };
  const ctx = typeof b.context === "string" ? b.context : ".";
  const context = isAbsolute(ctx) ? ctx : resolve(envDir, ctx);
  const df = typeof b.dockerfile === "string" ? b.dockerfile : "Dockerfile";
  return { context, dockerfile: isAbsolute(df) ? df : resolve(context, df) };
}
