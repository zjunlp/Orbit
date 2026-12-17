// Read the metadata Orbit needs for listing, compatibility and resource admission.
// Harbor owns the environment, lifecycle, artifacts and verifier.
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { basename, join, relative, sep } from "node:path";
import { parse as parseToml } from "smol-toml";
import type { BenchTask } from "../../../contracts/index.ts";
import { type ComposePlan, composeFile, parseCompose } from "./compose.ts";
import { extensionOf } from "./extensions.ts";

export interface HarborTask {
  id: string;
  dir: string;
  title: string | null;
  supported: boolean;
  reason: string | null;
  /** Service containers from environment/docker-compose.yaml. */
  compose: ComposePlan | null;
  buildTimeoutSec: number;
  agentTimeoutSec: number | null;
  verifierTimeoutSec: number | null;
  env: Resources & {
    network: boolean;
  };
  verifier: Resources & {
    network: boolean;
    mode: "separate" | "shared";
    compose: ComposePlan | null;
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
interface HarborOptions {
  /** `allow`: compose `pid: host` / `cgroup: host` (resource monitors). */
  hostNamespaces?: string;
  /** `any`: do not enforce solve/verifier `gpu_types` (a recorded deviation for each phase). */
  gpuTypes?: string;
  /** Credential-free HTTP proxy for public, single-step verifier downloads only. */
  verifierProxy?: string;
  /** Optional dependency mirror for the verifier's uv installer, Python and package index. */
  verifierUvMirror?: string;
  /** Optional host archive for the verifier only, pinned to uv 0.9.5, x86_64 Linux GNU. */
  verifierUvArchive?: string;
  /** Require a nonempty pytest CTRF report before accepting the verifier reward. */
  requireCtrf?: string;
}

export interface HarborRegistration extends HarborOptions {
  /**
   * Deprecated (design §7.7): accepted so older registrations keep working; `category` stays a
   * recorded condition so their jobs remain comparable, but neither changes what Orbit does.
   */
  category?: string;
  profiles?: string;
  /** Absolute path of the Python that has Harbor installed (official runtime). */
  harborPython: string;
  /** Installed distribution version captured by the preparation recipe. */
  harborVersion?: string;
}

const HARBOR_CONFIG = new Set([
  "hostNamespaces",
  "gpuTypes",
  "category",
  "profiles",
  "runtime",
  "harborPython",
  "harborVersion",
  "verifierProxy",
  "verifierUvMirror",
  "verifierUvArchive",
  "requireCtrf",
]);

export function harborOptions(config: Record<string, string>): HarborRegistration {
  if (config.runtime !== "official")
    throw new Error(
      "The Orbit Harbor runtime has been retired. Register with runtime=official and harborPython.",
    );
  const { harborPython } = config;
  if (!harborPython?.startsWith("/"))
    throw new Error(
      "the official runtime needs -c harborPython=<absolute path to Harbor's Python>",
    );
  const unknown = Object.keys(config).filter((k) => !HARBOR_CONFIG.has(k));
  if (unknown.length) throw new Error(`unknown harbor config: ${unknown.join(", ")}`);
  if (config.hostNamespaces && config.hostNamespaces !== "allow")
    throw new Error("hostNamespaces must be allow");
  if (config.gpuTypes && config.gpuTypes !== "any") throw new Error("gpuTypes must be any");
  if (config.harborVersion !== undefined && !config.harborVersion.trim())
    throw new Error("harborVersion must be a non-empty version");
  for (const key of ["verifierProxy", "verifierUvMirror"] as const) {
    const value = config[key];
    if (value === undefined) continue;
    const url = URL.parse(value);
    if (
      url?.protocol !== "http:" ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== "/" ||
      value !== `http://${url.host}`
    )
      throw new Error(`${key} must be an HTTP origin without credentials, path or query`);
  }
  if (config.verifierUvArchive !== undefined && !config.verifierUvArchive.startsWith("/"))
    throw new Error("verifierUvArchive must be an absolute path");
  if (config.requireCtrf !== undefined && config.requireCtrf !== "true")
    throw new Error("requireCtrf must be true when specified");
  return { ...config, harborPython };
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

type Table = Record<string, unknown>;
export const table = (v: unknown): Table => (v && typeof v === "object" ? (v as Table) : {});
export const num = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) ? v : null;
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);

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

const nonEmpty = (v: unknown) =>
  v !== undefined && v !== null && !(Array.isArray(v) && v.length === 0) && v !== "";

/**
 * Harbor's verifier mode: explicit `environment_mode`, else `separate` when `[verifier.environment]`
 * is given, else `shared`.
 */
function verifierMode(verifier: Table): string {
  return str(verifier.environment_mode) ?? ("environment" in verifier ? "separate" : "shared");
}

/**
 * Harbor's network policy for a phase: the phase's own `network_mode`, else its environment's
 * (`allow_internet = false` is the deprecated spelling of `no-network`), defaulting to public.
 */
function publicNetwork(phase: Table, env: Table): boolean {
  const mode = str(phase.network_mode) ?? str(env.network_mode);
  return mode ? mode === "public" : env.allow_internet !== false;
}

function checkEnvironment(toml: Table, problems: string[]) {
  const environment = table(toml.environment);
  const verifier = table(toml.verifier);
  const verifierEnv = table(verifier.environment);
  const check = (cond: boolean, what: string) => {
    if (cond) problems.push(`${what} is not supported`);
  };
  for (const [label, env] of [
    ["[environment]", environment],
    ["[verifier.environment]", verifierEnv],
  ] as const) {
    check((str(env.os) ?? "linux").toLowerCase() !== "linux", `${label} os "${str(env.os)}"`);
    check(nonEmpty(env.tpu), `${label} tpu`);
    const w = str(env.workdir);
    if (w && !w.startsWith("/")) problems.push(`workdir "${w}" is not an absolute path`);
  }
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
  const deviations: string[] = [];
  const image = str(environment.docker_image);
  // A multi-step task keeps instructions and tests per step; Harbor checks those itself.
  const steps = Array.isArray(toml.steps) ? toml.steps.length : 0;
  if (!steps && !existsSync(join(dir, "instruction.md"))) problems.push("instruction.md missing");
  const envDir = join(dir, "environment");
  if (!image && !existsSync(join(envDir, "Dockerfile")))
    problems.push("environment/Dockerfile missing");
  const plan = (directory: string, env: Table) => {
    const composePath = composeFile(directory);
    const memMb = num(env.memory_mb);
    return composePath
      ? parseCompose(
          composePath,
          {
            ...vars(env.env),
            CONTEXT_DIR: directory,
            ...(num(env.cpus) !== null ? { CPUS: String(env.cpus) } : {}),
            ...(memMb !== null ? { MEMORY: `${memMb}M` } : {}),
          },
          problems,
          opts.hostNamespaces === "allow",
        )
      : null;
  };
  const compose = plan(envDir, environment);
  const knownService = (name: string) =>
    name === "main" || compose?.services.some((s) => s.name === name);
  for (const raw of Array.isArray(toml.artifacts) ? toml.artifacts : []) {
    const a = table(raw);
    const service = str(a.service);
    if (service && !knownService(service) && !(Array.isArray(a.exclude) && a.exclude.includes("*")))
      problems.push(`artifact ${a.source} names unknown service ${service}`);
  }
  for (const raw of Array.isArray(verifier.collect) ? verifier.collect : []) {
    const hook = table(raw);
    const service = str(hook.service);
    if (!str(hook.command)) problems.push("[[verifier.collect]] without a command");
    if (service && !knownService(service))
      problems.push(`[[verifier.collect]] names unknown service ${service}`);
  }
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
  if (mode !== "shared" && mode !== "separate")
    problems.push(`verifier environment_mode "${mode}" is not supported`);
  if (opts.verifierUvArchive && (steps || mode !== "shared"))
    problems.push("verifierUvArchive requires a single-step shared verifier");
  const downloads = opts.verifierProxy || opts.verifierUvMirror || opts.verifierUvArchive;
  if ((downloads || opts.requireCtrf) && steps)
    problems.push("verifier download options and requireCtrf require single-step tasks");
  const network = publicNetwork(agent, environment);
  const verifierNetwork = publicNetwork(verifier, verifierEnv);
  if (downloads && (!verifierNetwork || (mode === "shared" && !network)))
    problems.push("verifier download options require a public verifier network");
  const tests = join(dir, "tests");
  const bundled =
    mode === "separate" &&
    (str(table(verifier.environment).docker_image) ||
      existsSync(join(tests, "Dockerfile")) ||
      composeFile(tests));
  // Bundled verifiers run from tests/. Otherwise Harbor starts another copy of environment/.
  const verifierCompose = mode === "separate" ? plan(bundled ? tests : envDir, verifierEnv) : null;
  if (
    (compose?.hostNamespaces || verifierCompose?.hostNamespaces) &&
    opts.hostNamespaces === "allow"
  )
    deviations.push(
      "a compose service shares the host PID/cgroup namespace (registration allows it)",
    );
  if (!steps && !bundled && !existsSync(join(tests, "test.sh")))
    problems.push("tests/test.sh missing");
  checkEnvironment(toml, problems);
  if (compose?.mainGpus) envRes.gpus = Math.max(envRes.gpus, compose.mainGpus);
  const gpuModels = gpuTypes(environment.gpu_types, problems);
  if (gpuModels.length) {
    if (!envRes.gpus) problems.push("[environment] gpu_types without a GPU reservation");
    else if (opts.gpuTypes === "any")
      deviations.push(
        `gpu_types ${gpuModels.join(" / ")} not enforced (registration allows any GPU)`,
      );
    else envRes.gpuModels = gpuModels;
  }
  const verifyRes = resources(verifierEnv, envRes);
  if (verifierCompose?.mainGpus)
    verifyRes.gpus = Math.max(verifyRes.gpus, verifierCompose.mainGpus);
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
  // Both environments share a lease, so their model requirements must agree.
  if (gpuModels.length && verifierModels.length && !sameModels(gpuModels, verifierModels))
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
  // Harbor gives task MCP servers and skills only to agents that declare them; its utility agents
  // (oracle, nop) ignore them, and the `orbit` connector does not pass them to the Harness yet.
  const agentTools = (["mcp_servers", "skills_dir"] as const).filter((k) =>
    nonEmpty(environment[k]),
  );
  const methodLimit = agentTools.length
    ? {
        methods: ["oracle" as const, "empty" as const],
        reason: `the official runtime does not give an Orbit Harness the task's ${agentTools.join(" and ")} yet`,
      }
    : undefined;
  return {
    id,
    dir,
    title: str(task.description) ?? str(task.name),
    supported: problems.length === 0,
    reason: problems.length ? [...new Set(problems)].join("; ") : null,
    steps,
    compose,
    buildTimeoutSec: num(environment.build_timeout_sec) ?? 600,
    agentTimeoutSec: num(agent.timeout_sec),
    verifierTimeoutSec: num(verifier.timeout_sec),
    env: { ...envRes, network },
    verifier: {
      ...verifyRes,
      network: verifierNetwork,
      compose: verifierCompose,
      mode: mode === "shared" ? "shared" : "separate",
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
  const r = { cpus: 1, memGB: 1, gpus: 0, network: false };
  return {
    id,
    dir,
    title: null,
    supported: false,
    reason,
    compose: null,
    buildTimeoutSec: 600,
    agentTimeoutSec: null,
    verifierTimeoutSec: null,
    env: r,
    verifier: { ...r, mode: "separate", compose: null },
    tags: {},
    deviations: [],
    extension: null,
    steps: 0,
  };
}

/** Harbor's single-step Task.instruction, including universal newlines and strip_canary.
 * No solution, test or later step may supply a catalog prompt. Never publish a partial prompt.
 */
function publicPrompt(t: HarborTask, scope: { root: string; remaining: number }) {
  if (!t.supported || t.steps || scope.remaining <= 0) return;
  let fd: number | undefined;
  try {
    const file = join(t.dir, "instruction.md");
    const path = relative(scope.root, file);
    if (path.startsWith(`..${sep}`)) return;
    fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || !stat.size || stat.size > 128 * 1024) return;
    if (realpathSync(`/proc/self/fd/${fd}`) !== join(realpathSync(scope.root), path)) return;
    const bytes = Buffer.alloc(stat.size);
    if (readSync(fd, bytes, 0, stat.size, 0) !== stat.size) return;
    if (fstatSync(fd).ctimeMs !== stat.ctimeMs) return;
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    const lines = text.replace(/\r\n?/g, "\n").split("\n");
    let start = 0;
    while (/^(<!--.*canary.*-->|#.*canary.*)$/i.test(lines[start]?.trim() ?? "")) start++;
    while (start < lines.length && !lines[start]?.trim()) start++;
    const prompt = lines.slice(start).join("\n");
    const size = Buffer.byteLength(JSON.stringify({ public: { prompt } }));
    if (!prompt || size > scope.remaining) return;
    scope.remaining -= size;
    return prompt;
  } catch {
    // This optional field must not prevent other tasks or control methods from running.
    return;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function toBenchTask(
  t: HarborTask,
  scope = { root: t.dir, remaining: Infinity },
): BenchTask {
  const prompt = publicPrompt(t, scope);
  return {
    id: t.id,
    title: t.title,
    supported: t.supported,
    reason: t.reason,
    ...(t.methodLimit ? { methodLimit: t.methodLimit } : {}),
    ...(prompt ? { public: { prompt } } : {}),
    tags: t.tags,
  };
}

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
