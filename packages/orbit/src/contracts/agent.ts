import { z } from "zod";
import { AuthKind, EnvName } from "./common.ts";

const TranscriptFormat = z
  .object({
    glob: z
      .string()
      .min(1)
      .refine(
        (g) => !g.startsWith("/") && !g.split("/").includes(".."),
        "use a glob below the Agent home",
      ),
    format: z.enum(["codex", "claude-code", "jsonl", "atif", "none"]).default("none"),
  })
  .refine(
    (t) =>
      t.format !== "atif" ||
      (t.glob.length <= 4096 &&
        t.glob.split("/").every((p) => /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(p))),
    "ATIF requires a single literal relative path below the Agent home",
  );

/**
 * An Agent an experiment can drive. Built-ins (codex, claude-code) have code behind them; other
 * definitions are data, stored per node, and need no rebuild to add or change.
 *
 * Names are also auth profile harnesses, bench method agents and session harnesses, so they must be
 * stable identifiers rather than display labels.
 */
export const AgentName = z
  .string()
  .regex(/^[a-z0-9][a-z0-9._-]{0,63}$/, "use lowercase letters, digits, '.', '_' or '-'");

/** A released CLI version, e.g. `0.178.0` or `2.1.351`. */
export const AgentVersion = z
  .string()
  .regex(/^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$/, "use a release version such as 1.2.3");

/** Names that always exist; user definitions cannot replace them. */
export const BUILTIN_AGENTS = ["codex", "claude-code"] as const;
export type BuiltinAgent = (typeof BUILTIN_AGENTS)[number];

/**
 * How the CLI gets into a run's container.
 *
 * `host` mounts what the daemon's machine already has (a static binary, or a global install with
 * `withNode` for CLIs that are Node scripts); `install` runs a script inside the container, which
 * needs network and the toolchain in the image; `image` expects the task image to provide it.
 */
export const AgentInstall = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("host"),
    /** Binary name on the daemon's PATH, or an absolute path. */
    binary: z.string().min(1),
    /** Container directory the host install is mounted at, read-only. */
    mount: z
      .string()
      .startsWith("/", "mount must be an absolute container path")
      .refine((p) => !p.split("/").includes(".."), "mount must not contain `..`"),
    /** Container directories added to PATH (default: the mount itself). */
    pathDirs: z.array(z.string().startsWith("/")).optional(),
    /** Daemon variable overriding the binary path. */
    pathEnv: EnvName.optional(),
    /**
     * Also mount the daemon's Node runtime: a CLI that is a `#!/usr/bin/env node` script cannot run
     * from the image alone when the image ships no Node.
     */
    withNode: z.boolean().default(false),
  }),
  z.object({
    kind: z.literal("install"),
    /** Shell command run in the container before the Agent; it must leave `binary` on PATH. */
    script: z.string().min(1),
    binary: z.string().min(1),
  }),
  z.object({
    kind: z.literal("image"),
    binary: z.string().min(1),
    /** Directories to put on PATH when the image keeps the CLI outside it. */
    pathDirs: z.array(z.string().startsWith("/")).default([]),
  }),
]);
export type AgentInstall = z.infer<typeof AgentInstall>;

/**
 * Credentials for one Agent. Orbit never stores the secret here: an auth profile holds it and this
 * says where the CLI expects it. `env` values may use `{model}` and `{baseUrl}`.
 */
export const AgentAuth = z.object({
  kinds: z.array(AuthKind).default(["api-key"]),
  /** Secret variable per kind (never logged). */
  secretEnv: z.partialRecord(AuthKind, EnvName).default({}),
  /** Non-secret variables set for every kind; `{model}`, `{baseUrl}` and `{home}` are filled in. */
  env: z.record(EnvName, z.string()).default({}),
  /** Variable that points the CLI at a custom endpoint (relay profiles). */
  baseUrlEnv: EnvName.optional(),
  /** Variable that selects the model when the CLI reads it from the environment. */
  modelEnv: EnvName.optional(),
  /** Container directory for the CLI's own state, below /orbit/agent. */
  home: z.string().startsWith("/").optional(),
  /** Variable that points the CLI at `home`. */
  homeEnv: EnvName.optional(),
});
export type AgentAuth = z.infer<typeof AgentAuth>;

/**
 * argv for one instruction, and its continuation. Orbit starts the CLI directly (no shell), so the
 * template is a list, not a string.
 */
export const AgentCommand = z.object({
  run: z.array(z.string()).min(1),
  /** How Orbit connects declared stdio tools to this CLI. */
  mcp: z
    .discriminatedUnion("kind", [
      z.object({ kind: z.literal("claude-json"), flag: z.string().min(1) }),
      z.object({ kind: z.literal("codex-toml") }),
      z.object({ kind: z.literal("none") }),
    ])
    .default({ kind: "none" }),
  /** Continuation of a session; `{session}` is the id the CLI reported. */
  resume: z.array(z.string()).optional(),
  /**
   * The CLI's transcript inside the container: a glob below `{home}`, and the parser Orbit uses to
   * show steps and to detect a failed model call. `none` keeps logs only.
   */
  transcript: TranscriptFormat.optional(),
});
export type AgentCommand = z.infer<typeof AgentCommand>;

