// Harbor task format: <task>/{task.toml, instruction.md, environment/, tests/, solution/}. This file
// reads a task into what Orbit needs to run it under either runtime; settings Orbit cannot honour mark
// the task unsupported instead of being ignored, so scores keep the task's conditions.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, relative, sep } from "node:path";
import { parse as parseToml } from "smol-toml";
import type { BenchTask } from "../../../contracts/index.ts";
import { type ComposePlan, composeFile, parseCompose } from "./compose.ts";
import { extensionOf } from "./extensions.ts";

export interface Artifact {
  /** Absolute path in the solve container. */
  source: string;
  /** Absolute path in the verifier container. */
  destination: string;
  /** Harbor's convention directory: always carried across, empty when nothing was written. */
  optional?: boolean;
  /** A compose service other than `main` the file comes from. */
  service?: string;
  exclude?: string[];
}

/** Harbor copies this directory from the solve to the verifier environment without a declaration. */
export const CONVENTION_ARTIFACTS = "/logs/artifacts";

function withConvention(artifacts: Artifact[]): Artifact[] {
  if (artifacts.some((a) => a.source === CONVENTION_ARTIFACTS)) return artifacts;
  const convention = {
    source: CONVENTION_ARTIFACTS,
    destination: CONVENTION_ARTIFACTS,
    optional: true,
  };
  return [...artifacts, convention];
}

/** A prebuilt image, or a Dockerfile built with its directory as context. */
export type HarborImage = { image: string } | { dockerfile: string };

export interface HarborTask {
  id: string;
  dir: string;
  title: string | null;
  supported: boolean;
  reason: string | null;
  artifacts: Artifact[];
  /** Service containers from environment/docker-compose.yaml. */
  compose: ComposePlan | null;
  /** `[[verifier.collect]]`: commands run before artifacts are collected. */
  hooks: { service?: string; command: string; timeoutSec: number }[];
  agentTimeoutSec: number | null;
  agentUser?: string;
  verifierTimeoutSec: number | null;
  env: Resources & {
    network: boolean;
    vars: Record<string, string>;
    image: HarborImage | null;
    workdir: string | null;
  };
  solutionEnv: Record<string, string>;
  verifier: Resources & {
    network: boolean;
    vars: Record<string, string>;
    mode: "separate" | "shared";
    image: HarborImage | null;
    /** The verifier image has /tests itself (tests/Dockerfile or its own image); else tests/ is mounted. */
    bundledTests: boolean;
    workdir: string | null;
  };
  tags: Record<string, string>;
  /** Conditions that differ from Harbor's, allowed by the registration and recorded on trials. */
  deviations: string[];
  /** The Orbit extension serving this task's Harbor organisation (`extensions.ts`), if any. */
  extension: string | null;
  /** `[[steps]]` of a multi-step task (0 for a single-step task). */
  steps: number;
  /** Method kinds the task admits under the registration's runtime, when fewer than all. */
  methodLimit?: BenchTask["methodLimit"];
}

/** Registration options of the built-in harbor adapter (`orbit bench add -c KEY=VALUE`). */
export interface HarborOptions {
  /** `allow`: compose `pid: host` / `cgroup: host` (resource monitors). */
  hostNamespaces?: string;
  /** `public`: run an `allowlist` agent network as public internet (a recorded deviation). */
  allowlistNetwork?: string;
  /** `any`: do not enforce solve/verifier `gpu_types` (a recorded deviation for each phase). */
  gpuTypes?: string;
  /**
   * Deprecated (design §7.7): accepted so older registrations keep working; `category` stays a
   * recorded condition so their jobs remain comparable, but neither changes what Orbit does.
   */
  category?: string;
  profiles?: string;
  /**
   * `official` runs each trial as one official Harbor Trial in a process Run (official-runtime.ts);
   * legacy registrations without a runtime keep `orbit`. Jobs never mix runtimes.
   */
  runtime?: string;
  /** Absolute path of the Python that has Harbor installed (official runtime). */
  harborPython?: string;
  /** Installed distribution version captured by the preparation recipe. */
  harborVersion?: string;
}

