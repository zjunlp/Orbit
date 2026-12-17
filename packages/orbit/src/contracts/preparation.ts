import { z } from "zod";
import { BenchIdentity, BenchmarkInput } from "./benchmark.ts";
import { EnvName, ProfileName } from "./common.ts";
import { Run } from "./runs.ts";

const AbsolutePath = z
  .string()
  .min(1)
  .refine((p) => p.startsWith("/"), "use an absolute path on the daemon's machine");
export const PreparationResource = z.object({
  id: ProfileName,
  label: z.string(),
  kind: z.enum(["git", "file", "huggingface", "harbor", "manual"]),
  url: z.url(),
  revision: z.string().optional(),
  /** Git recipes can omit submodules unrelated to their evaluation. */
  submodules: z.boolean().optional(),
  sha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  filename: z.string().optional(),
  includes: z.array(z.string()).optional(),
  access: z.enum(["public", "authorization"]).default("public"),
  instructions: z.string(),
  authorizationUrl: z.url().optional(),
});
export type PreparationResource = z.infer<typeof PreparationResource>;
export const PreparationField = z.object({
  id: z.string(),
  label: z.string(),
  kind: z.enum(["path", "text", "image"]),
  help: z.string(),
  default: z.string().optional(),
  required: z.boolean().default(true),
});
export type PreparationField = z.infer<typeof PreparationField>;
export const PreparationRecipe = z.object({
  id: BenchIdentity.shape.id,
  name: z.string(),
  guide: z.url(),
  description: z.string(),
  resources: z.array(PreparationResource),
  fields: z.array(PreparationField),
  steps: z.array(z.string()),
  integrations: z
    .array(
      z.object({
        id: BenchIdentity.shape.id,
        name: z.string(),
        preparation: z.enum(["family", "import"]),
      }),
    )
    .optional(),
  registrationNames: z.array(z.string()).default([]),
});
export type PreparationRecipe = z.infer<typeof PreparationRecipe>;
export const PreparationCatalog = z.object({
  recipes: z.array(PreparationRecipe),
  directory: z.string(),
});
export type PreparationCatalog = z.infer<typeof PreparationCatalog>;
export const PreparationGuide = z.object({
  family: BenchIdentity.shape.id,
  name: z.string(),
  sourceUrl: z.url(),
  markdown: z
    .string()
    .min(1)
    .max(512 * 1024),
});
export type PreparationGuide = z.infer<typeof PreparationGuide>;
export const PreparationInput = z.strictObject({
  integration: BenchIdentity.shape.id.optional(),
  name: ProfileName.optional(),
  directory: AbsolutePath.optional(),
  reuse: z.record(z.string(), AbsolutePath).default({}),
  values: z.record(z.string(), z.string().max(4096)).default({}),
  authorized: z.array(z.string()).default([]),
  registrationFile: AbsolutePath.optional(),
  proxy: z
    .url()
    .refine((value) => {
      const url = new URL(value);
      return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password;
    }, "use an HTTP proxy without embedded credentials")
    .optional(),
  tokenEnv: EnvName.optional(),
});
export type PreparationInput = z.input<typeof PreparationInput>;
/** A static preview only. Verification and registration stay in the preparation Run. */
export const PreparationPreview = z.object({
  family: BenchIdentity.shape.id,
  integration: BenchIdentity.shape.id,
  directory: AbsolutePath,
  mode: z.enum(["recipe", "import"]),
  registrationNames: z.array(z.string()),
  fields: z.array(
    z.object({
      id: z.string(),
      source: z.enum(["explicit", "node", "recipe", "missing", "optional"]),
    }),
  ),
  resources: z.array(
    z.object({
      id: z.string(),
      action: z.enum(["reuse", "cached", "download", "manual", "authorize"]),
      path: AbsolutePath.optional(),
      version: z.string().optional(),
    }),
  ),
  imageMap: z
    .object({
      entries: z.number().int().nonnegative(),
      pinned: z.number().int().nonnegative(),
      minimumMissing: z.number().int().nonnegative().optional(),
    })
    .optional(),
  actions: z.array(z.string()),
  pending: z.array(z.string()),
  checks: z.array(z.string()),
});
export type PreparationPreview = z.infer<typeof PreparationPreview>;
const SourceRevisions = z.record(z.string(), z.string().regex(/^[a-f0-9]{40,64}$/)).optional();
export const PreparedResources = z.object({
  resources: z.record(z.string(), z.string()),
  sourceRevisions: SourceRevisions,
  definitions: z.array(BenchmarkInput),
  datasets: z.array(z.object({ name: ProfileName, path: AbsolutePath })),
  pending: z.array(z.string()),
});
export type PreparedResources = z.infer<typeof PreparedResources>;
export const PreparationStatus = z.object({
  run: Run,
  family: z.string(),
  input: PreparationInput.optional(),
  state: z.enum(["running", "needs_input", "registered", "failed", "cancelled"]),
  registrations: z.array(z.string()),
  pending: z.array(z.string()),
  resources: z.record(z.string(), z.string()),
  sourceRevisions: SourceRevisions,
});
export type PreparationStatus = z.infer<typeof PreparationStatus>;
