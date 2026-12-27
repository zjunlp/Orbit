import { posix } from "node:path";
import { z } from "zod";
import { RunTranscript } from "./agent.ts";
import { FeedbackPath, FeedbackRef } from "./candidate.ts";
import { EnvName, ProfileName } from "./common.ts";
import { Folder } from "./folders.ts";
import { RUN_NAME_MAX_LENGTH } from "./naming.ts";
import { AdaptiveConcurrency, DeviceRequest, Lease, ResourceRequest } from "./resources.ts";

const hasDotDot = (p: string) => p.split("/").includes("..");
const ContainerPath = z
  .string()
  .refine(
    (p) => p.startsWith("/") && !hasDotDot(p),
    "container paths must be absolute without `..`",
  )
  .transform((p) => posix.normalize(p).replace(/\/+$/, "") || "/");
/** Container paths Orbit mounts itself: the run directory, and the code at /workspace. */
const RESERVED_TARGET = /^\/(orbit)?(\/|$)/;
const WORKSPACE_TARGET = /^\/workspace(\/|$)/;

export const InputPin = z.object({
  path: z.string().startsWith("/"),
  digest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
});
export type InputPin = z.infer<typeof InputPin>;

/** A host path on this node or a named dataset on any node that has it. */
export const Mount = z
  .object({
    source: z.string().optional(),
    dataset: z.string().optional(),
    target: ContainerPath,
    mode: z.enum(["ro", "rw"]).default("ro"),
    /**
     * Content (`lib/path-digest.ts`) a read-only source must still have when the run starts; the run
     * fails before starting otherwise. Freezes dependencies checked at submission.
     */
    digest: z
      .string()
      .regex(/^sha256:[a-f0-9]{64}$/)
      .optional(),
  })
  .refine((m) => Boolean(m.source) !== Boolean(m.dataset), {
    message: "a mount needs exactly one of source or dataset",
  })
  .refine((m) => !m.digest || (m.source && m.mode === "ro"), {
    message: "a mount digest needs a read-only source",
  });
export type Mount = z.infer<typeof Mount>;

/** Explicit ATIF source below the Run output directory. */
export const AtifSource = z.object({
  format: z.literal("atif"),
  path: z
    .string()
    .min(1)
    .max(4096)
    .refine(
      (path) =>
        !/^[a-z][a-z\d+.-]*:/i.test(path) &&
        !path.includes("\\") &&
        !Array.from(path).some((char) => char.charCodeAt(0) < 32) &&
        path.split("/").every((part) => part !== "" && part !== "." && part !== ".."),
      "ATIF source must stay inside Run output",
    ),
});
export type AtifSource = z.infer<typeof AtifSource>;

export const AgentRef = z.object({
  /** An Agent name (`contracts/agent.ts`), or `other` for an unrecognized submitter. */
  harness: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/),
  sessionId: z.string().optional(),
  cwd: z.string().optional(),
});
export type AgentRef = z.infer<typeof AgentRef>;

/** A service or network name: a DNS label, also the host name other containers reach it by. */
import { LeaseRole } from "./resources.ts";

const ServiceName = z
  .string()
  .regex(
    /^[a-z0-9]([a-z0-9_-]{0,40}[a-z0-9])?$/,
    "names are lowercase letters, digits, '-' or '_' (as Compose service names)",
  );

/** A named volume of a run: created with it (labelled), shared by its containers, removed with it. */
const VolumeName = ServiceName;
/** A run volume mounted into a container. */
export const VolumeMount = z.object({
  volume: VolumeName,
  target: ContainerPath,
  mode: z.enum(["ro", "rw"]).default("rw"),
});
export type VolumeMount = z.infer<typeof VolumeMount>;

/** Container health check, as in Docker's HEALTHCHECK (`CMD` form). */
export const Healthcheck = z.object({
  command: z.array(z.string()).min(1),
  intervalSec: z.number().positive().default(30),
  timeoutSec: z.number().positive().default(30),
  startPeriodSec: z.number().min(0).default(0),
  retries: z.number().int().min(1).default(3),
});
export type Healthcheck = z.infer<typeof Healthcheck>;

/**
 * A service container next to the run's own (e.g. a simulator the Agent queries over HTTP). It runs
 * for the whole run on the run's networks, reachable by its name; resources join the run's lease.
 */
