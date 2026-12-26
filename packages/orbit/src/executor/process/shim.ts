// The `docker` seen by process runs (native benchmark runners). It labels the containers they start
// so Orbit can stop and remove them, maps `--gpus` to the run's lease, injects the Agent CLI and its
// credentials, adds Orbit's override to compose projects (shim-compose.ts) and otherwise passes
// everything to the real docker unchanged.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { currentProcess, isRunning, type ProcessRef, waitProcessLock } from "../../lib/lock.ts";
import { AGENT_HOME, containerPath, LABEL_HOME, LABEL_PARENT, LABEL_RUN } from "../layout.ts";
import {
  type ComposeCall,
  composeCall,
  composeOverride,
  createsResources,
  implicitFiles,
  type ServiceUse,
  withFiles,
} from "./compose.ts";

export interface ShimConfig {
  realDocker: string;
  /** DOCKER_CONFIG for the real docker (the runner's HOME is private). */
  dockerConfig: string;
  runId: string;
  homeLabel: string;
  gpuIds: string[];
  gpuMode: "cdi" | "gpus";
  hostNetwork: boolean;
  /** Agent CLI + credentials for containers the runner starts; null without `spec.auth`. */
  auth: {
    mounts: { source: string; target: string; mode: "ro" | "rw" }[];
    /** Host directory mounted at /orbit/agent (CODEX_HOME / CLAUDE_CONFIG_DIR live under it). */
    agentDir: string;
    env: Record<string, string>;
    envFile: string | null;
    pathDirs: string[];
  } | null;
  /** Compose projects of the run; absent in configs written before compose support. */
  compose?: {
    /** Run-owned directory for override files and the declared use of each project. */
    dir: string;
    cpus: number;
    memGB: number;
    /** A project may start only after every earlier project's resources are gone. */
    sequential: boolean;
  };
}

/** Written in the compose directory once a `compose up` of the run succeeded. */
export const STARTED = "started";

/** Global docker options that take a value. */
const GLOBAL_VALUE = new Set(["-H", "--host", "-c", "--context", "--config", "-l", "--log-level"]);
/** `docker run` / `create` options without a value. */
const RUN_BOOL = new Set([
  "-d",
  "-i",
  "-t",
  "-P",
  "-q",
  "--rm",
  "--init",
  "--privileged",
  "--read-only",
  "--detach",
  "--interactive",
  "--tty",
  "--publish-all",
  "--oom-kill-disable",
  "--no-healthcheck",
  "--disable-content-trust",
  "--quiet",
  "--help",
  "--use-api-socket",
  "--sig-proxy",
]);
const SHORT_BOOL = new Set(["d", "i", "t", "P", "q"]);

export class ShimError extends Error {}

/** Index of the (sub)command after global options. */
function commandIndex(args: string[]): number {
  let i = 0;
  while (i < args.length) {
    const a = args[i] as string;
    if (!a.startsWith("-")) return i;
    i += GLOBAL_VALUE.has(a) ? 2 : 1;
  }
  return i;
}

function gpuArgs(cfg: ShimConfig): string[] {
  if (cfg.gpuIds.length === 0)
    throw new ShimError(
      "orbit: this run leased no GPUs; request GPUs for the run to use --gpus in its containers",
    );
  if (cfg.gpuMode === "cdi")
    return cfg.gpuIds.flatMap((id) => ["--device", `nvidia.com/gpu=${id}`]);
  return ["--gpus", `"device=${cfg.gpuIds.join(",")}"`];
}

/**
 * Rewrite a docker command line for a process run. Pure except for `imagePath`, which is asked for
 * the image's PATH when the Agent CLI must be put on a PATH the caller did not set.
 */
