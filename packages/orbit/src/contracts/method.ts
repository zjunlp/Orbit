// What is evaluated (design §7.2): a method names an Agent (or a special kind) and its settings;
// its basis, revision, exact identity and lineage say whether two methods are the same configuration.
import { z } from "zod";
import { AgentVersion } from "./agent.ts";
import { Candidate } from "./candidate.ts";
import { EnvName, ProfileName } from "./common.ts";
import { ContentDigest, PolicyDefinition } from "./embodied.ts";

/**
 * Method kinds that are not Agent CLIs. They cannot be registered as Agent names (`policy` is
 * reserved for independently registered model services).
 */
export const RESERVED_METHOD_AGENTS = ["external", "oracle", "empty", "policy"] as const;

/**
 * A method's `agent`: a special kind, or the name of a registered Agent (checked against the
 * registry when a job is submitted, not here).
 */
export const MethodAgent = z
  .string()
  .regex(
    /^[a-z0-9][a-z0-9._-]{0,63}$/,
    "agent must be an Agent name or external/oracle/empty/policy",
  );

export type MethodAgent = z.infer<typeof MethodAgent>;

/**
 * What an adapter accepts. Concrete names keep their meaning (`codex` means only Codex); `cli`
 * explicitly admits every registered Agent CLI.
 */
export const CapabilityMethod = z.union([MethodAgent, z.literal("cli")]);

/** Whether a capability list admits a method's agent. */
export function capabilityAllows(methods: readonly string[], agent: string): boolean {
  return methods.includes(agent) || (methods.includes("cli") && isCliMethod({ agent }));
}

/**
 * An AgentProfile: harness (with the host CLI version recorded per run) + model + auth + method
 * bundle, or an adapter-owned external policy. `oracle` and `empty` calibrate an adapter.
 */
export const Method = z
  .object({
    name: ProfileName,
    agent: MethodAgent,
    candidate: Candidate.optional(),
    policyRef: ProfileName.optional(),
    /** Authoritative registry snapshot populated at submission. */
    policySnapshot: PolicyDefinition.optional(),
    auth: ProfileName.optional(),
    model: z.string().optional(),
    /** Reasoning effort, e.g. `high`. */
    effort: z
      .string()
      .regex(/^[A-Za-z0-9_-]+$/, "effort must be a plain word, e.g. high")
      .optional(),
    /** Agent CLI release to run (`orbit agent versions`); absent uses the node's default CLI. */
    agentVersion: AgentVersion.optional(),
    /** Method bundle directory (AGENTS.md / CLAUDE.md, skills) copied into the Agent home. */
    bundle: z.string().optional(),
    /** External policy entrypoint, interpreted by its benchmark adapter. */
    entrypoint: z.string().trim().min(1).optional(),
    /** Non-secret external policy settings; persisted with the method. */
    config: z.record(z.string(), z.string()).optional(),
    /** Variable names copied from the daemon environment into solve only. */
    passEnv: z.array(EnvName).optional(),
  })
  .refine(
    (m) =>
      m.agent === "policy"
        ? Boolean(m.policyRef) && !m.auth && !m.bundle && !m.model
        : !m.policyRef && !m.policySnapshot,
    {
      message: "policy methods need policyRef and take no CLI auth, model or bundle",
    },
  )
  .refine((m) => !isCliMethod(m) || Boolean(m.auth), {
    message: "CLI agent methods need an auth profile",
  })
  .refine((m) => !m.agentVersion || isCliMethod(m), {
    message: "agentVersion applies to CLI Agent methods only",
  })
  .refine(
    (m) =>
      m.agent !== "external" ||
      (Boolean(m.entrypoint) !== Boolean(m.candidate) && !m.auth && !m.bundle),
    {
      message:
        "external methods need exactly one of entrypoint or candidate and take no auth profile or CLI bundle",
    },
  )
  .refine((m) => !m.candidate || (m.agent === "external" && !m.config && !m.passEnv), {
    message: "candidate methods must be external and keep execution settings inside candidate",
  })
  .refine((m) => m.agent === "external" || (!m.entrypoint && !m.config && !m.passEnv), {
    message: "entrypoint, config and passEnv are only for external methods",
  });

export type Method = z.infer<typeof Method>;

/**
 * What a method is made of, hashed into its revision (design §7.2). Credentials never enter it;
 * the auth kind does, since login and API-key routes can reach different models.
 */
export const MethodBasis = z.object({
  agent: z.string(),
  model: z.string().nullable(),
  effort: z.string().nullable(),
  authKind: z.string().nullable(),
  /** The Agent CLI version on the submitting node (CLI methods). */
  cliVersion: z.string().nullable(),
  /** sha256 over the method bundle's files (paths and contents), or null without a bundle. */
  bundleDigest: z.string().nullable(),
  entrypoint: z.string().nullable(),
  config: z.record(z.string(), z.string()).nullable(),
  /** Content digest of the frozen policy snapshot (policy methods only; absent keeps old digests). */
  policyDigest: z.string().optional(),
  /** Candidate code and solve settings, independent of its temporary source directory. */
  candidateDigest: z.string().optional(),
});

export type MethodBasis = z.infer<typeof MethodBasis>;

/**
 * The exact content a configuration ran with: the Agent definition, the bytes of the host CLI, the
 * bundle, model settings, a candidate's source and the contents of its mounts. Host paths and
 * secrets never enter it. `revision` stays the history key; this proves sameness across entries.
 */
export const MethodIdentity = z.object({
  digest: ContentDigest,
  /** False when a part could only be described (an installer script, an oversized mount, an unreadable file). */
  exact: z.boolean(),
  /** Digest of each part, so two identities can be told apart part by part. */
  parts: z.record(z.string(), z.string().nullable()),
  /** Why the identity is not exact. */
  inexact: z.array(z.string()).default([]),
});

export type MethodIdentity = z.infer<typeof MethodIdentity>;

export const MethodRevision = z.object({
  /** First 12 hex digits of sha256 over the basis. */
  revision: z.string().regex(/^[0-9a-f]{12}$/),
  basis: MethodBasis,
  /** Some runtime inputs are unknown, or reconstructed from an older job without its bundle digest. */
  approximate: z.boolean().default(false),
  /** Exact content identity at submission; absent on jobs recorded before it existed. */
  identity: MethodIdentity.optional(),
});

export type MethodRevision = z.infer<typeof MethodRevision>;

/** How a method came about, stated by whoever submitted it; never inferred (design §7.2). */
export const MethodLineage = z.object({
  /** Unambiguous parent even if a different executable shares the legacy revision. */
  parentRef: z
    .strictObject({ job: z.string().min(1), method: ProfileName, identity: ContentDigest })
    .optional(),
  /** The revision this one was derived from. */
  parent: z
    .string()
    .regex(/^[0-9a-f]{12}$/)
    .optional(),
  note: z.string().max(4000).optional(),
  /** Trials (`<job>.<n>`) whose failures led to this method. */
  informedBy: z.array(z.string().max(80)).max(50).default([]),
});

export type MethodLineage = z.infer<typeof MethodLineage>;

export function isAgentMethod(m: { agent: string; policySnapshot?: { kind?: string } }): boolean {
  return (
    isCliMethod(m) ||
    m.agent === "external" ||
    (m.agent === "policy" && m.policySnapshot?.kind !== "calibration")
  );
}

/** Any method whose agent is not a reserved kind runs an Agent CLI from the registry. */
export function isCliMethod(m: { agent: string }): boolean {
  return !(RESERVED_METHOD_AGENTS as readonly string[]).includes(m.agent);
}