export const ServiceSpec = z
  .object({
    name: ServiceName,
    image: z.string().optional(),
    /** Absolute Dockerfile path; built with `context` (default: its directory). */
    dockerfile: z.string().optional(),
    context: z.string().optional(),
    /** Default: the image's command. */
    command: z.array(z.string()).min(1).optional(),
    /** Override the image's ENTRYPOINT (e.g. `bash` to run a script inside a service image). */
    entrypoint: z.string().min(1).optional(),
    env: z.record(z.string(), z.string()).default({}),
    workdir: z.string().optional(),
    /** Limits; a service without one is unlimited but leased as 1 CPU / 1 GB. */
    cpus: z.number().positive().optional(),
    memGB: z.number().positive().optional(),
    healthcheck: Healthcheck.optional(),
    /** Services that must be healthy (with a health check) or running (without) first. */
    dependsOn: z.array(ServiceName).default([]),
    networks: z.array(ServiceName).default(["default"]),
    init: z.boolean().default(false),
    readOnly: z.boolean().default(false),
    /** Size of /dev/shm in GB (Docker's default otherwise). */
    shmGB: z.number().positive().optional(),
    tmpfs: z.array(z.string()).default([]),
    capAdd: z.array(z.string()).default([]),
    capDrop: z.array(z.string()).default([]),
    securityOpt: z.array(z.string()).default([]),
    pidsLimit: z.number().int().positive().optional(),
    /** Absolute paths copied to `output/services/<name>/<path>` once the run has stopped. */
    collect: z.array(ContainerPath).default([]),
    /** Run volumes mounted into the service. */
    volumes: z.array(VolumeMount).default([]),
    /** Host files or directories bind-mounted into the service (absolute host paths). */
    binds: z
      .array(
        z.object({
          source: z.string().startsWith("/", "bind sources are absolute host paths"),
          target: ContainerPath,
          mode: z.enum(["ro", "rw"]).default("ro"),
        }),
      )
      .default([]),
    /** Docker restart policy: `no`, `on-failure[:N]`, `always`, `unless-stopped`. */
    restart: z
      .string()
      .regex(
        /^(no|always|unless-stopped|on-failure(:\d+)?)$/,
        "restart is no, on-failure[:N], always or unless-stopped",
      )
      .optional(),
    /**
     * Host PID / cgroup namespaces (a resource monitor watching sibling containers). Only allowed when
     * the benchmark registration opts in; recorded on the run.
     */
    hostPid: z.boolean().default(false),
    hostCgroup: z.boolean().default(false),
    /** No network at all (Compose `network_mode: none`); then `networks` must be empty. */
    noNetwork: z.boolean().default(false),
    /**
     * The role this service plays in the run (a simulator `sim`, a model server `policy`). A role
     * may request its own GPUs, allocated together with the run's and never shared with another role.
     */
    role: LeaseRole.optional(),
    devices: z.array(DeviceRequest).default([]),
    /** GPUs of this service's role (only with `role`). */
    gpus: z.number().int().min(0).optional(),
    /** Per-GPU budget; with gpusOf it is added to the owner's budget. */
    gpuMemGB: z.number().positive().optional(),
    /** Shared per-card peak reservation; with gpusOf, added to that owner. */
    gpuReservationGB: z.number().positive().optional(),
    /** Acceptable GPU models of this service's role, any of them (see `ResourceRequest.gpuModels`). */
    gpuModels: z.array(z.string().trim().min(1).max(40)).max(16).optional(),
    /**
     * Use another role's GPUs (`main` or a service role) without leasing extra cards. A declared
     * memory budget is added to that owner, including for model/simulator sharing and monitors.
     */
    gpusOf: LeaseRole.optional(),
    /** GPU models the role needs, e.g. `rtx` (advisory: checked against the card name). */
    gpuFeatures: z.array(z.string().max(20)).default([]),
  })
  .refine(
    (s) =>
      !s.noNetwork ||
      s.networks.length === 0 ||
      (s.networks.length === 1 && s.networks[0] === "default"),
    {
      message: "a service without network joins no networks",
    },
  )
  .refine((s) => Boolean(s.image) !== Boolean(s.dockerfile), {
    message: "a service needs exactly one of image or dockerfile",
  })
  .refine((s) => s.collect.every((p) => p.startsWith("/") && !hasDotDot(p)), {
    message: "service collect paths must be absolute container paths without `..`",
  });
export type ServiceSpec = z.infer<typeof ServiceSpec>;

export const Hook = z.object({
  /** Default: the run's own container. */
  service: ServiceName.optional(),
  command: z.string().min(1),
  timeoutSec: z.number().positive().default(60),
});
export type Hook = z.infer<typeof Hook>;

/** A per-run network; `internal` ones have no route out. `default` exists unless declared. */
export const NetworkSpec = z.object({ name: ServiceName, internal: z.boolean().default(false) });
export type NetworkSpec = z.infer<typeof NetworkSpec>;

/**
 * A second command in the same container once `command` has exited (or was stopped at its
 * timeout), with the state it left: e.g. a verifier that checks files and processes in place.
 */
export const RenderPhase = z.object({
  command: z.array(z.string()).min(1),
  timeoutMin: z.number().positive(),
  collect: z.array(ContainerPath).default([]),
});
export type RenderPhase = z.infer<typeof RenderPhase>;

export const AfterPhase = z
  .object({
    command: z.array(z.string()).min(1),
    timeoutMin: z.number().positive(),
    render: RenderPhase.optional(),
    env: z.record(z.string(), z.string()).default({}),
    /** Daemon variables for this phase only (e.g. grader keys); set by Orbit for bench runs. */
    passEnv: z.array(EnvName).default([]),
    /** Host paths copied to absolute container paths just before the phase. */
    copy: z.array(z.object({ source: z.string(), target: z.string() })).default([]),
    /** Network during the phase; default: unchanged. */
    network: z.boolean().optional(),
    /** Absolute paths copied to `output/after/<path>` once the phase has ended. */
    collect: z.array(ContainerPath).default([]),
  })
  .refine(
    (a) =>
      [...a.collect, ...a.copy.map((c) => c.target)].every(
        (p) => p.startsWith("/") && !hasDotDot(p),
      ) && a.copy.every((c) => c.source.startsWith("/")),
    { message: "after-phase paths must be absolute, without `..`" },
  );
export type AfterPhase = z.infer<typeof AfterPhase>;

/** How a run's after phase went (`skipped`: the run was cancelled or its container died first). */
export const AfterStatus = z.object({
  state: z.enum(["running", "succeeded", "failed", "timeout", "skipped", "error"]),
  exitCode: z.number().int().nullable(),
  reason: z.string().nullable(),
  startedAt: z.string().nullable(),
  endedAt: z.string().nullable(),
});
export type AfterStatus = z.infer<typeof AfterStatus>;

/** Lease for a service: its limits, or 1 CPU / 1 GB when it has none. */
/** What one service reserves: its own CPU/memory, plus the GPUs of the role it plays. */
export const serviceLease = (s: Pick<ServiceSpec, "cpus" | "memGB" | "role" | "gpus">) => ({
  cpus: s.cpus ?? 1,
  memGB: s.memGB ?? 1,
  gpus: s.role ? (s.gpus ?? 0) : 0,
});

/** A resource request of one role: the run's `main`, or a service that plays a role. */
export interface RoleRequest {
  role: string;
  gpus: number;
  gpuMemGB?: number;
  gpuReservationGB?: number;
  gpuIds?: string[];
  devices?: DeviceRequest[];
  gpuFeatures?: string[];
  /** Acceptable models, any of them. */
  gpuModels?: string[];
  cpus: number;
  memGB: number;
}

export const CheckpointPolicy = z.object({
  /** Maximum saved writable layer plus checkpoint files, excluding shared base layers. */
  maxSizeGB: z.number().positive().max(100).default(4),
});
export type CheckpointPolicy = z.infer<typeof CheckpointPolicy>;

export const RunResume = z.object({
  /** Override the Agent resume command, e.g. to inspect the restored environment without an API. */
  command: z.array(z.string()).min(1).optional(),
});
export type RunResumeInput = z.input<typeof RunResume>;

export const RunNoteText = z.string().max(100_000);
// Older daemons require "note". A conditional update must fail there, never silently overwrite.
export const RunNoteUpdate = z.union([
  z.strictObject({ note: RunNoteText }),
  z.strictObject({ expected: RunNoteText, replacement: RunNoteText }),
]);
export type RunNoteUpdate = z.infer<typeof RunNoteUpdate>;

