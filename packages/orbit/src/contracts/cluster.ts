import { z } from "zod";
import { Harness } from "./auth.ts";
import { ProfileName } from "./common.ts";
import { DatasetSource } from "./datasets.ts";
import { Lease, NodeResources } from "./resources.ts";
import { CodeSnapshot, RunSpec } from "./runs.ts";

/** A named dataset or weights directory: the name is shared, the path is local to each node. */
export const DatasetInput = z.object({
  name: ProfileName,
  path: z.string().refine((p) => p.startsWith("/"), "path must be absolute"),
});
export type DatasetInput = z.input<typeof DatasetInput>;
/** `version` and `source` are set only by `orbit pull`; a manual registration has neither. */
export const Dataset = DatasetInput.extend({
  createdAt: z.string(),
  version: z.string().optional(),
  source: DatasetSource.optional(),
});
export type Dataset = z.infer<typeof Dataset>;
export const DatasetList = z.object({ datasets: z.array(Dataset) });

/** What placement needs to know about an auth profile on a node (never the secret). */
export const NodeProfile = z.object({
  name: z.string(),
  harness: Harness,
  /** The harness CLI is installed on that node. */
  cli: z.boolean(),
});
export type NodeProfile = z.infer<typeof NodeProfile>;

export const CLUSTER_PREFIX = "/cluster/v1";
/** Bumped when the node-to-node protocol changes incompatibly. */
export const CLUSTER_PROTOCOL = 3;

/** A worker's answer to the primary's heartbeat. */
export const NodeInfo = z.object({
  name: z.string(),
  version: z.string(),
  protocol: z.number().int(),
  resources: NodeResources,
  leases: z.array(Lease),
  queued: z.number().int(),
  datasets: z.array(z.string()),
  profiles: z.array(NodeProfile),
});
export type NodeInfo = z.infer<typeof NodeInfo>;

/** A worker node as the primary sees it. */
export const NodeStatus = z.object({
  name: z.string(),
  url: z.string(),
  /** Saved SSH preference. An execution host may temporarily report mode "observe". */
  observeOnly: z.boolean().optional(),
  mode: z.enum(["observe", "execute"]).optional(),
  online: z.boolean(),
  lastSeen: z.string().nullable(),
  error: z.string().nullable(),
  info: NodeInfo.nullable(),
});
export type NodeStatus = z.infer<typeof NodeStatus>;
export const NodeList = z.object({ nodes: z.array(NodeStatus) });

export const SshHost = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,252}$/, "expected an SSH host alias");
export const NodeAddInput = z.strictObject({ host: SshHost, observeOnly: z.boolean().optional() });
export type NodeAddInput = z.infer<typeof NodeAddInput>;

export const WorkerSession = z.object({
  port: z.int().min(1).max(65535),
  token: z.string().min(32),
});
export type WorkerSession = z.infer<typeof WorkerSession>;

/** Primary -> worker: run `spec` under the same id. Code arrives as content-addressed bundles. */
export const RemoteSubmit = z.object({
  id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/),
  origin: z.string(),
  spec: RunSpec,
  code: CodeSnapshot.nullable(),
  /** Bundle hash of the code snapshot (mounted at /workspace). */
  workspace: z.string().nullable(),
  /** Dockerfile inside a bundle; its directory is the build context. */
  dockerfile: z.object({ bundle: z.string(), path: z.string() }).nullable(),
  /** Bundle hash of the method bundle. */
  agentBundle: z.string().nullable(),
  /** Only for read-only, staged evaluation inputs. */
  inputBundle: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
});
export type RemoteSubmit = z.infer<typeof RemoteSubmit>;

export const Ledger = z.object({
  resources: NodeResources,
  leases: z.array(Lease),
  queued: z.array(z.object({ runId: z.string(), reason: z.string().nullable() })),
  /** Registered worker nodes with their resources and leases (empty on a single node). */
  nodes: z.array(NodeStatus).default([]),
});
export type Ledger = z.infer<typeof Ledger>;
