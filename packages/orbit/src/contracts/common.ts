import { z } from "zod";

export const API_PREFIX = "/api/v1";

export const Health = z.object({
  ok: z.literal(true),
  version: z.string(),
  pid: z.number().int(),
  startedAt: z.string(),
  /**
   * Request checks this daemon applies, so a client can refuse to send a strict request to a daemon
   * that would ignore it. Absent in older daemons.
   */
  checks: z.array(z.string()).optional(),
});
/** `BenchJobSubmission.expectedIdentities` is checked (with Agent pins at Run start). */
export const CHECK_EXPECTED_IDENTITIES = "bench.expectedIdentities";
export const CHECK_SCHEDULING_STRUCTURE = "bench.schedulingStructure";
export const CHECK_BENCHMARK_CONTENT = "bench.expectedBenchmarkContentDigest";
/** `Method.agentVersion` is honoured; older daemons would silently run their default CLI. */
export const CHECK_AGENT_VERSION = "bench.agentVersion";
export type Health = z.infer<typeof Health>;

export const LoginCode = z.object({
  code: z.string().regex(/^[0-9a-f]{48}$/),
  expiresAt: z.iso.datetime(),
});
export type LoginCode = z.infer<typeof LoginCode>;

export const ApiError = z.object({ error: z.string() });
export type ApiError = z.infer<typeof ApiError>;

export const ProfileName = z
  .string()
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/,
    "start with a letter or digit and use up to 64 ASCII letters, digits, '.', '_' or '-'",
  );

/** How an Agent authenticates: an interactive login, an API key, or a relay endpoint with a key. */
export const AuthKind = z.enum(["login", "api-key", "relay"]);
export type AuthKind = z.infer<typeof AuthKind>;

export const EnvName = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "invalid environment variable name");

export const DownloadProxy = z.url({ abort: true }).refine((value) => {
  const url = new URL(value);
  return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password;
}, "use an HTTP proxy without embedded credentials");