const HARBOR_CONFIG = new Set([
  "hostNamespaces",
  "allowlistNetwork",
  "gpuTypes",
  "category",
  "profiles",
  "runtime",
  "harborPython",
  "harborVersion",
]);

export function harborOptions(config: Record<string, string>): HarborOptions {
  const unknown = Object.keys(config).filter((k) => !HARBOR_CONFIG.has(k));
  if (unknown.length) throw new Error(`unknown harbor config: ${unknown.join(", ")}`);
  if (config.hostNamespaces && config.hostNamespaces !== "allow")
    throw new Error("hostNamespaces must be allow");
  if (config.allowlistNetwork && config.allowlistNetwork !== "public")
    throw new Error("allowlistNetwork must be public");
  if (config.gpuTypes && config.gpuTypes !== "any") throw new Error("gpuTypes must be any");
  if (config.runtime !== undefined && config.runtime !== "orbit" && config.runtime !== "official")
    throw new Error("runtime must be orbit or official");
  if (config.runtime === "official" && !config.harborPython?.startsWith("/"))
    throw new Error(
      "the official runtime needs -c harborPython=<absolute path to Harbor's Python>",
    );
  if (config.harborPython && config.runtime !== "official")
    throw new Error("harborPython is only used by the official runtime");
  if (
    config.harborVersion !== undefined &&
    (config.runtime !== "official" || !config.harborVersion.trim())
  )
    throw new Error("harborVersion requires the official runtime and a non-empty version");
  return config;
}

interface Resources {
  cpus: number;
  memGB: number;
  gpus: number;
  gpuModels?: string[];
}

/** GPU models any of which Harbor may provision for the specified environment. */
function gpuTypes(v: unknown, problems: string[], label = "[environment]"): string[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || !v.every((x) => typeof x === "string" && x.trim() && x.length <= 40)) {
    problems.push(`${label} gpu_types must be a list of GPU model names`);
    return [];
  }
  return [...new Set(v.map((x) => (x as string).trim()))].slice(0, 16);
}

export type Table = Record<string, unknown>;
export const table = (v: unknown): Table => (v && typeof v === "object" ? (v as Table) : {});
export const num = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) ? v : null;
export const str = (v: unknown): string | null => (typeof v === "string" ? v : null);

/** A whole-value `${VAR:-default}` / `${VAR-default}` template; Orbit uses the default. */
const DEFAULTED = /^\$\{[A-Za-z_][A-Za-z0-9_]*:?-([^}]*)\}$/;

function vars(v: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, x] of Object.entries(table(v))) {
    const m = DEFAULTED.exec(String(x));
    out[k] = m ? (m[1] as string) : String(x);
  }
  return out;
}

function resources(t: Table, fallback?: Resources): Resources {
  return {
    cpus: num(t.cpus) ?? fallback?.cpus ?? 2,
    memGB: (num(t.memory_mb) ?? (fallback ? fallback.memGB * 1024 : 4096)) / 1024,
    gpus: num(t.gpus) ?? fallback?.gpus ?? 0,
  };
}

const trimSlash = (p: string) => (p.length > 1 ? p.replace(/\/+$/, "") : p);

/** `artifacts` entries: strings, or `{source, destination?, exclude?, service?}` tables. */
export function parseArtifacts(v: unknown): { artifacts: Artifact[]; skipped: string[] } {
  const artifacts: Artifact[] = [];
  const skipped: string[] = [];
  for (const a of Array.isArray(v) ? v : []) {
    if (typeof a === "string") {
      artifacts.push({ source: trimSlash(a), destination: trimSlash(a) });
      continue;
    }
    const t = table(a);
    const source = str(t.source);
    if (!source) continue;
    const exclude = Array.isArray(t.exclude) ? t.exclude : [];
    const service = str(t.service);
    // `exclude = ["*"]` placeholders carry nothing.
    if (exclude.includes("*")) {
      skipped.push(source);
      continue;
    }
    const dest = str(t.destination);
    artifacts.push({
      source: trimSlash(source),
      destination: trimSlash(dest?.startsWith("/") ? dest : source),
      ...(service && service !== "main" ? { service } : {}),
      ...(exclude.length
        ? { exclude: exclude.filter((x): x is string => typeof x === "string") }
        : {}),
    });
  }
  return { artifacts, skipped };
}

