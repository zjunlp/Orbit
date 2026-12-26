// What the Run service's own modules (cleanup, preflight, remote placement, reconcile, trajectories,
// checkpoints) share: the execution host given to backends plus the L3 state behind admission,
// remote placement and evidence. Built once by RunService; modules call each other directly.
import type { AtifTrajectory, NodeResources, Run, RunEvent, RunSpec } from "../contracts/index.ts";
import type { ExecutionHost } from "../executor/host.ts";
import type { RemotePlacement } from "./placement.ts";
import type { RunServiceDeps } from "./service.ts";

export interface QueuedOutput {
  root: string;
  log: string;
}

export interface RunContext extends ExecutionHost {
  readonly deps: RunServiceDeps;
  readonly staticChains?: readonly string[];
  /** Worker nodes; null until the cluster module starts. */
  readonly remote: RemotePlacement | null;
  /** `<run>@<node>` pairs whose node refused the run: not placed there again for a while. */
  readonly refused: Map<string, { why: string; until: number }>;
  /** Runs from a primary still being received. */
  readonly receiving: Map<string, Promise<Run>>;
  /** Output reserved here, while the Run can still enter the local queue. */
  readonly queuedOutputs: Map<string, QueuedOutput>;
  /** Persisted change without an event of its own. */
  changed(run: Run, event?: RunEvent): void;
  /** Run the scheduler now. */
  tick(): Promise<void>;
  hardware(): Promise<NodeResources>;
  resources(force?: boolean): Promise<NodeResources>;
  trajectory(id: string, finalized?: boolean): Promise<AtifTrajectory | null>;
  requeueRemote(id: string, why: string): void;
  loseRemote(id: string, why: string): void;
  /** Admission's hard constraints on this node (RunService keeps it replaceable in tests). */
  localBlocker(spec: RunSpec, snapshot?: NodeResources): Promise<string | null>;
}