export const RunCheckpoint = z.object({
  state: z.enum(["ready", "failed"]),
  imageId: z.string().nullable(),
  sizeBytes: z.number().nullable(),
  /** Command execution only; snapshot and artifact collection time is excluded. */
  executionMin: z.number().nonnegative().optional(),
  session: z.object({ harness: z.string(), sessionId: z.string() }).nullable(),
  createdAt: z.string(),
  reason: z.string().nullable(),
});
export type RunCheckpoint = z.infer<typeof RunCheckpoint>;

/** Frozen on submission, independent of any predicted durations. */
const SchedulingProgress = z
  .strictObject({
    releasedAtMs: z.int().nonnegative(),
    rounds: z.int().nonnegative(),
    sumMs: z.int().nonnegative(),
  })
  .refine((p) => p.rounds !== 0 || p.sumMs === 0, "initial progress must have zero elapsed time");

const Successor = z.strictObject({
  gapMs: z.int().nonnegative(),
  workMs: z.int().positive(),
  probability: z.number().min(0).max(1).default(1),
});

/** The current batch closes its predecessor. A label describes that incoming
 * edge, while stage groups opportunities going out of the current batch. */
const OnlineBatch = z
  .strictObject({
    stage: ProfileName,
    previous: ProfileName.optional(),
    continued: z.boolean().optional(),
    gapMs: z.int().nonnegative().optional(),
  })
  .refine(
    (b) =>
      (b.continued === undefined || b.previous !== undefined) &&
      (b.continued === true) === (b.gapMs !== undefined),
    "a labeled edge requires a predecessor and a gap only on continuation",
  );

const PhysicalCounts = z.strictObject({
  solves: z.int().positive(),
  separateVerifies: z.int().nonnegative(),
});
const NextStage = PhysicalCounts.extend({
  stage: ProfileName,
  gate: z.enum(["direct", "generate", "proposal-or-replay"]),
});
const StageKind = z.enum(["required", "conditional", "terminal", "unknown"]);

/** Frozen protocol facts. A measurement can advance even when a proposal did not. */
const Structure = z.strictObject({
  version: z.literal(1),
  planId: ProfileName,
  measurement: z.int().nonnegative(),
  stage: ProfileName,
  current: PhysicalCounts,
  remainingMeasurements: z.int().nonnegative(),
  outgoing: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("required"), next: NextStage }),
    z.strictObject({ kind: z.literal("conditional"), next: NextStage.optional() }),
    z.strictObject({ kind: z.literal("terminal") }),
    z.strictObject({ kind: z.literal("unknown") }),
  ]),
});

/** Queue order only. Cold starts can declare identity and progress without forecasts. */
export const SchedulingWorkload = z
  .strictObject({
    chain: ProfileName,
    batch: ProfileName,
    progress: SchedulingProgress.optional(),
    solveMs: z.int().positive().optional(),
    verifyMs: z.int().positive().optional(),
    next: Successor.optional(),
    online: OnlineBatch.optional(),
    structure: Structure.optional(),
  })
  .refine(
    (w) => !w.structure || (!!w.online && !w.next && !w.solveMs && !w.verifyMs),
    "structure requires online estimates without imported priors",
  )
  .refine(
    (w) => !w.online || (w.progress !== undefined && w.online.previous !== w.batch),
    "online estimation requires progress and a distinct predecessor",
  );
export type SchedulingWorkload = z.infer<typeof SchedulingWorkload>;

/** Interpret the producer's phase tags once at the Run boundary. A shared solve
 * holds one lease, then each member needs its own independent verification. */
export function workloadDuration(
  hint: SchedulingWorkload,
  tags: RunSpec["tags"],
  elapsed: number,
  ended: boolean,
): number | undefined {
  const ms =
    tags.phase === "verify"
      ? (hint.verifyMs ?? (hint.online ? undefined : hint.solveMs))
      : hint.solveMs;
  if (ms === undefined) return;
  const remaining = Math.max(1, ms - elapsed);
  if (ended || tags.phase !== "solve" || tags.verification !== "orbit:separate") return remaining;
  const members = Number(tags.batch_size ?? 1);
  return (
    remaining + (hint.verifyMs ?? 0) * (Number.isSafeInteger(members) && members > 0 ? members : 1)
  );
}

export const SchedulingPolicy = z.enum([
  "static-split",
  "fifo",
  "chain-rr",
  "sjf-cp",
  "online-lpt",
  "caas-adapted",
  "ready-best-fit",
  "gap-only",
  "feedback-first",
  "no-feedback",
  "lookahead",
  "coverage-first",
  "structure-first",
  "delivery-first",
]);
export type SchedulingPolicy = z.infer<typeof SchedulingPolicy>;

const SchedulingFallback = z.enum([
  "inconsistent",
  "budget",
  "missing-duration",
  "missing-successor",
  "missing-progress",
  "invalid-release",
]);

/** The policy set belongs to the daemon that issued the decision. Older events
 * retain their own alternatives as strategies are added or retired. */
export const SchedulingDecision = z
  .object({
    id: z.string().min(1),
    policy: z.string().min(1),
    fallback: SchedulingFallback.optional(),
    adaptive: AdaptiveConcurrency.optional(),
    structure: z
      .object({
        mode: z.enum([
          "coverage",
          "rotation",
          "visible",
          "work",
          "work-gap",
          "first-due",
          "measurement",
          "delivery-fraction",
          "delivery-work",
        ]),
        delivery: z
          .object({
            measurement: z.int().nonnegative(),
            total: z.int().positive(),
            solves: z.int().nonnegative(),
            separateVerifies: z.int().nonnegative(),
            direct: z.boolean(),
            remainingMs: z.int().positive().optional(),
          })
          .optional(),
        referenceId: z.string().min(1),
        comparableBatches: z.int().nonnegative(),
      })
      .optional(),
    forecast: z
      .object({
        structure: z
          .object({
            firstSolveLeased: z.boolean(),
            kind: StageKind,
            next: NextStage.optional(),
            workMs: z.int().positive().optional(),
            gapMs: z.int().nonnegative().optional(),
          })
          .optional(),
        solveSamples: z.int().nonnegative(),
        verifySamples: z.int().nonnegative(),
        opportunities: z.int().nonnegative(),
        continuations: z.int().nonnegative(),
        workSamples: z.int().nonnegative(),
        gapMs: z.int().nonnegative().optional(),
        probability: z.number().min(0).max(1).optional(),
        solveMs: z.int().positive().optional(),
        verifyMs: z.int().positive().optional(),
        next: Successor.optional(),
      })
      .optional(),
    fallbacks: z.record(z.string().min(1), SchedulingFallback).optional(),
    caas: z
      .object({
        bandSec: z.union([z.int().positive(), z.literal("inf")]),
        bucketSec: z.int().positive(),
        arrivalBand: z.int().nonnegative(),
        rounds: z.int().nonnegative(),
        durationBucket: z.int().nonnegative(),
        depthOpportunity: z.boolean(),
      })
      .optional(),
    choices: z.record(z.string().min(1), z.string().min(1)),
    projections: z.array(
      z.object({
        id: z.string().min(1),
        barrierMs: z.number().nonnegative(),
        finishMs: z.number().nonnegative(),
      }),
    ),
    feasibleRuns: z.int().positive(),
    feasibleChains: z.int().positive(),
    slots: z.int().positive(),
    planningMs: z.number().nonnegative(),
    computeMs: z.number().nonnegative().optional(),
  })
  .refine((d) => Object.hasOwn(d.choices, d.policy), "missing choice for the recorded policy");