const hasCompose = (d: string) =>
  existsSync(join(d, "docker-compose.yaml")) || existsSync(join(d, "docker-compose.yml"));
const nonEmpty = (v: unknown) =>
  v !== undefined && v !== null && !(Array.isArray(v) && v.length === 0) && v !== "";

/**
 * Harbor's verifier mode: explicit `environment_mode`, else `separate` when `[verifier.environment]`
 * is given, else `shared`.
 */
export function verifierMode(verifier: Table): string {
  return str(verifier.environment_mode) ?? ("environment" in verifier ? "separate" : "shared");
}

/**
 * Harbor's network policy for a phase: the phase's own `network_mode`, else its environment's
 * (`allow_internet = false` is the deprecated spelling of `no-network`), defaulting to public.
 */
function networkMode(
  phase: Table,
  env: Table,
  problems: string[],
  label: string,
  opts: HarborOptions = {},
  deviations: string[] = [],
): boolean {
  const legacy = env.allow_internet === false ? "no-network" : "public";
  const mode = str(phase.network_mode) ?? str(env.network_mode) ?? legacy;
  if (mode === "public") return true;
  if (mode === "no-network") return false;
  // Harbor filters allowlisted egress itself; the phase is not public internet.
  if (mode === "allowlist" && opts.runtime === "official") return false;
  if (mode === "allowlist" && opts.allowlistNetwork === "public") {
    deviations.push(`${label} network: allowlist run as public internet (no egress filter)`);
    return true;
  }
  problems.push(
    `${label}-phase network_mode "${mode}" is not supported${mode === "allowlist" ? " (register with -c allowlistNetwork=public to run it as public, recorded as a deviation)" : ""}`,
  );
  return true;
}

/** `[[verifier.collect]]` entries as run hooks (in `main` or a compose service). */
function collectHooks(
  v: unknown,
  compose: ComposePlan | null,
  problems: string[],
  limits: string[],
) {
  const out: HarborTask["hooks"] = [];
  for (const raw of Array.isArray(v) ? v : []) {
    const t = table(raw);
    const command = str(t.command);
    const service = str(t.service) ?? "main";
    if (!command) {
      problems.push("[[verifier.collect]] without a command");
      continue;
    }
    if (nonEmpty(t.user)) limits.push("[[verifier.collect]] user is not supported");
    if (service !== "main" && !compose?.services.some((x) => x.name === service))
      problems.push(`[[verifier.collect]] names unknown service ${service}`);
    out.push({
      ...(service !== "main" ? { service } : {}),
      command,
      timeoutSec: num(t.timeout_sec) ?? 60,
    });
  }
  return out;
}

function workdir(env: Table, problems: string[]): string | null {
  const w = str(env.workdir);
  if (w && !w.startsWith("/")) problems.push(`workdir "${w}" is not an absolute path`);
  return w?.startsWith("/") ? w : null;
}

/**
 * Settings that change the task's conditions if ignored: `problems` no Harbor runtime here can honour,
 * `limits` only Orbit's own runtime cannot (the official Harbor runtime implements them).
 */
