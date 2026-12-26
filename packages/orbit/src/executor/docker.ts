import { AsyncLocalStorage } from "node:async_hooks";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  createWriteStream,
  fchmodSync,
  fstatSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { realpath } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { finished } from "node:stream/promises";
import { type OrbitPaths, stateDirectoryIssue } from "../config/paths.ts";
import type { DoctorCheck, Run } from "../contracts/index.ts";
import { shellQuote as shellJoin } from "../contracts/naming.ts";
import { stagedDirectories } from "../lib/creation.ts";
import { exec } from "../lib/exec.ts";
import { pinInput } from "../lib/input-pins.ts";
import type { Redactor } from "../lib/redact.ts";
import { openPrivateAppend, readRegular } from "../lib/safe-fs.ts";

import { LABEL_ATTEMPT, LABEL_HOME, LABEL_PARENT, LABEL_RUN } from "./layout.ts";
import { killGroup, procStart } from "./process/group.ts";

/** How GPUs are passed to containers: CDI devices (preferred) or the legacy `--gpus` flag. */
export type GpuMode = "cdi" | "gpus";

/** Prefer CDI only when Docker enables a spec directory containing NVIDIA devices. */
export function detectGpuMode(dirs?: string[]): GpuMode {
  return queryGpuMode(dirs) ?? "gpus";
}

/** Like `detectGpuMode`, but null when Docker could not be asked (not running, slow, too old). */
function queryGpuMode(dirs?: string[]): GpuMode | null {
  if (!dirs) {
    try {
      const enabled: unknown = JSON.parse(
        execFileSync("docker", ["info", "--format", "{{json .CDISpecDirs}}"], {
          encoding: "utf8",
          timeout: 2000,
          stdio: ["ignore", "pipe", "ignore"],
        }),
      );
      dirs = Array.isArray(enabled) && enabled.every((d) => typeof d === "string") ? enabled : [];
    } catch {
      return null;
    }
  }
  for (const d of dirs) {
    let names: string[] = [];
    try {
      names = readdirSync(d);
    } catch {
      continue;
    }
    for (const n of names) {
      if (!/\.(ya?ml|json)$/.test(n)) continue;
      try {
        if (readFileSync(join(d, n), "utf8").includes("nvidia.com/gpu")) return "cdi";
      } catch {}
    }
  }
  return "gpus";
}

/**
 * The GPU mode, detected on first use and kept once Docker answered. A failed query (e.g. the
 * daemon started before Docker) falls back to `--gpus` and is asked again at most once a minute.
 */
export function gpuModeProbe(retryMs = 60_000): () => GpuMode {
  let known: GpuMode | null = null;
  let askedAt = Number.NEGATIVE_INFINITY;
  return () => {
    if (known) return known;
    if (Date.now() - askedAt < retryMs) return "gpus";
    askedAt = Date.now();
    known = queryGpuMode();
    return known ?? "gpus";
  };
}

export interface ContainerSpec {
  name: string;
  image: string;
  /** Empty keeps the image's command. */
  command: string[];
  /** Replaces the image's ENTRYPOINT. */
  entrypoint?: string;
  labels: Record<string, string>;
  gpuIds: string[];
  gpuMode: GpuMode;
  /** Concrete device nodes assigned to this container by its role lease. */
  devices?: string[];
  /** Null: no limit (service containers without one). */
  cpus: number | null;
  memGB: number | null;
  mounts: { source: string; target: string; mode: "ro" | "rw" }[];
  env: Record<string, string>;
  /** Null keeps the image's WORKDIR. */
  workdir: string | null;
  network: "bridge" | "host" | "none";
  /** `uid:gid`, or null for the image default user. */
  user: string | null;
  /** Private `KEY=VALUE` file for secret variables, so they never appear in argv. */
  envFile?: string;
  /** Per-run networks with this container's aliases; replaces `network`. */
  networks?: { name: string; aliases: string[] }[];
  /** Default true for runs; services follow their own setting. */
  init?: boolean;
  /** A /dev/shm sized from the memory limit (runs); else Docker's default. */
  shm?: boolean;
  /** An explicit /dev/shm size. */
  shmGB?: number;
  healthcheck?: {
    command: string[];
    intervalSec: number;
    timeoutSec: number;
    startPeriodSec: number;
    retries: number;
  };
  readOnly?: boolean;
  tmpfs?: string[];
  capAdd?: string[];
  capDrop?: string[];
  securityOpt?: string[];
  pidsLimit?: number;
  /** Named volumes (already created) mounted into the container. */
  volumes?: { name: string; target: string; mode: "ro" | "rw" }[];
  /** Docker restart policy, e.g. `on-failure:6`. */
  restart?: string;
  /** Share the host's PID / cgroup namespace. */
  hostPid?: boolean;
  /** Force a private PID namespace for an interactive development environment. */
  privatePid?: boolean;
  hostCgroup?: boolean;
}

export interface ContainerStatus {
  id: string;
  status?: string;
  owner?: { home?: string; run?: string; attempt?: string };
  createdAt?: string;
  startedAt?: string;
  running: boolean;
  exitCode: number;
  oomKilled: boolean;
  /** `starting`, `healthy` or `unhealthy`; null without a health check. */
  health: string | null;
  gpuIds: string[];
  /** Host pid of the container's init process (0 when stopped). */
  pid: number;
}