export type SchedulingDecision = z.infer<typeof SchedulingDecision>;

export const RunSpec = z
  .object({
    name: z.string().max(RUN_NAME_MAX_LENGTH).optional(),
    group: z.string().max(200).optional(),
    /** Absolute path of a git repository to snapshot into /workspace. */
    project: z.string().optional(),
    image: z.string().optional(),
    /** Dockerfile path; relative paths resolve against `project`. Build context is its directory. */
    dockerfile: z.string().optional(),
    command: z.array(z.string()).min(1),
    resources: ResourceRequest.prefault({}),
    /** Submit without entering automatic scheduling until a placement is selected. */
    manual: z.boolean().optional(),
    /** Device requirements of the main container; an alternative to resources.devices. */
    devices: z.array(DeviceRequest).default([]),
    mounts: z.array(Mount).default([]),
    env: z.record(z.string(), z.string()).default({}),
    network: z.boolean().default(true),
    /** Share the host network namespace (ignored when `network` is false). */
    hostNetwork: z.boolean().default(false),
    /** Auth profile: installs the matching Agent CLI and its credentials in the container. */
    auth: ProfileName.optional(),
    snapshot: z.boolean().default(true),
    /** Run as root instead of the host user (files in outputs are then root-owned). */
    root: z.boolean().default(false),
    /** Run the command as this existing image account; initialization and later phases keep the image user. */
    commandUser: z
      .string()
      .regex(/^[a-z_][a-z0-9_-]{0,31}$/)
      .optional(),
    timeoutMin: z.number().positive().optional(),
    /** Save local filesystem and native session state before failure cleanup. */
    checkpoint: CheckpointPolicy.optional(),
    /** Reject retired workflow input while retaining ordinary unknown-field compatibility. */
    warm: z
      .unknown()
      .refine((value): boolean => value === undefined, "Warm workflow has been retired")
      .optional(),
    tags: z.record(z.string(), z.string()).default({}),
    /** Values that define this run within its group (e.g. sweep params); used by compare views. */
    params: z.record(z.string(), z.string()).default({}),
    parentId: z.string().optional(),
    agent: AgentRef.optional(),
    trajectory: AtifSource.optional(),
    feedbackFile: FeedbackPath.optional(),
    /**
     * `docker` runs `command` in one container; `process` runs it on the host (a native benchmark
     * runner) with a private HOME, the leased GPUs in CUDA_VISIBLE_DEVICES and a `docker` shim that
     * labels, cleans up and injects auth into the containers it starts.
     */
    backend: z.enum(["docker", "process"]).default("docker"),
    /**
     * Compose projects a process run starts: `concurrent` (default) fits all live projects in the
     * lease together; `sequential` sizes the lease for the largest one and refuses to start a
     * project while an earlier one still has resources.
     */
    composeProjects: z.enum(["concurrent", "sequential"]).optional(),
    /** Working directory of a process run (default: the code snapshot, else the project, else the run directory). */
    cwd: z.string().optional(),
    /** Container working directory: an absolute path, or `image` for the image's WORKDIR. */
    workdir: z.string().optional(),
    /** Higher priorities go first. Workload hints can order ties under an opt-in policy. */
    priority: z.number().int().default(0),
    workload: SchedulingWorkload.optional(),
    /** Absolute container paths copied to `output/collected/<path>` after exit, before removal. */
    collect: z.array(ContainerPath).default([]),
    /**
     * Variables copied from the daemon environment at launch (never stored). Values of names that
     * look secret (KEY, TOKEN, SECRET, PASSWORD) are redacted from logs.
     */
    passEnv: z.array(EnvName).default([]),
    /** Options rendered into the Agent command, also applied to its home and session resumes. */
    agentOptions: z
      .object({
        model: z.string().min(1).optional(),
        effort: z
          .string()
          .regex(/^[A-Za-z0-9_-]+$/)
          .optional(),
        /** Agent CLI release (`Method.agentVersion`); the Run uses that installed release. */
        version: z
          .string()
          .regex(/^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$/)
          .optional(),
      })
      .optional(),
    /** Method bundle directory copied into the Agent home (AGENTS.md / CLAUDE.md, skills). */
    agentBundle: z.string().optional(),
    /** Read-only local inputs to recheck after queueing, just before execution. */
    inputPins: z.array(InputPin).optional(),
    /** Private, read-only solve inputs staged by the evaluation engine. */
    solveInputs: InputPin.optional(),
    /** Frozen content expected when the Agent bundle is installed, including generated tools. */
    agentBundleDigest: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    /**
     * Identity parts of the Agent fixed at submission (harness/identity.ts LAUNCH_PARTS: definition,
     * host CLI, Node runtime, profile endpoint); the Run does not start when they differ.
     */
    agentPin: z
      .partialRecord(z.enum(["definition", "cli", "node", "endpoint"]), z.string())
      .optional(),
    /** Service containers started (healthy) before the run's container and removed with it. */
    services: z.array(ServiceSpec).default([]),
    /**
     * Networks of a run with services. `default` (added when missing) is internal when `network` is
     * false; the run's container joins `runNetworks` as `main`.
     */
    networks: z.array(NetworkSpec).default([]),
    runNetworks: z.array(ServiceName).default(["default"]),
    /** Services the run's container waits for (healthy, or running without a health check). */
    dependsOn: z.array(ServiceName).default([]),
    /** A phase run in the same container after `command` (docker runs). */
    after: AfterPhase.optional(),
    /** Absolute directories created in the container before `command`. */
    mkdirs: z.array(z.string()).default([]),
    /** Named volumes created for the run (with services) and removed with it. */
    volumes: z.array(VolumeName).default([]),
    /** Run volumes mounted into the run's own container. */
    volumeMounts: z.array(VolumeMount).default([]),
    /** PID limit of the run's own container. */
    pidsLimit: z.number().int().positive().optional(),
    /** Size of the run container's /dev/shm in GB (default: half its memory, 1–16 GB). */
    shmGB: z.number().positive().max(256).optional(),
    /** Override the image's ENTRYPOINT of the run's own container. */
    entrypoint: z.string().min(1).optional(),
    /**
     * Shell commands run once `command` has exited, in the run's container (kept for them) or in a
     * service, before anything is collected.
     */
    hooks: z.array(Hook).default([]),
  })
  .refine(
    (s) =>
      s.backend === "process"
        ? !s.image && !s.dockerfile
        : Boolean(s.image) !== Boolean(s.dockerfile),
    { message: "exactly one of image or dockerfile is required (none for process runs)" },
  )
  .refine((s) => !s.workdir || s.workdir === "image" || s.workdir.startsWith("/"), {
    message: "workdir must be an absolute path or `image`",
  })
  .refine((s) => s.collect.every((p) => p.startsWith("/") && !hasDotDot(p)), {
    message: "collect paths must be absolute container paths without `..`",
  })
  .refine((s) => s.mkdirs.every((p) => p.startsWith("/") && !hasDotDot(p)), {
    message: "mkdirs must be absolute container paths without `..`",
  })
  .refine(
    (s) => {
      const targets = s.mounts.map((m) => m.target);
      return (
        targets.every(
          (t) =>
            t.startsWith("/") &&
            !hasDotDot(t) &&
            !RESERVED_TARGET.test(t) &&
            // /workspace is taken only when the run has code (a project) there.
            !(s.project && WORKSPACE_TARGET.test(t)),
        ) && new Set(targets).size === targets.length
      );
    },
    {
      message:
        "mount targets must be distinct absolute paths without `..`, outside /orbit (and /workspace with a project)",
    },
  )
  .superRefine((s, ctx) => {
    if (s.resources.gpuReservationGB && s.resources.gpus === 0)
      ctx.addIssue({
        code: "custom",
        path: ["resources", "gpuReservationGB"],
        message: "gpuReservationGB requires at least one GPU",
      });
    for (const service of s.services) {
      if (service.gpuReservationGB && !service.gpusOf && (!service.role || !service.gpus))
        ctx.addIssue({
          code: "custom",
          path: ["services"],
          message: "A service GPU reservation requires its own GPU role or gpusOf",
        });
      if (service.gpusOf) {
        const ownerReservation =
          service.gpusOf === "main"
            ? s.resources.gpuReservationGB
            : s.services.find((item) => item.role === service.gpusOf)?.gpuReservationGB;
        if (ownerReservation && !service.gpuReservationGB)
          ctx.addIssue({
            code: "custom",
            path: ["services"],
            message: `Shared GPU owner ${service.gpusOf} requires an explicit gpuReservationGB for service ${service.name}`,
          });
      }
    }
    if (s.agentOptions && !s.auth)
      ctx.addIssue({
        code: "custom",
        path: ["agentOptions"],
        message: "agentOptions requires auth",
      });
    if (s.agentPin && !s.auth)
      ctx.addIssue({ code: "custom", path: ["agentPin"], message: "agentPin requires auth" });
    if (s.agentBundleDigest && (!s.agentBundle || !s.auth))
      ctx.addIssue({
        code: "custom",
        path: ["agentBundleDigest"],
        message: "agentBundleDigest requires agentBundle and auth",
      });

    if (s.commandUser && (s.backend !== "docker" || !s.root || s.project || s.checkpoint))
      ctx.addIssue({
        code: "custom",
        message:
          "commandUser needs a Docker image started as root, without a project or checkpoint",
      });
    if (
      s.checkpoint &&
      (s.backend !== "docker" ||
        s.services.length ||
        s.mounts.some((m) => m.mode === "rw") ||
        (s.project && !s.snapshot))
    )
      ctx.addIssue({
        code: "custom",
        message:
          "checkpoints require local Docker runs without services, external writable mounts or a live project mount",
      });
    if (s.devices.length && s.resources.devices.length)
      ctx.addIssue({ code: "custom", message: "use devices or resources.devices, not both" });
    if (s.backend !== "docker" && (s.devices.length || s.resources.devices.length))
      ctx.addIssue({ code: "custom", message: "devices need the docker backend" });
    if (s.composeProjects && s.backend !== "process")
      ctx.addIssue({ code: "custom", message: "composeProjects needs the process backend" });
    const problem = servicesProblem(s);
    if (problem) ctx.addIssue({ code: "custom", message: problem });
    if ((s.after || s.hooks.length) && s.backend !== "docker")
      ctx.addIssue({ code: "custom", message: "after phases and hooks need the docker backend" });
    for (const h of s.hooks)
      if (h.service && !s.services.some((x) => x.name === h.service))
        ctx.addIssue({ code: "custom", message: `hook for unknown service ${h.service}` });
  });