function unsupportedSettings(toml: Table): { problems: string[]; limits: string[] } {
  const environment = table(toml.environment);
  const agent = table(toml.agent);
  const verifier = table(toml.verifier);
  const verifierEnv = table(verifier.environment);
  const out: string[] = [];
  const limits: string[] = [];
  const check = (cond: boolean, what: string, into = out) =>
    cond && into.push(`${what} is not supported`);
  for (const [label, env] of [
    ["[environment]", environment],
    ["[verifier.environment]", verifierEnv],
  ] as const) {
    check((str(env.os) ?? "linux").toLowerCase() !== "linux", `${label} os "${str(env.os)}"`);
    check(nonEmpty(env.tpu), `${label} tpu`);
    for (const k of ["mcp_servers", "skills_dir", "healthcheck"])
      check(nonEmpty(env[k]), `${label} ${k}`, limits);
  }
  check(
    nonEmpty(agent.user) &&
      (typeof agent.user !== "string" || !/^[a-z_][a-z0-9_-]{0,31}$/.test(agent.user)),
    "[agent] user (expected an existing image account name)",
    limits,
  );
  check(nonEmpty(verifier.user), "[verifier] user", limits);
  check(nonEmpty(toml.steps), "[[steps]] (multi-step tasks)", limits);
  const tables: [string, unknown][] = [
    ["[environment.env]", environment.env],
    ["[verifier.env]", verifier.env],
    ["[verifier.environment.env]", verifierEnv.env],
    ["[solution.env]", table(toml.solution).env],
  ];
  for (const [label, v] of tables)
    check(
      Object.values(table(v)).some((x) => String(x).includes("${") && !DEFAULTED.test(String(x))),
      `${label} \${VAR} template without a default`,
    );
  return { problems: out, limits };
}

/** The solve image: `docker_image` (Harbor prefers it), else environment/Dockerfile. */
function solveImage(
  dir: string,
  environment: Table,
  problems: string[],
  limits: string[],
): HarborImage | null {
  const envDir = join(dir, "environment");
  const image = str(environment.docker_image);
  const dockerfile = join(envDir, "Dockerfile");
  if (image) {
    // Harbor uploads the environment directory into prebuilt images that have no build spec.
    const files = existsSync(envDir) ? readdirSync(envDir) : [];
    if (!existsSync(dockerfile) && !hasCompose(envDir) && files.length > 0)
      limits.push("docker_image with environment files but no Dockerfile is not supported");
    return { image };
  }
  if (existsSync(dockerfile)) return { dockerfile };
  problems.push("environment/Dockerfile missing");
  return null;
}

/**
 * The separate verifier image, in Harbor's order: `[verifier.environment] docker_image`,
 * tests/Dockerfile (both own /tests), tests/docker-compose.yaml, then a fresh copy of the task
 * environment with tests/ mounted at /tests.
 */
function verifierImage(
  dir: string,
  verifierEnv: Table,
  solve: HarborImage | null,
  problems: string[],
  limits: string[],
): { image: HarborImage | null; bundledTests: boolean } {
  const tests = join(dir, "tests");
  const image = str(verifierEnv.docker_image);
  if (image) return { image: { image }, bundledTests: true };
  if (existsSync(join(tests, "Dockerfile")))
    return { image: { dockerfile: join(tests, "Dockerfile") }, bundledTests: true };
  if (hasCompose(tests)) {
    limits.push("docker-compose verifier environments are not supported");
    return { image: null, bundledTests: true };
  }
  if (!existsSync(join(tests, "test.sh"))) problems.push("tests/test.sh missing");
  return { image: solve, bundledTests: false };
}

/** Tables whose `${VAR:-default}` values take their default (Orbit does not pass its environment). */
function defaultedTemplates(toml: Table): string[] {
  const environment = table(toml.environment);
  const verifier = table(toml.verifier);
  const out: string[] = [];
  for (const [label, v] of [
    ["[environment.env]", environment.env],
    ["[verifier.env]", verifier.env],
    ["[verifier.environment.env]", table(verifier.environment).env],
    ["[solution.env]", table(toml.solution).env],
  ] as const)
    for (const [k, x] of Object.entries(table(v)))
      if (DEFAULTED.test(String(x)))
        out.push(`${label} ${k} uses its template default (Harbor reads the host environment)`);
  return out;
}