/** Build all create-time options for a Run or service. */
export function runArgs(s: ContainerSpec): string[] {
  const args = [
    "create",
    "--pull=never",
    ...(s.init === false ? [] : ["--init"]),
    "--name",
    s.name,
  ];
  for (const [k, v] of Object.entries(s.labels)) args.push("--label", `${k}=${v}`);
  if (s.gpuIds.length > 0 && s.gpuMode === "cdi") {
    for (const id of s.gpuIds) args.push("--device", `nvidia.com/gpu=${id}`);
  } else if (s.gpuIds.length > 0) {
    args.push("--gpus", `"device=${s.gpuIds.join(",")}"`);
  } else {
    // Hosts whose default runtime is nvidia would otherwise expose every GPU to CUDA images.
    args.push("-e", "NVIDIA_VISIBLE_DEVICES=void");
  }
  for (const device of s.devices ?? []) args.push("--device", device);
  if (s.cpus !== null) args.push("--cpus", String(s.cpus));
  if (s.memGB !== null) {
    args.push("--memory", `${Math.ceil(s.memGB * 1024)}m`);
    if (s.shm !== false && !s.shmGB)
      args.push("--shm-size", `${Math.max(1, Math.min(16, Math.floor(s.memGB / 2)))}g`);
  }
  for (const m of s.mounts) {
    args.push(
      "--mount",
      [
        "type=bind",
        csvField(`source=${m.source}`),
        csvField(`target=${m.target}`),
        ...(m.mode === "ro" ? ["readonly"] : []),
      ].join(","),
    );
  }
  for (const v of s.volumes ?? [])
    args.push(
      "--mount",
      [
        "type=volume",
        csvField(`source=${v.name}`),
        csvField(`target=${v.target}`),
        ...(v.mode === "ro" ? ["readonly"] : []),
      ].join(","),
    );
  for (const [k, v] of Object.entries(s.env)) args.push("-e", `${k}=${v}`);
  if (s.envFile) args.push("--env-file", s.envFile);
  if (s.shmGB) args.push("--shm-size", `${Math.ceil(s.shmGB * 1024)}m`);
  if (s.networks?.length)
    for (const n of s.networks)
      args.push("--network", [`name=${n.name}`, ...n.aliases.map((a) => `alias=${a}`)].join(","));
  else if (s.networks || s.network !== "bridge")
    args.push("--network", s.networks ? "none" : s.network);
  const h = s.healthcheck;
  if (h)
    args.push(
      "--health-cmd",
      shellJoin(h.command),
      "--health-interval",
      `${h.intervalSec}s`,
      "--health-timeout",
      `${h.timeoutSec}s`,
      "--health-start-period",
      `${h.startPeriodSec}s`,
      "--health-retries",
      String(h.retries),
    );
  if (s.readOnly) args.push("--read-only");
  for (const t of s.tmpfs ?? []) args.push("--tmpfs", t);
  for (const c of s.capAdd ?? []) args.push("--cap-add", c);
  for (const c of s.capDrop ?? []) args.push("--cap-drop", c);
  for (const o of s.securityOpt ?? []) args.push("--security-opt", o);
  if (s.pidsLimit) args.push("--pids-limit", String(s.pidsLimit));
  if (s.restart && s.restart !== "no") args.push("--restart", s.restart);
  if (s.privatePid && s.hostPid)
    throw new Error("private PID namespace conflicts with host PID mode");
  if (s.hostPid) args.push("--pid", "host");
  if (s.hostCgroup) args.push("--cgroupns", "host");
  if (s.user) args.push("--user", s.user);
  if (s.workdir) args.push("-w", s.workdir);
  if (s.entrypoint !== undefined) args.push("--entrypoint", s.entrypoint);
  args.push(s.image, ...s.command);
  return args;
}

export { shellJoin };