export type RunSpec = z.infer<typeof RunSpec>;
export type RunSpecInput = z.input<typeof RunSpec>;

/** Reject misspelled limits before applying defaults. Retained Runs still use RunSpec. */
export const RunSubmissionSpec = RunSpec.safeExtend({
  resources: z
    .strictObject(ResourceRequest.shape, {
      error: (issue) =>
        issue.code === "unrecognized_keys"
          ? `Unknown resource field. Allowed fields are ${Object.keys(ResourceRequest.shape).join(", ")}.`
          : undefined,
    })
    .prefault({}),
});

export const RunSubmissionRequestId = z.uuid().transform((value) => value.toLowerCase());
export const RunSubmissionIdentity = z.strictObject({
  requestId: RunSubmissionRequestId,
  payloadDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
});
export type RunSubmissionIdentity = z.infer<typeof RunSubmissionIdentity>;
/** Offline CLI projection; the digest uses the same normalized submission as the client. */
export const RunSubmissionPlan = z.strictObject({
  spec: RunSubmissionSpec,
  folder: Folder,
  payloadDigest: RunSubmissionIdentity.shape.payloadDigest,
});
export const RunSubmissionFailure = z.strictObject({
  error: z.strictObject({
    kind: z.enum(["rejected", "uncertain"]),
    message: z.string(),
    status: z.number().int().optional(),
  }),
});