export function rewriteDockerArgs(
  args: string[],
  cfg: ShimConfig,
  imagePath: (image: string) => string | null = () => null,
): string[] {
  const ci = commandIndex(args);
  let cmd = args[ci];
  let end = ci + 1;
  if (["container", "image", "buildx", "network", "volume"].includes(cmd ?? "") && args[ci + 1]) {
    cmd = `${cmd} ${args[ci + 1]}`;
    end = ci + 2;
  }
  const head = args.slice(0, end);
  const rest = args.slice(end);
  if (cmd === "network create" || cmd === "volume create")
    return [
      ...head,
      "--label",
      `${LABEL_PARENT}=${cfg.runId}`,
      "--label",
      `${LABEL_HOME}=${cfg.homeLabel}`,
      ...rest,
    ];

  if (cmd === "build" || cmd === "image build" || cmd === "buildx build") {
    const hasNet = rest.some((a) => a === "--network" || a.startsWith("--network="));
    return cfg.hostNetwork && !hasNet ? [...head, "--network", "host", ...rest] : args;
  }
  if (!["run", "create", "container run", "container create"].includes(cmd ?? "")) return args;

  const out: string[] = [];
  let pathSet = false;
  let i = 0;
  let image: string | null = null;
  const envValue = (v: string) => {
    if (cfg.auth && v.startsWith("PATH=")) {
      pathSet = true;
      return `PATH=${containerPath(cfg.auth.pathDirs, v.slice(5))}`;
    }
    return v;
  };
  for (; i < rest.length; i++) {
    const a = rest[i] as string;
    if (a === "--") {
      i++;
      break;
    }
    if (!a.startsWith("-") || a === "-") {
      image = a;
      break;
    }
    if (a === "--gpus") {
      out.push(...gpuArgs(cfg));
      i++;
      continue;
    }
    if (a.startsWith("--gpus=")) {
      out.push(...gpuArgs(cfg));
      continue;
    }
    if (a === "-e" || a === "--env") {
      out.push(a, envValue(rest[i + 1] ?? ""));
      i++;
      continue;
    }
    if (a.startsWith("--env=")) {
      out.push(`--env=${envValue(a.slice(6))}`);
      continue;
    }
    if (a.startsWith("-e") && !a.startsWith("--")) {
      out.push(`-e${envValue(a.slice(2))}`);
      continue;
    }
    out.push(a);
    if (a.startsWith("--")) {
      if (!a.includes("=") && !RUN_BOOL.has(a)) out.push(rest[++i] ?? "");
    } else if (a.length === 2) {
      if (!SHORT_BOOL.has(a.slice(1))) out.push(rest[++i] ?? "");
    }
    // Other short clusters: all boolean (`-it`) or a value attached (`-p8080:80`).
  }
  if (image === null && i < rest.length) image = rest[i] ?? null;

  const inject = [
    "--label",
    `${LABEL_PARENT}=${cfg.runId}`,
    "--label",
    `${LABEL_HOME}=${cfg.homeLabel}`,
    "--label",
    `${LABEL_RUN}=`,
  ];
  const agentHome: string[] = [];
  if (cfg.auth) {
    for (const m of cfg.auth.mounts) inject.push("-v", `${m.source}:${m.target}:${m.mode}`);
    inject.push("-v", `${cfg.auth.agentDir}:${AGENT_HOME}`);
    for (const [k, v] of Object.entries(cfg.auth.env)) {
      if (k === "PATH") {
        if (!pathSet) inject.push("-e", envValue(`PATH=${v}`));
        continue;
      }
      const target = k === "CODEX_HOME" || k === "CLAUDE_CONFIG_DIR" ? agentHome : inject;
      target.push("-e", `${k}=${v}`);
    }
    if (cfg.auth.envFile) inject.push("--env-file", cfg.auth.envFile);
    if (!pathSet && image && cfg.auth.pathDirs.length > 0)
      inject.push("-e", `PATH=${containerPath(cfg.auth.pathDirs, imagePath(image))}`);
  }
  return [...head, ...inject, ...out, ...agentHome, ...rest.slice(i)];
}

/** Compose projects of this run that still have containers, from Docker's own labels. */
function liveProjects(cfg: ShimConfig): Set<string> {
  const r = spawnSync(
    cfg.realDocker,
    [
      "ps",
      "-a",
      "--filter",
      `label=${LABEL_PARENT}=${cfg.runId}`,
      "--filter",
      `label=${LABEL_HOME}=${cfg.homeLabel}`,
      "--format",
      '{{.Label "com.docker.compose.project"}}',
    ],
    { encoding: "utf8" },
  );
  if (r.status !== 0) throw new ShimError("orbit: cannot list this run's containers");
  return new Set(r.stdout.split("\n").filter(Boolean));
}

/**
 * A compose call that creates resources, with Orbit's override added. Refuses calls Orbit could not
 * track, GPU requests outside the lease and projects whose declared limits exceed the lease (with
 * those of projects still holding containers).
 */