/** `--mount` is parsed as CSV: quote a field holding a comma or a quote. */
const csvField = (f: string) => (/[",]/.test(f) ? `"${f.replace(/"/g, '""')}"` : f);

const deadlines = new AsyncLocalStorage<number>();
export function withDeadline<T>(deadline: number, action: () => Promise<T>): Promise<T> {
  return deadlines.run(deadline, action);
}

async function docker(args: string[], timeoutMs = 60_000) {
  const deadline = deadlines.getStore();
  if (deadline !== undefined) {
    const left = deadline - Date.now();
    if (left <= 0) throw new Error("phase deadline exceeded");
    timeoutMs = Math.max(1, Math.min(timeoutMs || Infinity, left));
  }
  return exec("docker", args, { timeoutMs });
}

function buildTag(project: string, key: string): string {
  const name =
    project
      .toLowerCase()
      .slice(0, 128)
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "") || "project";
  return `orbit-local/${name}:${key}`;
}

const BUILD_LABEL = "orbit.build";

/** An unreviewed context gets a stable output name, never an Orbit cache hit. */
export async function planBuild(
  dockerfile: string,
  context: string,
  project: string,
  options: { source?: string; hostNetwork?: boolean } = {},
) {
  const fingerprint = () => dockerfileTag(dockerfile, context, project, options.hostNetwork);
  const tag = await fingerprint();
  if (!tag) {
    const origin = JSON.stringify([options.source ?? [dockerfile, context], !!options.hostNetwork]);
    const hash = createHash("sha256").update(origin).digest("hex").slice(0, 24);
    return { tag: buildTag(project, `local-${hash}`), cached: null };
  }
  const result = await inspectImage(
    tag,
    `{{.Id}} {{index .Config.Labels "${BUILD_LABEL}"}}`,
    "Docker build cache",
  );
  const [id, label] = result?.split(" ") ?? [];
  const cached = id && /^sha256:[a-f0-9]{64}$/.test(id) && label === tag ? id : null;
  return {
    tag,
    cached,
    unchanged: async () => (await fingerprint()) === tag,
  };
}

/** Return null to let Docker handle a context we cannot fully fingerprint. */
export async function dockerfileTag(
  dockerfile: string,
  context: string,
  project: string,
  hostNetwork = false,
): Promise<string | null> {
  try {
    const root = await realpath(context);
    const df = await realpath(dockerfile);
    // Leave ignore rules to Docker. Do not read excluded data or repository internals.
    for (const file of [
      join(root, ".dockerignore"),
      `${dockerfile}.dockerignore`,
      join(root, ".git"),
    ])
      if (lstatSync(file, { throwIfNoEntry: false })) return null;
    const budget = { entries: 0, bytes: 0 };
    const options = {
      maxEntries: 50_000,
      maxBytes: 512 * 1024 ** 2,
      preserveTree: true,
      rejectHardLinks: true,
    };
    const recipe = await pinInput(df, budget, options);
    const tree = await pinInput(root, budget, options);
    const key = [relative(root, df), recipe.digest, tree.digest, hostNetwork];
    const hash = createHash("sha256").update(JSON.stringify(key)).digest("hex").slice(0, 24);
    return buildTag(project, `v2-${hash}`);
  } catch {
    return null;
  }
}

/** Read-only Docker metadata; this does not prove that a particular bind mount is writable. */
export async function dockerHostInfo(): Promise<{ root: string | null; permissions: DoctorCheck }> {
  const result = await docker(
    ["info", "--format", '{"root":{{json .DockerRootDir}},"security":{{json .SecurityOptions}}}'],
    5000,
  );
  const unknown = (detail: string, root: string | null = null) => ({
    root,
    permissions: {
      name: "docker permissions",
      ok: true,
      warn: true,
      detail: `Docker user-namespace mode not checked: ${detail}. Output write access is unverified.`,
    },
  });
  if (result.code !== 0)
    return unknown(result.stderr.trim().split("\n")[0]?.slice(0, 360) || `exit ${result.code}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    return unknown("invalid Docker info response");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    return unknown("invalid Docker info response");
  const info = parsed as { root?: unknown; security?: unknown };
  const root = typeof info.root === "string" && info.root.startsWith("/") ? info.root : null;
  if (!Array.isArray(info.security) || !info.security.every((value) => typeof value === "string"))
    return unknown("missing or invalid security options", root);
  const names = new Set(
    info.security.map((value: string) => value.split(",")[0]?.replace(/^name=/, "")),
  );
  const rootless = names.has("rootless");
  const remapped = names.has("userns");
  return {
    root,
    permissions: {
      name: "docker permissions",
      ok: true,
      warn: rootless || remapped,
      detail: rootless
        ? "Docker rootless mode is enabled. Container and host UIDs differ; the default Run UID may not own its output bind mounts. Verify output/metrics writes with a small Run using the same image and user."
        : remapped
          ? "Docker userns-remap is enabled. The Run user maps to a different host UID, so output/metrics bind mounts may reject writes. Verify a small write Run using the same image and user before experiments."
          : "Docker reports no userns-remap or rootless mode. Container output write access has not been tested.",
    },
  };
}

export async function imageExists(image: string): Promise<boolean> {
  return (await imageId(image)) !== null;
}

/** A failed lookup must not authorize a pull, a rebuild or a checkpoint overwrite. */
async function inspectImage(
  image: string,
  format: string,
  subject: string,
): Promise<string | null> {
  const r = await docker(["image", "inspect", "--format", format, image]);
  if (r.code === 0) return r.stdout.trim();
  if (
    r.code === 1 &&
    /^(?:error(?: response from daemon)?:\s*)?no such (?:image|object):/im.test(r.stderr)
  )
    return null;
  const reason = r.code === 124 ? "timed out" : `exit ${r.code}`;
  throw new Error(`cannot inspect ${subject} (${reason}). Check Docker and retry.`);
}

async function inspectImageId(image: string, subject: string): Promise<string | null> {
  const id = await inspectImage(image, "{{.Id}}", subject);
  if (id !== null && !/^sha256:[a-f0-9]{64}$/.test(id))
    throw new Error(`cannot inspect ${subject} (invalid image ID)`);
  return id;
}

/** Content id (`sha256:…`) of a local image, or null when it is not present. */
export function imageId(image: string): Promise<string | null> {
  return inspectImageId(image, "Docker image");
}

/** The image's configured `PATH`, or null when it sets none. */
export async function imagePath(image: string): Promise<string | null> {
  const r = await docker(["image", "inspect", "--format", "{{json .Config.Env}}", image]);
  if (r.code !== 0) return null;
  const env = (JSON.parse(r.stdout || "null") as string[] | null) ?? [];
  return env.find((e) => e.startsWith("PATH="))?.slice(5) ?? null;
}

/** Image-declared volumes are excluded from `docker commit` unless replaced by our bind mounts. */
export async function imageVolumes(image: string): Promise<string[]> {
  const r = await docker(["image", "inspect", "--format", "{{json .Config.Volumes}}", image]);
  if (r.code !== 0) throw new Error("cannot inspect image volumes for checkpoint support");
  return Object.keys((JSON.parse(r.stdout) as Record<string, unknown> | null) ?? {});
}

/** `docker run --env-file` content. Values cannot span lines in that format. */
export function envFileText(env: Record<string, string>): string {
  return Object.entries(env)
    .map(([k, v]) => {
      if (/[\r\n]/.test(v)) throw new Error(`environment value of ${k} must be a single line`);
      return `${k}=${v}\n`;
    })
    .join("");
}

type EnvPhase = "main" | "after";
type EnvPaths = Pick<OrbitPaths, "home" | "openedHome" | "tmp" | "openedTmp">;
type LegacyEnv = (file: string, text: string) => boolean;

function envDirectory(paths: EnvPaths, create = false): boolean {
  const issue = stateDirectoryIssue(paths);
  if (issue) throw new Error(issue);
  const { tmp } = paths;
  let dir = lstatSync(tmp, { bigint: true, throwIfNoEntry: false });
  if (paths.openedHome && (dir && `${dir.dev}:${dir.ino}`) !== paths.openedTmp)
    throw new Error(
      `${tmp}: temporary directory changed. Restore the original directory and retry`,
    );
  if (!dir) {
    if (!create) return false;
    mkdirSync(tmp, { mode: 0o700 });
    dir = lstatSync(tmp, { bigint: true });
  }
  if (!dir.isDirectory() || Number(dir.uid) !== process.getuid?.() || (dir.mode & 0o022n) !== 0n)
    throw new Error(`${tmp}: expected a private directory owned by the current user`);
  if (paths.openedHome) paths.openedTmp ??= `${dir.dev}:${dir.ino}`;
  return true;
}

/** Preserve the process handoff path while making new inputs identifiable across restarts. */
function envInput(paths: EnvPaths, id: string, phase: EnvPhase | "process") {
  if (!/^[\w.-]+$/.test(id)) throw new Error("invalid Run ID for temporary environment");
  const file = join(paths.tmp, phase === "process" ? `${id}.env` : `.orbit-${id}.${phase}.env`);
  // The Docker command keeps an open descriptor. A process can outlive the daemon.
  const marker = ({ dev, ino }: { dev: bigint; ino: bigint }) =>
    phase === "process"
      ? `# Orbit process environment v1 ${id} ${dev}:${ino}\n`
      : `# Orbit container environment v1 ${id} ${phase}\n`;
  const remove = (ownerFd?: number, legacy?: LegacyEnv): boolean => {
    if (!envDirectory(paths)) return true;
    const st = lstatSync(file, { throwIfNoEntry: false, bigint: true });
    if (!st) return true;
    if (
      !st.isFile() ||
      Number(st.uid) !== process.getuid?.() ||
      st.nlink !== 1n ||
      (st.mode & 0o777n) !== 0o600n
    )
      return false;
    const fd =
      ownerFd ?? openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      // A late callback must leave a replacement from a restarted daemon alone.
      const opened = fstatSync(fd, { bigint: true });
      if (opened.dev !== st.dev || opened.ino !== st.ino) return false;
      if (ownerFd === undefined) {
        const expected = marker(opened);
        const first = Buffer.alloc(expected.length);
        if (
          readSync(fd, first, 0, first.length, 0) !== first.length ||
          first.toString() !== expected
        ) {
          if (!legacy || opened.size > 65_536n) return false;
          const bytes = Buffer.alloc(Number(opened.size));
          if (readSync(fd, bytes) !== bytes.length || !legacy(file, bytes.toString())) return false;
        }
      }
      envDirectory(paths);
      const current = lstatSync(file, { bigint: true });
      if (current.dev !== st.dev || current.ino !== st.ino || current.ctimeNs !== st.ctimeNs)
        return false;
      unlinkSync(file);
      return true;
    } finally {
      if (ownerFd === undefined) closeSync(fd);
    }
  };
  const dispose = (fd: number) => {
    try {
      remove(fd);
    } finally {
      closeSync(fd);
    }
  };
  const create = (env: Record<string, string>) => {
    const text = envFileText(env);
    envDirectory(paths, true);
    const fd = openSync(file, "wx", 0o600);
    try {
      envDirectory(paths);
      const opened = fstatSync(fd, { bigint: true });
      if (opened.nlink !== 1n) throw new Error("temporary environment has other links");
      fchmodSync(fd, 0o600);
      writeFileSync(fd, marker(opened) + text);
      return fd;
    } catch (error) {
      dispose(fd);
      throw error;
    }
  };
  return { file, create, dispose, remove };
}

/** A process may create child containers until its group exits, even across daemon restarts. */
export function writeProcessEnv(
  paths: EnvPaths,
  id: string,
  env: Record<string, string>,
): string | null {
  if (!Object.keys(env).length) return null;
  const input = envInput(paths, id, "process");
  closeSync(input.create(env));
  return input.file;
}

function localInput(run: Run): boolean {
  return (
    !run.remote && !(run.state === "cancelled" && !run.lease && !run.startedAt && !run.transcript)
  );
}

export function clearProcessEnv(paths: EnvPaths, run: Run, legacy: LegacyEnv): boolean {
  if (!localInput(run) || !run.spec.auth) return true;
  return envInput(paths, run.id, "process").remove(undefined, legacy);
}

/** Keep the private input only while the Docker CLI needs it. */
export async function withContainerEnv<T>(
  paths: EnvPaths,
  id: string,
  phase: EnvPhase,
  env: Record<string, string> | undefined,
  start: (file?: string) => Promise<T>,
): Promise<T> {
  if (!env || !Object.keys(env).length) return start();
  const input = envInput(paths, id, phase);
  const fd = input.create(env);
  try {
    return await start(input.file);
  } finally {
    input.dispose(fd);
  }
}

/** Only recover marked inputs of this local Docker Run, never a directory-wide sweep. */
export function clearContainerEnv(paths: EnvPaths, run: Run): boolean {
  if (run.spec.backend !== "docker" || !localInput(run)) return true;
  try {
    const main =
      !(run.spec.auth || run.spec.passEnv.length) || envInput(paths, run.id, "main").remove();
    const after = !run.spec.after?.passEnv.length || envInput(paths, run.id, "after").remove();
    return main && after;
  } catch {
    return false;
  }
}

/** Exit code of a stopped image build or pull (the run reports why it gave up). */
export const IMAGE_TIMEOUT = 124;

/** Return the immutable image ID on success or the build exit code on failure. */
export async function buildImage(
  dockerfile: string,
  context: string,
  tag: string,
  logFile: string,
  opts: {
    hostNetwork?: boolean;
    timeoutMs?: number;
    unchanged?: () => Promise<boolean>;
    signal?: AbortSignal;
  } = {},
): Promise<number | string> {
  opts.signal?.throwIfAborted();
  const net = opts.hostNetwork ? ["--network", "host"] : [];
  using scope = new DisposableStack();
  const temp = mkdtempSync(join(dirname(logFile), ".docker-build-"));
  stagedDirectories(scope).reserve(temp);
  const file = join(temp, "image");
  const code = await spawnToLog(
    [
      "build",
      ...net,
      "-f",
      dockerfile,
      "--label",
      `${BUILD_LABEL}=${tag}`,
      "--iidfile",
      file,
      context,
    ],
    logFile,
    opts.timeoutMs,
    opts.signal,
  );
  opts.signal?.throwIfAborted();
  if (code !== 0) return code;
  const id = readRegular(file, 128).trim();
  if (!/^sha256:[a-f0-9]{64}$/.test(id)) throw new Error("docker build returned no image ID");
  if (opts.unchanged && !(await opts.unchanged()))
    throw new Error(
      "Docker build context changed before the image could be tagged. Retry the Run.",
    );
  opts.signal?.throwIfAborted();
  const result = await docker(["image", "tag", id, tag]);
  if (result.code !== 0)
    throw new Error(`docker image tag failed for ${tag}: ${result.stderr.trim()}`);
  return id;
}

/** `docker pull`, streaming progress to `logFile`; stops after `timeoutMs` and resolves 124. */
export function pullImage(
  image: string,
  logFile: string,
  timeoutMs?: number,
  signal?: AbortSignal,
): Promise<number> {
  return spawnToLog(["pull", image], logFile, timeoutMs, signal);
}

/**
 * A start-phase deadline: a build or pull that stops making progress leaves the run queued forever,
 * so it is killed after `IMAGE_DEADLINE_MIN` minutes (the log keeps the docker output).
 */
export function imageDeadlineMs(): number {
  const minutes = Number(process.env.ORBIT_IMAGE_DEADLINE_MIN ?? 60);
  return (Number.isFinite(minutes) && minutes > 0 ? minutes : 60) * 60_000;
}

/** Verify the opened file before appending or truncating a previous replay. */
function openLog(file: string, offset?: number): number {
  const { fd, stat } = openPrivateAppend(file);
  try {
    if (offset !== undefined) ftruncateSync(fd, Math.min(offset, Number(stat.size)));
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

export function appendLog(file: string, text: string): boolean {
  try {
    const fd = openLog(file);
    try {
      writeFileSync(fd, text);
    } finally {
      closeSync(fd);
    }
    return true;
  } catch {
    return false;
  }
}

function spawnToLog(
  args: string[],
  logFile: string,
  timeoutMs?: number,
  signal?: AbortSignal,
): Promise<number> {
  signal?.throwIfAborted();
  const fd = openLog(logFile);
  return new Promise<number>((resolve, reject) => {
    try {
      // Docker CLI plugins can inherit the log descriptor. Stop them in the same group.
      const detached = process.platform !== "win32";
      const p = spawn("docker", args, { detached, stdio: ["ignore", fd, fd] });
      const kill = (how: NodeJS.Signals) => {
        if (detached && p.pid) killGroup(p.pid, how);
        else p.kill(how);
      };
      let timer: NodeJS.Timeout | undefined;
      let forceStop: NodeJS.Timeout | undefined;
      let failed = false;
      const stop = () => {
        if (forceStop) return;
        clearTimeout(timer);
        forceStop = setTimeout(() => kill("SIGKILL"), 10_000).unref();
        kill("SIGTERM");
      };
      if (timeoutMs) {
        const deadline = Date.now() + timeoutMs;
        const arm = (ms: number) => {
          timer = setTimeout(
            () => {
              if (ms > 2_147_483_647) return arm(deadline - Date.now());
              appendLog(
                logFile,
                `[orbit] docker ${args[0]} stopped after ${timeoutMs / 60_000} min\n`,
              );
              stop();
            },
            Math.min(ms, 2_147_483_647),
          ).unref();
        };
        arm(timeoutMs);
      }
      signal?.addEventListener("abort", stop, { once: true });
      p.once("error", () => {
        failed = true;
      });
      p.once("close", (code) => {
        signal?.removeEventListener("abort", stop);
        clearTimeout(timer);
        clearTimeout(forceStop);
        if (forceStop && detached && p.pid && procStart(p.pid) === null)
          killGroup(p.pid, "SIGKILL");
        if (signal?.aborted) return reject(signal.reason);
        // The CLI can handle SIGTERM and exit normally even after the deadline.
        resolve(forceStop ? IMAGE_TIMEOUT : failed ? 127 : (code ?? 1));
      });
    } finally {
      closeSync(fd);
    }
  });
}

/** A late create can leave an idle container, but cannot run a command after its daemon exits. */
export async function startContainer(
  spec: ContainerSpec,
  beforeStart: (id: string) => void,
): Promise<string> {
  const deadline = Date.now() + 300_000;
  async function command(args: string[]) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error(`docker ${args[0]} timed out`);
    const r = await docker(args, remaining);
    if (r.code !== 0) {
      const line = r.stderr.split("\n").find((l) => l.trim()) ?? `exit ${r.code}`;
      throw new Error(`docker ${args[0]} failed: ${line.replace(/^docker: /, "").trim()}`);
    }
    return r.stdout.trim();
  }
  const id = await command(runArgs(spec));
  if (!/^[a-f0-9]{64}$/.test(id)) throw new Error("docker create returned an invalid container ID");
  beforeStart(id);
  await command(["start", id]);
  return id;
}

/** Attempts of a read-only `docker inspect` that timed out (exit 124) before it counts as failed. */
export const INSPECT_ATTEMPTS = 3;

/** The container's status, null when it does not exist; throws when docker itself fails. */
export async function inspectContainer(idOrName: string): Promise<ContainerStatus | null> {
  const args = ["inspect", "--type", "container", idOrName];
  // A Docker daemon stalled on slow storage can miss one timeout; inspect only reads, so retry
  // (within any phase deadline) instead of failing the Run.
  let r = await docker(args);
  for (let attempt = 1; r.code === 124 && attempt < INSPECT_ATTEMPTS; attempt++)
    r = await docker(args);
  if (r.code !== 0) {
    if (
      r.code === 1 &&
      /^(?:error(?: response from daemon)?:\s*)?no such (?:object|container):/im.test(r.stderr)
    )
      return null;
    throw new Error(`docker inspect failed: ${r.stderr.trim().split("\n")[0] ?? `exit ${r.code}`}`);
  }
  const [c] = JSON.parse(r.stdout) as {
    Id: string;
    Created?: string;
    Config?: { Labels?: Record<string, string> | null };
    State: {
      Status?: string;
      StartedAt?: string;
      Running: boolean;
      ExitCode: number;
      OOMKilled: boolean;
      Pid: number;
      Health?: { Status: string } | null;
    };
    HostConfig: { DeviceRequests: { DeviceIDs: string[] | null }[] | null };
  }[];
  if (!c?.Id || typeof c.State?.Running !== "boolean" || !Number.isInteger(c.State.ExitCode))
    throw new Error("docker inspect returned an invalid container response");
  const labels = c.Config?.Labels;
  return {
    id: c.Id,
    status: c.State.Status,
    owner: {
      home: labels?.[LABEL_HOME],
      run: labels?.[LABEL_RUN],
      attempt: labels?.[LABEL_ATTEMPT],
    },
    createdAt: c.Created,
    startedAt: c.State.StartedAt,
    running: c.State.Running,
    exitCode: c.State.ExitCode,
    oomKilled: c.State.OOMKilled,
    health: c.State.Health?.Status ?? null,
    pid: c.State.Pid ?? 0,
    // CDI ids look like `nvidia.com/gpu=<UUID>`; `--gpus` ids are bare UUIDs.
    gpuIds: (c.HostConfig.DeviceRequests ?? [])
      .flatMap((d) => d.DeviceIDs ?? [])
      .map((id) => id.replace(/^nvidia\.com\/gpu=/, "")),
  };
}

/** Resolves with the container exit code once it stops (or -1 if docker wait fails). */
export async function waitContainer(id: string): Promise<number> {
  const r = await exec("docker", ["wait", id], { timeoutMs: 0 });
  const code = Number.parseInt(r.stdout.trim(), 10);
  return r.code === 0 && Number.isFinite(code) ? code : -1;
}

export interface LogFollower {
  /** Interrupt the reader without flushing a potentially partial secret. */
  stop(): void;
  /** True only after a successful Docker exit, EOF and a complete file write. */
  done: Promise<boolean>;
}

const startLogReader = (id: string) =>
  spawn("docker", ["logs", "-f", id], { stdio: ["ignore", "pipe", "pipe"] });

/**
 * Append container logs (stdout + stderr) to `logFile` from the beginning, until EOF. With a
 * redactor, known secrets are replaced before anything is written (one filter per stream, so a
 * secret split across chunks of one stream is still caught when the other interleaves).
 */
export function followLogs(
  id: string,
  logFile: string,
  redactor?: Redactor,
  offset?: number,
): LogFollower {
  let fd: number | undefined;
  let proc: ReturnType<typeof startLogReader>;
  try {
    fd = openLog(logFile, offset);
    proc = startLogReader(id);
  } catch {
    if (fd !== undefined) closeSync(fd);
    return { stop() {}, done: Promise.resolve(false) };
  }
  const out = createWriteStream(logFile, { fd });
  const sources = [proc.stdout, proc.stderr];
  const streams = sources.map((src) =>
    redactor && !redactor.empty ? src.pipe(redactor.stream()) : src,
  );
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    for (const stream of streams) stream.destroy();
    for (const src of sources) src.destroy();
    out.destroy();
    if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
  };
  const closed = new Promise<boolean>((resolve) => {
    proc.on("error", stop);
    proc.once("close", (code) => resolve(code === 0));
  });
  const written = finished(out, { cleanup: true }).catch(stop);
  const drained = [...new Set([...sources, ...streams])].map((src) =>
    finished(src, { cleanup: true }).catch(stop),
  );
  // pipe() propagates disk backpressure to both Docker streams. Only end the shared sink once.
  for (const stream of streams) stream.pipe(out, { end: false });
  const done = Promise.all([closed, ...drained]).then(async ([ok]) => {
    if (!stopped) out.end();
    await written;
    return ok && !stopped;
  });
  return { stop, done };
}

export async function stopContainer(id: string, graceSec = 10): Promise<void> {
  await docker(["stop", "-t", String(graceSec), id], (graceSec + 30) * 1000);
}

/** Docker also owns any anonymous image volumes. Named volumes have separate cleanup. */
export async function removeContainer(id: string): Promise<boolean> {
  const r = await docker(["rm", "-f", "--volumes", id]);
  if (r.code === 0) return true;
  return (await inspectContainer(id).catch(() => undefined)) === null;
}

function removalConfirmed(
  result: { code: number; stderr: string },
  kind: "image" | "network" | "volume",
  name: string,
): boolean {
  if (result.code === 0) return true;
  if (result.code !== 1) return false;
  const message = result.stderr.trim().replace(/^error(?: response from daemon)?:\s*/i, "");
  if (message === `No such ${kind}: ${name}` || message === `no such ${kind}: ${name}`) return true;
  if (kind === "network") return message === `network ${name} not found`;
  return (
    kind === "volume" &&
    (message === `get ${name}: no such volume` || message === `remove ${name}: no such volume`)
  );
}

/** Writable layer size; shared image layers and mounts are excluded. */
export async function writableSize(id: string): Promise<number> {
  const r = await docker(["container", "inspect", "--size", "--format", "{{.SizeRw}}", id]);
  const size = Number(r.stdout.trim());
  if (r.code !== 0 || !r.stdout.trim() || !Number.isSafeInteger(size) || size < 0)
    throw new Error("cannot measure container writable layer");
  return size;
}

/** Only an explicit missing image permits a new commit under this tag. */
function checkpointImage(tag: string): Promise<string | null> {
  return inspectImageId(tag, "checkpoint image");
}

/** A local checkpoint layer. Credentials in the original container environment are cleared. */
export async function commitCheckpoint(
  id: string,
  tag: string,
  clearEnv: string[],
  labels: Record<string, string>,
): Promise<string> {
  if (await checkpointImage(tag)) throw new Error("checkpoint image tag already exists");
  const changes = [
    ...clearEnv.map((key) => `ENV ${key}=`),
    ...Object.entries(labels).map(([key, value]) => `LABEL ${key}=${value}`),
  ];
  const r = await docker(["commit", ...changes.flatMap((c) => ["--change", c]), id, tag], 600_000);
  const image = r.stdout.trim();
  if (r.code !== 0 || !/^sha256:[a-f0-9]{64}$/.test(image))
    throw new Error("cannot commit container checkpoint");
  return image;
}

export async function removeCheckpoint(tag: string, imageId: string): Promise<boolean> {
  const current = await checkpointImage(tag).catch(() => undefined);
  if (current === null) return true;
  if (!current || current !== imageId) return false;
  // A tag may be reassigned while Docker handles the removal. Never force away other aliases.
  const r = await docker(["image", "rm", imageId], 120_000);
  return removalConfirmed(r, "image", imageId);
}

/** Copy `src` out of a container to `dest` on the host; returns an error line or null. */
export async function copyFromContainer(
  id: string,
  src: string,
  dest: string,
): Promise<string | null> {
  mkdirSync(dirname(dest), { recursive: true });
  // Past a phase deadline `docker` throws; a copy reports it like any other failed path, so a
  // collect loop records the rest as missing instead of stopping at the first one.
  const r = await docker(["cp", `${id}:${src}`, dest], 600_000).catch((e: Error) => ({
    code: 124,
    stderr: e.message,
  }));
  return r.code === 0 ? null : (r.stderr.trim().split("\n")[0] ?? `exit ${r.code}`);
}

/**
 * Start `argv` in a running container, detached (`docker exec -d`), so it survives a daemon
 * restart; it reports through files it writes itself.
 */
export async function execDetached(
  id: string,
  argv: string[],
  env: Record<string, string>,
  envFile?: string,
): Promise<string | null> {
  const args = ["exec", "-d"];
  for (const [k, v] of Object.entries(env)) args.push("-e", `${k}=${v}`);
  if (envFile) args.push("--env-file", envFile);
  const r = await docker([...args, id, ...argv]);
  return r.code === 0 ? null : (r.stderr.trim().split("\n")[0] ?? `exit ${r.code}`);
}

/** Run `argv` in a running container and wait; returns the exit code (-1 if docker failed). */
export async function execWait(id: string, argv: string[], timeoutMs = 60_000): Promise<number> {
  const r = await docker(["exec", id, ...argv], timeoutMs);
  return r.code;
}

/** Read a small command status from a running container. */
export async function execRead(id: string, argv: string[], timeoutMs = 10_000) {
  return docker(["exec", id, ...argv], timeoutMs);
}

/** Copy a host file or directory's contents to `dest` in a container; returns an error line or null. */
export async function copyToContainer(
  id: string,
  src: string,
  dest: string,
): Promise<string | null> {
  const dir = statSync(src, { throwIfNoEntry: false })?.isDirectory();
  // A directory's contents go into dest (created if missing), not into dest/<name>.
  if (dir && (await execWait(id, ["mkdir", "-p", dest])) !== 0) return `cannot create ${dest}`;
  const r = await docker(["cp", dir ? `${src}/.` : src, `${id}:${dest}`], 600_000);
  return r.code === 0 ? null : (r.stderr.trim().split("\n")[0] ?? `exit ${r.code}`);
}

/** Names of the networks a container is attached to. */
export async function containerNetworks(id: string): Promise<string[] | null> {
  const r = await docker([
    "inspect",
    "--type",
    "container",
    "--format",
    "{{range $k, $v := .NetworkSettings.Networks}}{{$k}}\n{{end}}",
    id,
  ]);
  if (r.code !== 0) return null;
  return r.stdout.split("\n").filter(Boolean);
}

export async function connectNetwork(network: string, id: string): Promise<boolean> {
  return (await docker(["network", "connect", network, id])).code === 0;
}

export async function disconnectNetwork(network: string, id: string): Promise<boolean> {
  return (await docker(["network", "disconnect", network, id])).code === 0;
}

/** Create a per-run network; returns an error line or null. */
export async function createNetwork(
  name: string,
  internal: boolean,
  labels: Record<string, string>,
): Promise<string | null> {
  const args = ["network", "create", ...(internal ? ["--internal"] : [])];
  for (const [k, v] of Object.entries(labels)) args.push("--label", `${k}=${v}`);
  const r = await docker([...args, name]);
  return r.code === 0 ? null : (r.stderr.trim().split("\n")[0] ?? `exit ${r.code}`);
}

export interface LabelledResource {
  kind: "container" | "network" | "volume";
  /** Container id, network or volume name. */
  id: string;
  /** The run it belongs to (`orbit.run`, else `orbit.parent`), or "" when unlabelled. */
  run: string;
  /** Older containers could inherit a different Run label from their image. */
  otherRun?: string;
}

/**
 * Every container, network and volume labelled with this Orbit home, or null when any listing
 * fails (a reconciler must then skip the round rather than act on a partial picture).
 */
export async function labelledResources(home: string): Promise<LabelledResource[] | null> {
  const filter = ["--filter", `label=${LABEL_HOME}=${home}`];
  const fmt = `{{.Label "${LABEL_RUN}"}}\t{{.Label "${LABEL_PARENT}"}}`;
  const lists = await Promise.all([
    docker(["ps", "-a", "--no-trunc", ...filter, "--format", `{{.ID}}\t${fmt}`]),
    docker(["network", "ls", ...filter, "--format", `{{.Name}}\t${fmt}`]),
    docker(["volume", "ls", ...filter, "--format", `{{.Name}}\t${fmt}`]),
  ]);
  if (lists.some((r) => r.code !== 0)) return null;
  const kinds = ["container", "network", "volume"] as const;
  return lists.flatMap((r, i) =>
    r.stdout
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [id = "", run = "", parent = ""] = line.split("\t");
        return {
          kind: kinds[i] as LabelledResource["kind"],
          id,
          run: run || parent,
          ...(run && parent && run !== parent ? { otherRun: parent } : {}),
        };
      }),
  );
}