/** Older daemons reject this envelope instead of silently discarding its retry identity. */
export const RunSubmissionEnvelope = z.strictObject({
  requestId: RunSubmissionRequestId,
  spec: RunSubmissionSpec,
});
export const RunSubmission = z.union([
  RunSubmissionEnvelope,
  RunSubmissionSpec.and(z.object({ requestId: z.never().optional() })),
]);
export type RunSubmissionInput = z.input<typeof RunSubmission>;

/** Why a run's services, networks and dependencies do not fit together, or null. */
function servicesProblem(s: {
  volumes: string[];
  volumeMounts: VolumeMount[];
  services: ServiceSpec[];
  networks: NetworkSpec[];
  runNetworks: string[];
  dependsOn: string[];
  backend: string;
  hostNetwork: boolean;
  resources: { gpus: number };
}): string | null {
  const vols = new Set(s.volumes);
  for (const m of [...s.volumeMounts, ...s.services.flatMap((x) => x.volumes)])
    if (!vols.has(m.volume)) return `unknown volume ${m.volume}`;
  if (s.services.length === 0) {
    if (s.volumes.length) return "volumes need services";
    const plain =
      s.networks.length === 0 &&
      s.dependsOn.length === 0 &&
      s.runNetworks.length === 1 &&
      s.runNetworks[0] === "default";
    return plain ? null : "networks and dependsOn need services";
  }
  if (s.backend !== "docker") return "services need the docker backend";
  if (s.services.some((x) => x.devices.length && !x.role))
    return "services requesting devices need a role";
  const roles = s.services.flatMap((x) => (x.role ? [x.role] : []));
  if (roles.includes("main") || new Set(roles).size !== roles.length)
    return "service roles must be distinct and cannot be main";
  // A role's GPUs are wired into that service's container, which only exists next to the run.
  if (s.services.some((x) => !x.role && ((x.gpus ?? 0) > 0 || x.gpuModels?.length)))
    return "only services with a role may request GPUs";
  for (const x of s.services.filter((y) => y.gpusOf)) {
    if (x.role || x.gpus) return `service ${x.name}: gpusOf excludes its own role and GPUs`;
    const owner =
      x.gpusOf === "main"
        ? s.resources.gpus
        : (s.services.find((y) => y.role === x.gpusOf)?.gpus ?? 0);
    if (owner <= 0) return `service ${x.name}: gpusOf ${x.gpusOf} names no role with GPUs`;
  }
  const roleGpus = s.services.filter((x) => x.role && (x.gpus ?? 0) > 0);
  if (roleGpus.length) {
    if (s.hostNetwork) return "services with GPUs do not work with host networking";
  }
  if (s.hostNetwork) return "services do not work with host networking";
  const names = s.services.map((x) => x.name);
  if (names.includes("main")) return "service name `main` is the run's own container";
  if (new Set(names).size !== names.length) return "service names must be distinct";
  const nets = new Set(["default", ...s.networks.map((n) => n.name)]);
  for (const n of [...s.runNetworks, ...s.services.flatMap((x) => x.networks)])
    if (!nets.has(n)) return `unknown network ${n}`;
  for (const d of [...s.dependsOn, ...s.services.flatMap((x) => x.dependsOn)])
    if (!names.includes(d)) return `unknown service ${d} in dependsOn`;
  return serviceOrder(s.services) ? null : "service dependencies form a cycle";
}

/** Services in start order (dependencies first), or null when they form a cycle. */
export function serviceOrder<T extends { name: string; dependsOn: string[] }>(
  services: T[],
): T[] | null {
  const out: T[] = [];
  const done = new Set<string>();
  let left = [...services];
  while (left.length) {
    const ready = left.filter((x) => x.dependsOn.every((d) => done.has(d)));
    if (!ready.length) return null;
    for (const x of ready) done.add(x.name);
    out.push(...ready);
    left = left.filter((x) => !done.has(x.name));
  }
  return out;
}

/**
 * The lease a run needs, per role (design §4.2): `main`, plus each service with a `role` (a
 * simulator, a policy server) and its own GPU/memory request. Services without a role reserve CPU
 * and memory only, unless gpusOf adds their per-GPU memory budget to an existing owner.
 * `allocateRoles` decides the assignments together, so a run never starts with half a requirement.
 */
export function roleRequests(
  s: Pick<RunSpec, "resources" | "services"> & Partial<Pick<RunSpec, "devices">>,
): RoleRequest[] {
  const roles: RoleRequest[] = [
    {
      role: "main",
      devices: s.devices?.length ? s.devices : s.resources.devices,
      gpus: s.resources.gpus,
      ...(s.resources.gpuMemGB ? { gpuMemGB: s.resources.gpuMemGB } : {}),
      ...(s.resources.gpuReservationGB ? { gpuReservationGB: s.resources.gpuReservationGB } : {}),
      ...(s.resources.gpuIds ? { gpuIds: s.resources.gpuIds } : {}),
      ...(s.resources.gpuModels?.length ? { gpuModels: s.resources.gpuModels } : {}),
      cpus:
        s.resources.cpus + s.services.filter((x) => !x.role).reduce((n, x) => n + (x.cpus ?? 1), 0),
      memGB:
        s.resources.memGB +
        s.services.filter((x) => !x.role).reduce((n, x) => n + (x.memGB ?? 1), 0),
    },
  ];
  for (const x of s.services)
    if (x.role)
      roles.push({
        role: x.role,
        devices: x.devices,
        gpus: x.gpus ?? 0,
        ...(x.gpuMemGB ? { gpuMemGB: x.gpuMemGB } : {}),
        ...(x.gpuReservationGB ? { gpuReservationGB: x.gpuReservationGB } : {}),
        ...(x.gpuFeatures ? { gpuFeatures: x.gpuFeatures } : {}),
        ...(x.gpuModels?.length ? { gpuModels: x.gpuModels } : {}),
        cpus: x.cpus ?? 1,
        memGB: x.memGB ?? 1,
      });
  for (const service of s.services) {
    if (!service.gpusOf) continue;
    const owner = roles.find((role) => role.role === service.gpusOf);
    if (owner && service.gpuMemGB) owner.gpuMemGB = (owner.gpuMemGB ?? 0) + service.gpuMemGB;
    if (owner?.gpuReservationGB && service.gpuReservationGB)
      owner.gpuReservationGB += service.gpuReservationGB;
  }
  return roles;
}

