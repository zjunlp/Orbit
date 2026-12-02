import { z } from "zod";

export const RunEvent = z.object({
  seq: z.number().int(),
  runId: z.string(),
  at: z.string(),
  kind: z.string(),
  message: z.string(),
});
export type RunEvent = z.infer<typeof RunEvent>;

export const RunEvents = z.object({ events: z.array(RunEvent) });

export const LogRevision = z.string().regex(/^[a-f0-9]{64}$/);

/** A chunk of the combined stdout/stderr log. Offsets are byte offsets in the log file. */
export const LogChunk = z.object({
  offset: z.number().int(),
  /** May equal offset below size while a running log's trailing secret bytes are withheld. */
  next: z.number().int(),
  size: z.number().int(),
  text: z.string(),
  /** True when the log source is terminal and `next` reached the end of the log. */
  eof: z.boolean(),
  /** Opaque source identity plus recovery generation; stable across append-only reads. */
  revision: LogRevision.optional(),
  /** The requested source/offset was replaced or shortened; this chunk starts a new read. */
  reset: z.boolean().optional(),
});
export type LogChunk = z.infer<typeof LogChunk>;

export const MetricSeries = z.object({
  key: z.string(),
  /** [step, value] pairs; absent/non-numeric step falls back to the physical line number. */
  points: z.array(z.tuple([z.number(), z.number()])),
  /** Present for sampled curves; statistics cover all accepted points. */
  totalPoints: z.number().int().nonnegative().optional(),
  min: z.number().optional(),
  max: z.number().optional(),
});
export const Metrics = z.object({
  series: z.array(MetricSeries),
  /** Last accepted finite value of each retained key, for tables. */
  summary: z.record(z.string(), z.number()),
  invalidLines: z.number().int().nonnegative(),
  invalidSamples: z
    .array(
      z.object({
        line: z.number().int().positive(),
        reason: z.enum(["json", "object", "step", "size"]),
      }),
    )
    .max(5)
    .optional(),
  /** A collecting source's last line has no terminating newline yet. */
  pendingLine: z.boolean().optional(),
  oversizedLines: z.number().int().nonnegative().optional(),
  omittedValues: z.number().int().nonnegative().optional(),
});
export type Metrics = z.infer<typeof Metrics>;

/** `path` is relative to the output root and always uses `/`, whatever host listed it. */
export const Artifact = z.object({ path: z.string(), bytes: z.number().int(), mtime: z.string() });
export const ArtifactQuery = z.object({
  path: z
    .string()
    .max(4096)
    .refine(
      (path) =>
        path === "" ||
        (!path.startsWith("/") &&
          !/^[a-z]:/i.test(path) &&
          !path.includes("\\") &&
          !path.includes("\0") &&
          path.split("/").every((part) => part !== "" && part !== "." && part !== "..")),
      "Artifact path must be a relative directory using '/' without empty, '.' or '..' segments.",
    )
    .optional(),
});
export type ArtifactQuery = z.infer<typeof ArtifactQuery>;
export const Artifacts = z.object({ files: z.array(Artifact), truncated: z.boolean() });
export type Artifacts = z.infer<typeof Artifacts>;

export const CodeDiff = z.object({ patch: z.string(), truncated: z.boolean() });

export const SessionMessage = z.object({
  /** Stable ATIF identity; legacy transcripts can omit it. */
  stepId: z.number().int().positive().optional(),
  at: z.string().nullable(),
  role: z.enum(["user", "assistant", "tool", "system"]),
  kind: z.enum(["text", "thinking", "tool_call", "tool_result"]),
  /** Tool name for tool_call/tool_result. */
  name: z.string().optional(),
  text: z.string(),
  truncated: z.boolean().optional(),
});
export type SessionMessage = z.infer<typeof SessionMessage>;
export const SessionTranscript = z.object({
  harness: z.string(),
  sessionId: z.string(),
  file: z.string().nullable(),
  messages: z.array(SessionMessage),
  completeness: z.enum(["complete", "truncated", "agent-only", "environment-only"]).optional(),
});
export type SessionTranscript = z.infer<typeof SessionTranscript>;
/**
 * The sessions of a run: `submitter` is the host Agent session that submitted it (`spec.agent`),
 * `agent` the session of an Agent that ran inside it (kept in the run directory).
 */
export const RunSessions = z.object({
  submitter: SessionTranscript.nullable(),
  /** Why the submitter's transcript is missing although the run is linked to one. */
  submitterError: z.string().nullable(),
  agent: SessionTranscript.nullable(),
  agentError: z.string().nullable().optional(),
});
export type RunSessions = z.infer<typeof RunSessions>;