function labelFilters(label: string, value?: string, home?: string): string[] {
  return [
    "--filter",
    value === undefined ? `label=${label}` : `label=${label}=${value}`,
    ...(home ? ["--filter", `label=${LABEL_HOME}=${home}`] : []),
  ];
}

/** Names of networks with this label, or null when docker fails. */
export async function networksWithLabel(
  label: string,
  value: string,
  home?: string,
): Promise<string[] | null> {
  const r = await docker([
    "network",
    "ls",
    ...labelFilters(label, value, home),
    "--format",
    "{{.Name}}",
  ]);
  if (r.code !== 0) return null;
  return r.stdout.split("\n").filter(Boolean);
}

/** Remove a network; resolves true when it is gone. */
export async function removeNetwork(name: string): Promise<boolean> {
  const r = await docker(["network", "rm", name]);
  return removalConfirmed(r, "network", name);
}

/** Create a labelled named volume; returns an error line or null. */
export async function createVolume(
  name: string,
  labels: Record<string, string>,
): Promise<string | null> {
  const args = ["volume", "create"];
  for (const [k, v] of Object.entries(labels)) args.push("--label", `${k}=${v}`);
  const r = await docker([...args, name]);
  if (r.code !== 0) return r.stderr.trim().split("\n")[0] || `exit ${r.code}`;
  // Docker can return success for an existing volume without applying any requested labels.
  const check = await docker(["volume", "inspect", "--format", "{{json .Labels}}", name]);
  if (check.code === 0) {
    try {
      const actual = JSON.parse(check.stdout);
      if (Object.entries(labels).every(([key, value]) => actual?.[key] === value)) return null;
    } catch {
      // An unreadable reply cannot establish ownership.
    }
  }
  return "cannot verify volume ownership. Check the existing Docker volume before retrying.";
}