/** The whole run's request: CPU, memory and GPUs summed over its roles. */
export function leaseRequest(
  s: Pick<RunSpec, "resources" | "services"> & Partial<Pick<RunSpec, "devices">>,
): ResourceRequest {
  const roles = roleRequests(s);
  const extra = s.services.filter((x) => !x.role).map(serviceLease);
  // Model restrictions are per role (see `roleRequests`), not of the summed GPUs.
  const { gpuModels: _models, ...resources } = s.resources;
  return {
    ...resources,
    gpus: roles.reduce((n, r) => n + r.gpus, 0),
    devices: roles.flatMap((r) => r.devices ?? []),
    cpus:
      s.resources.cpus +
      extra.reduce((a, x) => a + x.cpus, 0) +
      roles.slice(1).reduce((a, r) => a + r.cpus, 0),
    memGB:
      s.resources.memGB +
      extra.reduce((a, x) => a + x.memGB, 0) +
      roles.slice(1).reduce((a, r) => a + r.memGB, 0),
  };
}

export const RunState = z.enum([
  "queued",
  "starting",
  "running",
  "succeeded",
  "failed",
  "cancelled",
  "lost",
]);
export type RunState = z.infer<typeof RunState>;
export const TERMINAL_STATES: readonly RunState[] = ["succeeded", "failed", "cancelled", "lost"];
export const isTerminal = (s: RunState) => TERMINAL_STATES.includes(s);

export const CodeSnapshot = z.object({
  repo: z.string(),
  /** Project path relative to the repo root; the container starts in /workspace/<subdir>. */
  subdir: z.string(),
  /** Captured main Dockerfile relative to the repository, null for an external build context. */
  dockerfile: z.string().min(1).nullable().optional(),
  commit: z.string().nullable(),
  branch: z.string().nullable(),
  dirty: z.boolean(),
  /** Files changed relative to HEAD (tracked modifications + untracked). */
  changedFiles: z.array(z.string()),
  /** Gitlinks and nested repositories whose contents were excluded from the snapshot. */
  skippedSubmodules: z.array(z.string()).default([]),
  fileCount: z.number().int(),
  bytes: z.number().int(),
});
export type CodeSnapshot = z.infer<typeof CodeSnapshot>;

/** Resource use and failure evidence; an initialized record may have no usable readings. */
export const RunUsage = z.object({
  /** Usable CPU counter intervals; the first RAM/GPU reading needs no CPU interval. */
  samples: z.number().int(),
  /** Successful RAM/GPU readings; absent when historical coverage is unknown. */
  memorySamples: z.number().int().nonnegative().optional(),
  gpuSamples: z.number().int().nonnegative().optional(),
  /** Complete io.stat readings and observed cumulative block I/O across container cgroups. */
  ioSamples: z.number().int().nonnegative().optional(),
  ioReadBytes: z.number().int().nonnegative().optional(),
  ioWriteBytes: z.number().int().nonnegative().optional(),
  /** Peak memory: container cgroup peak; process runs: RSS of the group plus child containers. */
  peakMemGB: z.number(),
  peakCpus: z.number(),
  meanCpus: z.number(),
  /** Peak GPU memory summed over the leased GPUs (null without GPUs or nvidia-smi). */
  peakGpuMemGB: z.number().nullable(),
  /** Largest measured card total for this Run, including services; absent in old records. */
  peakGpuMemPerCardGB: z.number().nonnegative().nullable().optional(),
  /** Processes the kernel killed for memory inside the run (the run may have continued). */
  oomKills: z.number().int().default(0),
  /** The run itself ended because it ran out of memory. */
  oomKilled: z.boolean().default(false),
});
export type RunUsage = z.infer<typeof RunUsage>;

export const RunPhase = z.object({
  name: z.enum(["quiesce", "finalize", "render", "collect", "stop-services"]),
  state: z.enum(["pending", "running", "done", "failed", "skipped", "timeout"]),
  startedAt: z.string().nullable().default(null),
  endedAt: z.string().nullable().default(null),
  deadlineAt: z.string().optional(),
  exitCode: z.number().int().optional(),
  reason: z.string().optional(),
  attempts: z.number().int().min(0).default(0),
});
export type RunPhase = z.infer<typeof RunPhase>;

/** Session-reported totals; input includes cache reads/writes, output includes reasoning. */
export const RunTokens = z.object({
  input: z.number().int().nonnegative().nullable(),
  cachedInput: z.number().int().nonnegative().nullable(),
  cacheWrite: z.number().int().nonnegative().nullable(),
  output: z.number().int().nonnegative().nullable(),
  reasoning: z.number().int().nonnegative().nullable(),
  calls: z.number().int().nonnegative().nullable(),
  costUsd: z.number().nonnegative().optional(),
  source: z.literal("session"),
});
export type RunTokens = z.infer<typeof RunTokens>;

/** Subtotals over recorded, distinct solve runs, independent of evaluation validity. */
export const TokenUsage = z.object({
  runs: z.number().int().nonnegative(),
  recordedRuns: z.number().int().nonnegative(),
  tokens: RunTokens.nullable(),
});
export type TokenUsage = z.infer<typeof TokenUsage>;

export const RunTrajectory = z.object({
  source: AtifSource.optional(),
  schema: z.enum(["ATIF-v1.5", "ATIF-v1.6", "ATIF-v1.7", "ATIF-v1.8"]),
  steps: z.number().int().nonnegative(),
  completeness: z.enum(["complete", "truncated", "agent-only", "environment-only"]),
  importer: z.object({ name: z.string(), version: z.number().int().positive() }),
  /** Content digest of the saved document; replaced versions stay readable under it. */
  digest: z.string().optional(),
});
export type RunTrajectory = z.infer<typeof RunTrajectory>;

export const RunPlacement = z.discriminatedUnion("mode", [
  z.strictObject({ mode: z.literal("auto") }),
  z.strictObject({ mode: z.literal("manual") }),
  z.strictObject({
    mode: z.literal("target"),
    node: z.string().min(1),
    gpuIds: z.array(z.string().min(1)).min(1).optional(),
  }),
]);
export type RunPlacement = z.infer<typeof RunPlacement>;