export function parseHarborTask(dir: string, id: string, opts: HarborOptions = {}): HarborTask {
  const toml = table(parseToml(readFileSync(join(dir, "task.toml"), "utf8")));
  const task = table(toml.task);
  const meta = table(toml.metadata);
  const environment = table(toml.environment);
  const agent = table(toml.agent);
  const verifier = table(toml.verifier);
  const ownVerifierEnv = "environment" in verifier;
  // A separate verifier without its own environment runs in a fresh copy of the task environment.
  const verifierEnv = ownVerifierEnv ? table(verifier.environment) : environment;
  const envRes = resources(environment);
  const problems: string[] = [];
  const limits: string[] = [];
  const deviations = opts.runtime === "official" ? [] : defaultedTemplates(toml);
  const image = solveImage(dir, environment, problems, limits);
  // A multi-step task keeps instructions and tests per step; Harbor checks those itself.
  const steps = Array.isArray(toml.steps) ? toml.steps.length : 0;
  const perTask = steps ? limits : problems;
  if (!existsSync(join(dir, "instruction.md"))) perTask.push("instruction.md missing");
  const envDir = join(dir, "environment");
  const composePath = composeFile(envDir);
  const memMb = num(environment.memory_mb);
  const compose = composePath
    ? parseCompose(
        composePath,
        envDir,
        image && "dockerfile" in image ? image.dockerfile : null,
        image && "image" in image ? image.image : null,
        {
          ...vars(environment.env),
          CONTEXT_DIR: envDir,
          ...(num(environment.cpus) !== null ? { CPUS: String(environment.cpus) } : {}),
          ...(memMb !== null ? { MEMORY: `${memMb}M` } : {}),
          ...(image && "image" in image ? { PREBUILT_IMAGE_NAME: image.image } : {}),
        },
        // Compose keys Orbit does not translate only limit its own runtime; Harbor runs Compose.
        limits,
        { hostNamespaces: opts.hostNamespaces === "allow", registrationProblems: problems },
      )
    : null;
  if (opts.runtime === "official" && compose?.services.some((s) => s.role))
    problems.push("compose services with their own GPU role need the orbit runtime");
  if (compose?.services.some((x) => x.hostPid || x.hostCgroup))
    deviations.push(
      "a compose service shares the host PID/cgroup namespace (registration allows it)",
    );
  const artifacts = withConvention(parseArtifacts(toml.artifacts).artifacts);
  for (const a of artifacts)
    if (a.service && !compose?.services.some((x) => x.name === a.service))
      problems.push(`artifact ${a.source} names unknown service ${a.service}`);
  const hooks = collectHooks(verifier.collect, compose, problems, limits);
  const taskMode = verifierMode(verifier);
  // Harbor resolves each step's verifier: its own mode, else separate when the step declares an
  // environment, else the task's mode. A trial records one verifier mode, and the lease covers the
  // task-level verifier environment.
  const stepVerifiers = (Array.isArray(toml.steps) ? toml.steps : []).map((x) =>
    table(table(x).verifier),
  );
  const stepModes = new Set(
    stepVerifiers.map(
      (v) => str(v.environment_mode) ?? ("environment" in v ? "separate" : taskMode),
    ),
  );
  if (stepModes.size > 1)
    problems.push("steps verify in different environment modes; a trial records one verifier mode");
  if (stepVerifiers.some((v) => "environment" in v))
    problems.push(
      "[steps.verifier.environment] is not supported (the lease covers the task's verifier)",
    );
  const mode = stepModes.size === 1 ? ([...stepModes][0] as string) : taskMode;
  let verify: ReturnType<typeof verifierImage> = { image: null, bundledTests: true };
  if (mode === "separate") {
    verify = verifierImage(dir, table(verifier.environment), image, perTask, limits);
    if (compose && !verify.bundledTests)
      limits.push("a separate verifier copying a docker-compose environment is not supported");
  } else if (mode === "shared") {
    // Harbor uploads tests/ into the Agent's container once it is done and runs test.sh there.
    if (!existsSync(join(dir, "tests", "test.sh"))) perTask.push("tests/test.sh missing");
  } else problems.push(`verifier environment_mode "${mode}" is not supported`);
  const settings = unsupportedSettings(toml);
  problems.push(...settings.problems);
  limits.push(...settings.limits);
  const envNetwork = networkMode(agent, environment, limits, "agent", opts, deviations);
  const verifierNetwork = networkMode(verifier, verifierEnv, limits, "verifier", opts, deviations);
  if (compose?.mainGpus) envRes.gpus = Math.max(envRes.gpus, compose.mainGpus);
  else if (envRes.gpus > 0 && compose?.sharedGpuOwner && compose.sharedGpuOwner !== "main")
    // Compose would put main and the sharing services on the same cards; Orbit cannot express that.
    limits.push("[environment] gpus with a compose GPU service is not supported");
  const gpuModels = gpuTypes(environment.gpu_types, problems);
  if (gpuModels.length) {
    // gpu_types restricts every card the task gets: main's and each GPU role's.
    const holders = [
      ...(envRes.gpus > 0 ? ["main"] : []),
      ...(compose?.services.filter((x) => x.role && (x.gpus ?? 0) > 0).map((x) => x.role) ?? []),
    ];
    if (!holders.length) problems.push("[environment] gpu_types without a GPU reservation");
    else if (opts.gpuTypes === "any")
      deviations.push(
        `gpu_types ${gpuModels.join(" / ")} not enforced (registration allows any GPU)`,
      );
    else {
      if (holders.includes("main")) envRes.gpuModels = gpuModels;
      for (const svc of compose?.services ?? [])
        if (svc.role && (svc.gpus ?? 0) > 0) svc.gpuModels = gpuModels;
    }
  }
  const verifyRes = resources(verifierEnv, envRes);
  const verifierModels = gpuTypes(verifierEnv.gpu_types, problems, "[verifier.environment]");
  if (verifierModels.length && mode === "separate") {
    if (!verifyRes.gpus)
      problems.push("[verifier.environment] gpu_types without a GPU reservation");
    else if (opts.gpuTypes === "any")
      deviations.push(
        `verifier gpu_types ${verifierModels.join(" / ")} not enforced (registration allows any GPU)`,
      );
    else verifyRes.gpuModels = verifierModels;
  } else if (verifierModels.length && ownVerifierEnv)
    problems.push("[verifier.environment] gpu_types requires a separate verifier");
  const sameModels = (a: string[], b: string[]) =>
    a.length === b.length && a.every((m) => b.includes(m));
  // One official Trial holds one lease for both environments: its card models are their union.
  if (
    opts.runtime === "official" &&
    gpuModels.length &&
    verifierModels.length &&
    !sameModels(gpuModels, verifierModels)
  )
    problems.push(
      "different [environment] and [verifier.environment] gpu_types are not supported by the official runtime",
    );
  const tags: Record<string, string> = {};
  for (const k of ["domain", "field", "subfield"]) {
    const v = str(meta[k]);
    if (v) tags[k] = v;
  }
  const extension = extensionOf(str(task.name));
  Object.assign(tags, extension?.tags?.(id, task, meta));
  if (typeof meta.oracle_reward_threshold === "number" && meta.oracle_reward_threshold < 1)
    tags.oracle = "partial";
  const env = { network: envNetwork, workdir: workdir(environment, problems) };
  const verifierWorkdir = workdir(verifierEnv, problems);
  const blocking = opts.runtime === "official" ? problems : [...problems, ...limits];
  // Harbor gives task MCP servers and skills only to agents that declare them; its utility agents
  // (oracle, nop) ignore them, and the `orbit` connector does not pass them to the Harness yet.
  const agentTools = (["mcp_servers", "skills_dir"] as const).filter((k) =>
    nonEmpty(environment[k]),
  );
  const methodLimit =
    opts.runtime === "official" && agentTools.length
      ? {
          methods: ["oracle" as const, "empty" as const],
          reason: `the official runtime does not give an Orbit Harness the task's ${agentTools.join(" and ")} yet`,
        }
      : undefined;
  return {
    id,
    dir,
    title: str(task.description) ?? str(task.name),
    supported: blocking.length === 0,
    reason: blocking.length ? [...new Set(blocking)].join("; ") : null,
    steps,
    artifacts,
    compose,
    hooks,
    agentTimeoutSec: num(agent.timeout_sec),
    ...(str(agent.user) ? { agentUser: str(agent.user) as string } : {}),
    verifierTimeoutSec: num(verifier.timeout_sec),
    env: {
      ...envRes,
      network: env.network,
      vars: vars(environment.env),
      image,
      workdir: env.workdir,
    },
    solutionEnv: vars(table(toml.solution).env),
    verifier: {
      ...verifyRes,
      network: verifierNetwork,
      vars: { ...vars(verifierEnv.env), ...vars(verifier.env) },
      mode: mode === "shared" ? "shared" : "separate",
      image: verify.image,
      bundledTests: verify.bundledTests,
      workdir: verifierWorkdir,
    },
    tags: deviations.length ? { ...tags, deviations: deviations.join("; ") } : tags,
    deviations,
    extension: extension?.org ?? null,
    ...(methodLimit ? { methodLimit } : {}),
  };
}