/** Names of volumes with this label, or null when docker fails. */
export async function volumesWithLabel(
  label: string,
  value: string,
  home?: string,
  attempt?: string,
): Promise<string[] | null> {
  const r = await docker([
    "volume",
    "ls",
    "-q",
    ...labelFilters(label, value, home),
    ...(attempt ? labelFilters(LABEL_ATTEMPT, attempt) : []),
  ]);
  if (r.code !== 0) return null;
  return r.stdout.split("\n").filter(Boolean);
}

/** Remove a volume; resolves true when it is gone. */
export async function removeVolume(name: string): Promise<boolean> {
  const r = await docker(["volume", "rm", name]);
  return removalConfirmed(r, "volume", name);
}

/** Resolve a second owner in the same listing. A null decision defers the entire batch. */
export async function containersWithLabel(
  label: string,
  value: string,
  home?: string,
  includeShared?: (id: string, run: string) => Promise<boolean | null>,
): Promise<string[] | null> {
  const args = [
    "ps",
    includeShared ? "-a" : "-aq",
    "--no-trunc",
    ...labelFilters(label, value, home),
  ];
  if (includeShared) args.push("--format", `{{.ID}}:{{json (.Label "${LABEL_RUN}")}}`);
  const r = await docker(args);
  if (r.code !== 0) return null;
  const rows = r.stdout.split("\n").filter(Boolean);
  if (!includeShared) return rows;
  const ids: string[] = [];
  for (const row of rows) {
    if (!/^[a-f0-9]{64}:/.test(row)) return null;
    const id = row.slice(0, 64);
    let run: unknown;
    try {
      run = JSON.parse(row.slice(65));
    } catch {
      return null;
    }
    if (typeof run !== "string") return null;
    if (run && run !== value) {
      const include = await includeShared(id, run);
      if (include === null) return null;
      if (!include) continue;
    }
    ids.push(id);
  }
  return ids;
}

