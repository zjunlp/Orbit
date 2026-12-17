import { z } from "zod";
import { BenchIdentity } from "./benchmark.ts";
import { EnvName, ProfileName } from "./common.ts";
import { PreparationResource } from "./preparation.ts";
import { Run } from "./runs.ts";

const AbsolutePath = z
  .string()
  .min(1)
  .refine((p) => p.startsWith("/"), "use an absolute path on the daemon's machine");

/** A dataset ID in the shipped catalog, also the default local dataset name. */
export const DatasetId = z
  .string()
  .regex(/^[a-z0-9][a-z0-9._-]{0,47}$/, "use lowercase letters, digits, '.', '_' or '-'");
export const DatasetVersionName = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._+-]{0,39}$/, "use letters, digits, '.', '_', '+' or '-'");

/** One immutable release of a catalog dataset: every resource is pinned by revision or SHA-256. */
export const DatasetVersion = z.object({
  version: DatasetVersionName,
  default: z.boolean().default(false),
  description: z.string(),
  resources: z.array(PreparationResource).min(1),
  /** Approximate download size, for display only. */
  size: z.string().optional(),
  /** Follow-up commands; `{path}` is the pulled directory, `{path:<resource>}` one resource. */
  usage: z.array(z.string()).default([]),
  notes: z.string().optional(),
});
export type DatasetVersion = z.infer<typeof DatasetVersion>;

export const DatasetEntry = z.object({
  id: DatasetId,
  name: z.string(),
  description: z.string(),
  homepage: z.url(),
  license: z.string().optional(),
  /** Supported benchmark family whose preparation can reuse this download. */
  family: BenchIdentity.shape.id.optional(),
  /** `curated` entries are maintained here; `recipe` entries mirror a family's preparation sources. */
  origin: z.enum(["curated", "recipe"]),
  versions: z.array(DatasetVersion).min(1),
});
export type DatasetEntry = z.infer<typeof DatasetEntry>;

export const DatasetCatalog = z.object({
  /** Default parent of pulled datasets on the daemon's machine. */
  directory: AbsolutePath,
  entries: z.array(DatasetEntry),
});
export type DatasetCatalog = z.infer<typeof DatasetCatalog>;

/** What was fetched for one resource; `resolved` is the commit a moving revision pointed to. */
export const PulledResource = z.object({
  kind: PreparationResource.shape.kind,
  url: z.string(),
  revision: z.string().optional(),
  resolved: z.string().optional(),
  sha256: z.string().optional(),
  includes: z.array(z.string()).optional(),
  path: AbsolutePath,
});
export type PulledResource = z.infer<typeof PulledResource>;

/** Provenance of a dataset that `orbit pull` registered. */
export const DatasetSource = z.object({
  /** Catalog ID, or the ad-hoc reference that was pulled. */
  ref: z.string(),
  catalog: z.boolean(),
  version: z.string(),
  resources: z.record(z.string(), PulledResource),
  pulledAt: z.string(),
  run: z.string().optional(),
  files: z.number().int().nonnegative().optional(),
  bytes: z.number().int().nonnegative().optional(),
});
export type DatasetSource = z.infer<typeof DatasetSource>;

/** A dataset an evaluation read: matched by path against this node's named datasets. */
export const ExperimentDataset = z.object({
  name: ProfileName.optional(),
  path: z.string(),
  version: z.string().optional(),
  source: DatasetSource.omit({ run: true }).optional(),
  /** Registration fields that point into it: `path`, `config.<key>`, `resources`. */
  usedBy: z.array(z.string()),
});
export type ExperimentDataset = z.infer<typeof ExperimentDataset>;

export const DatasetPullInput = z.strictObject({
  harborPython: AbsolutePath.optional(),
  /** Catalog version (default: the entry's default) or an ad-hoc revision. */
  version: DatasetVersionName.optional(),
  directory: AbsolutePath.optional(),
  /** Local dataset name to register (default: the catalog ID). */
  name: ProfileName.optional(),
  proxy: z
    .url()
    .refine((value) => {
      const url = new URL(value);
      return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password;
    }, "use an HTTP proxy without embedded credentials")
    .optional(),
  /** Hugging Face endpoint or mirror (default: the daemon's HF_ENDPOINT, else huggingface.co). */
  hfEndpoint: z
    .url()
    .refine((value) => {
      const url = new URL(value);
      const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
      return (
        (url.protocol === "https:" || (url.protocol === "http:" && loopback)) &&
        !url.username &&
        !url.password &&
        url.pathname === "/"
      );
    }, "use an https origin (or a loopback http mirror) without credentials or path")
    .optional(),
  /** Daemon environment variable holding the download token; never the token itself. */
  tokenEnv: EnvName.optional(),
  /** The user completed the official access requirements of gated resources. */
  acceptTerms: z.boolean().default(false),
  /** Ad-hoc file downloads: expected SHA-256. */
  sha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  /** Ad-hoc Hugging Face downloads: glob patterns to keep. */
  includes: z.array(z.string().min(1).max(200)).max(50).optional(),
});
export type DatasetPullInput = z.input<typeof DatasetPullInput>;

export const DatasetPullPreview = z.object({
  ref: z.string(),
  id: DatasetId,
  version: z.string(),
  catalog: z.boolean(),
  name: ProfileName,
  directory: AbsolutePath,
  resources: z.array(
    z.object({
      id: z.string(),
      kind: PreparationResource.shape.kind,
      url: z.string(),
      revision: z.string().optional(),
      path: AbsolutePath,
      access: PreparationResource.shape.access,
    }),
  ),
  /** Dataset already registered with the same sources and directory. */
  registered: z.boolean(),
  pending: z.array(z.string()),
  notes: z.array(z.string()),
  usage: z.array(z.string()),
});
export type DatasetPullPreview = z.infer<typeof DatasetPullPreview>;

export const DatasetPullStatus = z.object({
  run: Run,
  ref: z.string(),
  state: z.enum(["running", "pulled", "failed", "cancelled"]),
  dataset: z
    .object({
      name: ProfileName,
      path: AbsolutePath,
      version: z.string().optional(),
      source: DatasetSource.optional(),
    })
    .optional(),
  pending: z.array(z.string()),
  usage: z.array(z.string()),
});
export type DatasetPullStatus = z.infer<typeof DatasetPullStatus>;