/** The launch-time reader, relative to this Run's Agent directory. */
export const RunTranscript = z.object({
  agent: AgentName,
  home: z
    .string()
    .min(1)
    .refine((p) => !p.startsWith("/") && !p.split("/").includes("..")),
  source: TranscriptFormat.optional(),
});
export type RunTranscript = z.infer<typeof RunTranscript>;

/** What an Agent can do, checked against a benchmark's requirements before a trial is submitted. */
export const AgentCapabilities = z.object({
  /** One instruction, run to completion. */
  oneShot: z.boolean().default(true),
  /** Can continue the same conversation across turns. */
  multiTurn: z.boolean().default(false),
  /** Can be given MCP servers or extra tools. */
  mcp: z.boolean().default(false),
  /** Can drive a GUI environment through the Orbit tool bridge. */
  gui: z.boolean().default(false),
});
export type AgentCapabilities = z.infer<typeof AgentCapabilities>;

/** A registered Agent. `builtin` definitions come with Orbit and cannot be changed. */
export const AgentDefinition = z.object({
  name: AgentName,
  description: z.string().max(200).optional(),
  install: AgentInstall,
  auth: AgentAuth.optional().transform((a) => a ?? AgentAuth.parse({})),
  command: AgentCommand,
  /** Extra container environment (telemetry off, non-interactive mode). */
  env: z.record(EnvName, z.string()).default({}),
  capabilities: AgentCapabilities.prefault({}),
  /** `verified` means a real run on this machine produced the expected answer. */
  verified: z.boolean().default(false),
  origin: z.enum(["builtin", "user"]).default("user"),
  /**
   * The CLI release this use of the Agent is pinned to (a method's `agentVersion`). Set by the
   * registry when it resolves a pinned method, never stored; absent means the node's default CLI.
   */
  version: AgentVersion.optional(),
});
export type AgentDefinition = z.infer<typeof AgentDefinition>;

/** Input for `orbit agent add`: the definition without Orbit's own fields. */
export const AgentDefinitionInput = AgentDefinition.omit({
  origin: true,
  verified: true,
  version: true,
});
export type AgentDefinitionInput = z.input<typeof AgentDefinitionInput>;

/** A registered Agent as the API shows it: the definition plus what this node can actually run. */
export const AgentInfo = z.object({
  definition: AgentDefinition,
  /** The CLI was found (or needs no lookup). */
  available: z.boolean(),
  /** Where it was found, or why it is missing. */
  detail: z.string(),
  version: z.string().nullable(),
});
export type AgentInfo = z.infer<typeof AgentInfo>;
export const AgentList = z.object({ agents: z.array(AgentInfo) });
export type AgentList = z.infer<typeof AgentList>;

/** One CLI release installed by `orbit agent install`, below `<data>/agent-versions`. */
export const InstalledAgentVersion = z.object({
  version: AgentVersion,
  path: z.string(),
  package: z.string(),
  /** First line of the installed CLI's `--version`. */
  cliVersion: z.string(),
  installedAt: z.string(),
});
export type InstalledAgentVersion = z.infer<typeof InstalledAgentVersion>;

/**
 * Versions of one Agent on this node. `pinning` says how a method's `agentVersion` is honoured:
 * `host` CLIs need an installed release (or a matching default CLI), `install` Agents install the
 * pinned release inside the run, and `none` cannot be pinned.
 */
export const AgentVersions = z.object({
  agent: z.string(),
  pinning: z.enum(["host", "install", "none"]),
  package: z.string().optional(),
  /** Version of the CLI used when a method does not pin one (host Agents only). */
  current: z.string().nullable(),
  installed: z.array(InstalledAgentVersion),
  /** Recent releases from the package registry, when requested and reachable. */
  upstream: z.array(z.string()).optional(),
  upstreamError: z.string().optional(),
  hint: z.string(),
});
export type AgentVersions = z.infer<typeof AgentVersions>;

export const AgentVersionInstall = z.strictObject({
  version: AgentVersion,
  proxy: z
    .url()
    .refine((value) => {
      const url = new URL(value);
      return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password;
    }, "use an HTTP proxy without embedded credentials")
    .optional(),
  /** npm registry or mirror, e.g. https://registry.npmmirror.com */
  registry: z
    .url()
    .refine((value) => {
      const url = new URL(value);
      return url.protocol === "https:" && !url.username && !url.password;
    }, "use an https registry without credentials")
    .optional(),
});
export type AgentVersionInstall = z.input<typeof AgentVersionInstall>;
