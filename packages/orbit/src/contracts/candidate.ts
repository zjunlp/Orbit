import { z } from "zod";
import { EnvName } from "./common.ts";

const AbsolutePath = z
  .string()
  .min(1)
  .refine(
    (path) => path.startsWith("/") && !path.includes("\0") && !path.split("/").includes(".."),
    "path must be absolute without .. or NUL",
  );
const CandidateEnvName = EnvName.refine(
  (name) => !name.startsWith("ORBIT_"),
  "ORBIT_ variables are reserved",
);
export const CandidateRuntimeMount = z.strictObject({
  source: AbsolutePath,
  target: AbsolutePath.refine(
    (path) =>
      /^\/orbit-candidate-runtime\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/.test(path) &&
      !path.split("/").includes("."),
    "runtime mounts must stay below /orbit-candidate-runtime",
  ),
  mode: z.literal("ro").default("ro"),
});
const RuntimeMounts = z
  .array(CandidateRuntimeMount)
  .max(32)
  .refine(
    (mounts) =>
      mounts.every((mount, index) =>
        mounts.every(
          (other, otherIndex) =>
            index === otherIndex ||
            (mount.target !== other.target && !mount.target.startsWith(`${other.target}/`)),
        ),
      ),
    "candidate runtime mounts must not overlap",
  );
const CandidateSource = {
  source: AbsolutePath,
  digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
};
/** One explicitly declared JSON or JSONL feedback document in the solve output. */
export const FeedbackPath = z
  .string()
  .max(200)
  .regex(/^[A-Za-z0-9_-][A-Za-z0-9_.,-]*\.jsonl?$/);
export const FeedbackRef = z.strictObject({
  path: FeedbackPath,
  digest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  bytes: z.number().int().nonnegative(),
});
export type FeedbackRef = z.infer<typeof FeedbackRef>;

/** RSI-owned executable code; only solve receives these settings and credential references. */
export const Candidate = z.strictObject({
  ...CandidateSource,
  feedback: FeedbackPath.optional(),
  /** Narrow the task protocol when the implementation only supports one input kind. */
  inputKind: z.enum(["text", "workspace"]).optional(),
  command: z
    .array(z.string().refine((arg) => !arg.includes("\0")))
    .min(1)
    .max(256)
    .refine((args) => Boolean(args[0]), "command must name a program"),
  env: z
    .record(
      CandidateEnvName.refine(
        (name) => !/(?:^|_)(?:API_KEY|ACCESS_KEY(?:_ID)?|KEY|TOKEN|SECRET|PASSWORD)$/i.test(name),
        "credential values must use passEnv references",
      ),
      z.string(),
    )
    .optional(),
  passEnv: z.array(CandidateEnvName).optional(),
  mounts: RuntimeMounts.optional(),
});
export type Candidate = z.infer<typeof Candidate>;

export const CandidateInput = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("text"),
    questions: z.array(z.strictObject({ id: z.string(), prompt: z.string() })).min(1),
  }),
  z.strictObject({ kind: z.literal("workspace") }),
]);
export type CandidateInput = z.infer<typeof CandidateInput>;
export const CandidateRequest = z.strictObject({
  schema: z.literal("orbit.candidate/1"),
  task_id: z.string(),
  seed: z.number().int().nullable(),
  sample_ref: z.string().optional(),
  instruction: z.string().min(1),
  input: CandidateInput,
  workdir: z.string().min(1),
});
export type CandidateRequest = z.infer<typeof CandidateRequest>;