function rewriteCompose(args: string[], call: ComposeCall, cfg: ShimConfig): string[] {
  const compose = cfg.compose;
  if (!compose)
    throw new ShimError("orbit: docker compose needs a run started with compose support");
  let argv = args;
  let c = call;
  if (c.files.length === 0) {
    const files = implicitFiles(c, process.env, process.cwd());
    if (!files)
      throw new ShimError(
        "orbit: docker compose needs -f, COMPOSE_FILE or a compose file in its directory",
      );
    argv = withFiles(args, c, files);
    c = composeCall(argv, c.at) as ComposeCall;
  }
  const env = { ...process.env, DOCKER_CONFIG: process.env.DOCKER_CONFIG || cfg.dockerConfig };
  const config = spawnSync(
    cfg.realDocker,
    [...argv.slice(0, c.sub), "config", "--format", "json"],
    { encoding: "utf8", env, maxBuffer: 64 * 1024 * 1024 },
  );
  if (config.status !== 0)
    throw new ShimError(`orbit: docker compose config failed: ${config.stderr.trim().slice(-500)}`);
  const model = JSON.parse(config.stdout) as { name?: string };
  const project = c.project ?? model.name ?? "default";
  mkdirSync(compose.dir, { recursive: true, mode: 0o700 });
  // One creation of the run plans at a time. A project holds its share while its containers exist or
  // while the shim that creates it still runs (before compose shows its containers, and for the
  // whole of a foreground `compose run`).
  const release = waitProcessLock(join(compose.dir, "projects.lock"), PLAN_LOCK_MS);
  try {
    const planFile = join(compose.dir, "projects.json");
    const plans = readPlans(planFile);
    const live = liveProjects(cfg);
    for (const [name, plan] of Object.entries(plans))
      if (plan.creator && isRunning(plan.creator)) live.add(name);
    live.delete(project);
    if (compose.sequential && live.size)
      throw new ShimError(
        `orbit: compose project ${project} cannot start before the run's earlier environment (${[...live].join(", ")}) is removed`,
      );
    const held = [...live].flatMap((p) => plans[p]?.services ?? []);
    const sum = (k: "cpus" | "memGB") => held.reduce((n, s) => n + (s[k] ?? 1), 0);
    // Environments of one run that exist at once get different cards (the lease sums them).
    const heldGpus = new Set(held.flatMap((s) => s.gpuIds ?? []));
    const override = composeOverride(model, {
      runId: cfg.runId,
      homeLabel: cfg.homeLabel,
      gpuIds: cfg.gpuIds.filter((id) => !heldGpus.has(id)),
      gpuMode: cfg.gpuMode,
      cpus: compose.cpus - sum("cpus"),
      memGB: compose.memGB - sum("memGB"),
    });
    const creator = currentProcess();
    plans[project] = { services: override.services, ...(creator ? { creator } : {}) };
    writeFileSync(planFile, `${JSON.stringify(plans, null, 2)}\n`);
    const file = join(compose.dir, `${project.replace(/[^A-Za-z0-9_.-]/g, "_")}.override.yaml`);
    writeFileSync(file, override.text);
    return withFiles(argv, c, [file]);
  } finally {
    release();
  }
}

/** How long a creation waits for another creation of the same run to finish planning. */
const PLAN_LOCK_MS = 60_000;

interface ProjectPlan {
  services: ServiceUse[];
  /** The shim process creating the project. */
  creator?: ProcessRef;
}

/** Plans of the run's projects; files written before `creator` existed hold bare service lists. */
function readPlans(file: string): Record<string, ProjectPlan> {
  if (!existsSync(file)) return {};
  const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, ServiceUse[] | ProjectPlan>;
  return Object.fromEntries(
    Object.entries(raw).map(([k, v]) => [k, Array.isArray(v) ? { services: v } : v]),
  );
}

/** Entry point: `orbit __docker-shim <config.json> <docker args...>`. */
export function shimMain(configFile: string, args: string[]): void {
  const cfg = JSON.parse(readFileSync(configFile, "utf8")) as ShimConfig;
  let argv: string[];
  let started: string | null = null;
  try {
    const call = composeCall(args, commandIndex(args));
    if (call && createsResources(call)) {
      argv = rewriteCompose(args, call, cfg);
      if (cfg.compose && call.subcommand === "up") started = join(cfg.compose.dir, STARTED);
    } else
      argv = call
        ? args
        : rewriteDockerArgs(args, cfg, (image) => {
            const r = spawnSync(
              cfg.realDocker,
              ["image", "inspect", "--format", "{{json .Config.Env}}", image],
              { encoding: "utf8" },
            );
            if (r.status !== 0) return null;
            const env = (JSON.parse(r.stdout || "null") as string[] | null) ?? [];
            return env.find((e) => e.startsWith("PATH="))?.slice(5) ?? null;
          });
  } catch (e) {
    process.stderr.write(`${(e as Error).message}\n`);
    process.exit(125);
  }
  const child = spawn(cfg.realDocker, argv, {
    stdio: "inherit",
    env: { ...process.env, DOCKER_CONFIG: process.env.DOCKER_CONFIG || cfg.dockerConfig },
  });
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
    process.on(sig, () => child.kill(sig));
  child.on("error", (e) => {
    process.stderr.write(`orbit docker shim: ${e.message}\n`);
    process.exit(127);
  });
  child.on("exit", (code, signal) => {
    // The daemon counts the run as starting until its first environment is up (design §4.4).
    if (code === 0 && started)
      try {
        writeFileSync(started, "");
      } catch {}
    process.exit(code ?? (signal ? 128 + 15 : 1));
  });
}