const taskBase = (root: string) => (existsSync(join(root, "tasks")) ? join(root, "tasks") : root);

function harborTaskDirs(base: string): string[] {
  const dirs: string[] = [];
  const walk = (d: string, depth: number) => {
    if (existsSync(join(d, "task.toml"))) {
      dirs.push(d);
      return;
    }
    if (depth === 0) return;
    let names: string[] = [];
    try {
      names = readdirSync(d);
    } catch {
      return;
    }
    for (const n of names.sort()) {
      if (n.startsWith(".")) continue;
      const p = join(d, n);
      if (statSync(p, { throwIfNoEntry: false })?.isDirectory()) walk(p, depth - 1);
    }
  };
  walk(base, 4);
  return dirs;
}

/** Task directories (containing task.toml) under `root/tasks` or `root`; ids are directory names. */
export function findHarborTasks(root: string, opts: HarborOptions = {}): HarborTask[] {
  const base = taskBase(root);
  const dirs = harborTaskDirs(base);
  const counts = new Map<string, number>();
  for (const d of dirs) counts.set(basename(d), (counts.get(basename(d)) ?? 0) + 1);
  return dirs.map((d) => {
    const id = (counts.get(basename(d)) ?? 0) > 1 ? relative(base, d) : basename(d);
    let task: HarborTask;
    try {
      task = parseHarborTask(d, id, opts);
    } catch (e) {
      task = brokenTask(d, id, `task.toml: ${(e as Error).message}`);
    }
    // Hubs group tasks in suite directories (tasks/<suite>/<task>); coverage reports by suite.
    const parts = relative(base, d).split(sep);
    if (parts.length > 1 && !task.tags.suite) task.tags.suite = parts[0] as string;
    return task;
  });
}