/** An untagged commit can be hidden by the default list, even with an exact parent label. */
async function imagesWithLabel(home: string, parent?: string): Promise<string[] | null> {
  const r = await docker([
    "image",
    "ls",
    "--all",
    "-q",
    "--no-trunc",
    ...labelFilters(LABEL_PARENT, parent, home),
  ]);
  if (r.code !== 0) return null;
  const ids = [...new Set(r.stdout.split("\n").filter(Boolean))];
  return ids.every((id) => /^sha256:[a-f0-9]{64}$/.test(id)) ? ids : null;
}

/** Docker's image list has no label column. Inspect only the ID and parent of labelled images. */
export async function snapshotImages(
  parents: string[],
  home: string,
): Promise<Map<string, string[]> | null> {
  const groups = new Map(parents.map((id) => [id, [] as string[]]));
  if (!groups.size) return groups;
  if (!home || groups.has("")) return null;
  const only = groups.size === 1 ? parents[0] : undefined;
  const ids = await imagesWithLabel(home, only);
  if (!ids) return null;
  if (only !== undefined) return groups.set(only, ids);
  for (let offset = 0; offset < ids.length; offset += 64) {
    const batch = ids.slice(offset, offset + 64);
    const r = await docker([
      "image",
      "inspect",
      "--format",
      `{{.Id}} {{json (index .Config.Labels "${LABEL_PARENT}")}}`,
      ...batch,
    ]);
    if (r.code !== 0) return null;
    const missing = new Set(batch);
    for (const line of r.stdout.split("\n").filter(Boolean)) {
      const pos = line.indexOf(" ");
      const id = line.slice(0, pos);
      if (pos < 0 || !missing.delete(id)) return null;
      let parent: unknown;
      try {
        parent = JSON.parse(line.slice(pos + 1));
      } catch {
        return null;
      }
      if (typeof parent !== "string") return null;
      groups.get(parent)?.push(id);
    }
    if (missing.size) return null;
  }
  return groups;
}

export async function removeImage(id: string): Promise<boolean> {
  const r = await docker(["image", "rm", "--no-prune", id]);
  return removalConfirmed(r, "image", id);
}

/**
 * Empty a directory with files a container created as root, from a throwaway container of `image`
 * (no network). The directory itself is left for the caller.
 */
export async function emptyDirAsRoot(
  dir: string,
  image: string,
  homeLabel: string,
): Promise<boolean> {
  const r = await exec(
    "docker",
    [
      "run",
      "--rm",
      "--pull=never",
      "--label",
      `${LABEL_HOME}=${homeLabel}`,
      "--network",
      "none",
      "-e",
      "NVIDIA_VISIBLE_DEVICES=void",
      "--user",
      "0",
      "--mount",
      `type=bind,${csvField(`source=${dir}`)},target=/x,bind-recursive=disabled`,
      "--entrypoint",
      "find",
      image,
      "/x",
      "-mindepth",
      "1",
      "-delete",
    ],
    { timeoutMs: 120_000 },
  );
  return r.code === 0;
}