export const PlacementPreview = z.strictObject({
  status: z.enum(["ready", "wait", "blocked"]),
  reason: z.string(),
});
export type PlacementPreview = z.infer<typeof PlacementPreview>;

export const Run = z.object({
  /** Certified at local benchmark admission. Never a RunSpec or remote submission option. */
  inferenceFree: z.literal(true).optional(),
  transcript: RunTranscript.optional(),
  id: z.string(),
  submission: RunSubmissionIdentity.optional(),
  /** Overlay on the original resource constraints. Absent on older and ordinary automatic Runs. */
  placement: RunPlacement.optional(),
  // Retired Warm settings are readable evidence, never accepted by RunSpec submissions.
  spec: RunSpec.safeExtend({ warm: z.unknown().optional() }),
  warm: z.unknown().optional(),
  state: RunState,
  /** Why the run is queued or how it ended, in one line. */
  reason: z.string().nullable(),
  /** Last scheduling decision; only meaningful while queued. Claims are not active leases. */
  queue: z
    .object({
      protectedOn: z.string().optional(),
      blockedBy: z.array(z.object({ node: z.string(), runId: z.string() })),
    })
    .optional(),
  exitCode: z.number().int().nullable(),
  node: z.string(),
  /** Image name or tag the run used (`spec.image`, or the tag built from its Dockerfile). */
  image: z.string().nullable(),
  /** Content id (`sha256:…`) of that image when the run started, for reproducing it. */
  imageId: z.string().nullable().default(null),
  containerId: z.string().nullable(),
  lease: Lease.nullable(),
  code: CodeSnapshot.nullable(),
  /** Process runs: host pid and its start time (clock ticks) to tell it from a reused pid. */
  proc: z.object({ pid: z.number().int(), start: z.string() }).nullable().default(null),
  cleanup: z.enum(["pending", "done", "failed"]),
  checkpoint: RunCheckpoint.nullable().default(null),
  /** True on the primary for a run placed on another node: this record mirrors that node's run. */
  remote: z.boolean().default(false),
  /** Read projection of the existing remote_sync row; absent on local Runs/older APIs. */
  recordSync: z.enum(["pending", "complete", "unknown"]).optional(),
  /** Receipt for a remote solve's verified local copy, independent of execution and cleanup. */
  remoteOutput: z
    .union([z.object({ digest: InputPin.shape.digest }), z.object({ error: z.string() })])
    .optional(),
  /** On a worker: the primary node that submitted the run. */
  origin: z.string().nullable().default(null),
  note: z.string(),
  /** Folder for organizing (movable; a bench run follows its job). */
  folder: Folder.default(""),
  usage: RunUsage.nullable().default(null),
  feedback: FeedbackRef.nullable().optional(),
  trajectory: RunTrajectory.nullable().default(null),
  tokens: RunTokens.nullable().default(null),
  /** The run's service containers; `failure` says how one broke while the run was going. */
  services: z
    .array(
      z.object({
        name: z.string(),
        containerId: z.string().nullable(),
        failure: z.string().nullable(),
        stopState: z.enum(["running", "done", "failed"]).optional(),
        stopReason: z.string().optional(),
      }),
    )
    .default([]),
  /** The after phase (`spec.after`), once it was reached. */
  after: AfterStatus.nullable().default(null),
  phases: z.array(RunPhase).default([]),
  stopRequested: z.enum(["cancel", "timeout"]).nullable().default(null),
  /** Bytes in this node's directory after cleanup and, for remote Runs, record synchronization. */
  sizeBytes: z.number().nullable().default(null),
  createdAt: z.string(),
  startedAt: z.string().nullable(),
  endedAt: z.string().nullable(),
});
export type Run = z.infer<typeof Run>;

/** Fields used to charge an active lease against concurrency and chain limits. */
export const AdmissionRun = Run.pick({ remote: true, origin: true, inferenceFree: true }).extend({
  spec: z.object({
    backend: RunSpec.shape.backend,
    composeProjects: RunSpec.shape.composeProjects,
    workload: RunSpec.shape.workload,
  }),
});
export type AdmissionRun = z.infer<typeof AdmissionRun>;

/** Run evidence used by report publication and comparison, independent of launch settings. */
export const ReportRun = Run.pick({
  id: true,
  state: true,
  cleanup: true,
  startedAt: true,
  endedAt: true,
  tokens: true,
  feedback: true,
  trajectory: true,
});
export type ReportRun = z.infer<typeof ReportRun>;

/** A process writes directly to its log. Cleanup can outlive the execution result. */
export const needsLogRedaction = (run: Run) =>
  run.spec.backend === "process" && (!isTerminal(run.state) || run.cleanup !== "done");

/** The fields needed for a group notification, without per-Run configuration and evidence. */
export const GroupRun = Run.pick({ id: true, state: true, reason: true }).extend({
  spec: z.object({ name: RunSpec.shape.name, group: RunSpec.shape.group }),
});
export type GroupRun = z.infer<typeof GroupRun>;

export const RunCompletion = Run.pick({ id: true, state: true, cleanup: true }).extend({
  lease: Lease.pick({ state: true }).nullable(),
});
export type RunCompletion = z.infer<typeof RunCompletion>;

export const RunSubmissionLookup = z.strictObject({ run: Run.nullable() });
export type RunSubmissionLookup = z.infer<typeof RunSubmissionLookup>;

export const RunCursor = z.object({ createdAt: z.string().min(1), id: z.string().min(1) });
export type RunCursor = z.infer<typeof RunCursor>;
export const RunFilter = z.object({
  before: RunCursor.optional(),
  states: z.array(RunState).optional(),
  group: z.string().optional(),
  /** This folder and its subfolders. */
  folder: z.string().optional(),
  limit: z.number().int().nonnegative().optional(),
});
export type RunFilter = z.infer<typeof RunFilter>;
export const RunList = z.object({ runs: z.array(Run), next: RunCursor.nullable().default(null) });
export type RunList = z.infer<typeof RunList>;

/** Result of deleting runs (or a bench job's runs). */
export const RunDeletion = z.object({
  deleted: z.array(z.string()),
  /** Run or Job directories and checkpoint image tags that could not be removed. */
  leftovers: z.array(z.string()),
});
export type RunDeletion = z.infer<typeof RunDeletion>;