function brokenTask(dir: string, id: string, reason: string): HarborTask {
  const r = { cpus: 1, memGB: 1, gpus: 0, network: false, vars: {}, image: null, workdir: null };
  return {
    id,
    dir,
    title: null,
    supported: false,
    reason,
    artifacts: [],
    compose: null,
    hooks: [],
    agentTimeoutSec: null,
    verifierTimeoutSec: null,
    env: r,
    solutionEnv: {},
    verifier: { ...r, mode: "separate", bundledTests: true },
    tags: {},
    deviations: [],
    extension: null,
    steps: 0,
  };
}

export const toBenchTask = (t: HarborTask): BenchTask => ({
  id: t.id,
  title: t.title,
  supported: t.supported,
  reason: t.reason,
  ...(t.methodLimit ? { methodLimit: t.methodLimit } : {}),
  tags: t.tags,
});

export function harborTask(root: string, id: string, opts: HarborOptions = {}): HarborTask {
  const base = taskBase(root);
  let dir: string | undefined;
  if (existsSync(join(base, "task.toml"))) {
    if (id === basename(base)) dir = base;
  } else if (
    id === basename(id) &&
    !id.startsWith(".") &&
    existsSync(join(base, id, "task.toml"))
  ) {
    dir = join(base, id);
  } else {
    // Nested tasks use a short basename when unique, a relative path when names collide.
    const matches = harborTaskDirs(base).filter((d) => basename(d) === basename(id));
    dir = matches.find((d) => (matches.length > 1 ? relative(base, d) : basename(d)) === id);
  }
  if (!dir) throw new Error(`task not found: ${id}`);
  let t: HarborTask;
  try {
    t = parseHarborTask(dir, id, opts);
  } catch (e) {
    t = brokenTask(dir, id, `task.toml: ${(e as Error).message}`);
  }
  if (!t.supported) throw new Error(`task ${id} is not supported: ${t.reason}`);
  return t;
}
