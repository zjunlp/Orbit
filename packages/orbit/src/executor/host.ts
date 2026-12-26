// What an execution backend (L4) needs from the Run service (L3) while it runs one leased Run: the
// record and its directories, persistence of state and events, the end of execution (finalize
// hands the Run back to L3 for evidence and confirmed cleanup), timeouts and stop requests, and the
// Agent prepared for it. Backends call each other directly; they never decide queueing, leases
// or scores.
import type { OrbitPaths, RunDirs } from "../config/paths.ts";
import type { Run, RunState } from "../contracts/index.ts";
import type { Redactor } from "../lib/redact.ts";
import type { Store } from "../store/index.ts";
import type { Control } from "./control.ts";
import type { GpuMode } from "./docker.ts";
import type { UsageHistory } from "./history.ts";
import type { UsageSampler } from "./usage.ts";

/** The Agent CLI and credentials prepared for a run's `spec.auth` (see harness `prepareAgent`). */
export interface PreparedAgent {
  mounts: { source: string; target: string; mode: "ro" }[];
  /** Search paths for the CLI and any supplied runtime, including image installs. */
  pathDirs: string[];
  /** Non-secret environment. */
  env: Record<string, string>;
  /** Secret environment, passed through a private env file. */
  secretEnv: Record<string, string>;
  /** The host CLI when the definition mounts one. */
  cli: { version: string } | null;
  /** Shell command the run executes before the Agent (`install` Agents). */
  setup: string | null;
}

export interface ExecutionHost {
  readonly store: Store;
  readonly paths: OrbitPaths;
  readonly node: string;
  /** Label value of this Orbit home on Docker resources. */
  readonly homeLabel: string;
  readonly gpuMode: GpuMode;
  readonly stopped: boolean;
  /** Command prefix of this orbit binary; process runs get a docker shim calling it. */
  readonly shim: string[] | undefined;
  /** Resource sampling period (ms). */
  readonly usageMs: number | undefined;
  readonly usageHistory?: UsageHistory;
  /** Runs with an active launch or watch task in this process. */
  readonly active: Map<string, Control>;
  readonly samplers: Map<string, UsageSampler>;
  readonly cgroupDirs: Map<string, string>;
  dirs(id: string): RunDirs;
  snapshotDockerfile(run: Run, workspace: string): string | null;
  mustGet(id: string): Run;
  /** Persist a run and record an event; emits the run change. */
  save(run: Run, kind?: string, message?: string): void;
  /** End of execution: L3 records the outcome, collects evidence and cleans up before release. */
  finalize(run: Run, state: RunState, exitCode: number | null, reason: string | null): Promise<Run>;
  /** The run's control entry, taking over a stop requested before it existed. */
  control(id: string): Control;
  armTimeout(run: Run): void;
  disarmTimeout(id: string): void;
  redactor(run?: Run): Redactor;
  /** Host path of a named dataset on this node, or null. */
  datasetPath(name: string): string | null;
  prepareAgent(run: Run, dirs: RunDirs): Promise<PreparedAgent>;
  /** Save a failed run's filesystem and session (`RunSpec.checkpoint`). */
  captureCheckpoint(id: string, containerId: string, executionMin: number): Promise<void>;
}
