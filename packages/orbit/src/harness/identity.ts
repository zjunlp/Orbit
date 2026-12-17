// Exact identity of an evaluated configuration (contracts.MethodIdentity): what decides behaviour,
// by content. The same Harness gets the same identity from any entry (CLI, SDK) and on any path;
// a changed command template, CLI binary, bundle or mounted dependency gets a new one.
import type { AgentDefinition, AuthProfile, Method, MethodIdentity } from "../contracts/index.ts";
import { contentDigest } from "../lib/content-digest.ts";
import { pathDigest } from "../lib/path-digest.ts";
import type { HostCli } from "./registry.ts";

export interface IdentityInputs {
  method: Method;
  /** The Agent definition a CLI method names. */
  definition?: AgentDefinition | null;
  /** The host CLI the definition mounts (null for installer or image Agents). */
  cli?: HostCli | null;
  authKind: string | null;
  bundleDigest: string | null;
  /** The model in effect (the method's, else its auth profile's). */
  model: string | null;
  /** The auth profile's non-secret settings: where the Agent's model calls go, and with what. */
  profile?: Pick<AuthProfile, "kind" | "baseUrl" | "model" | "env" | "hostNetwork"> | null;
}

/** Identity parts that a Run's start must reproduce (`RunSpec.agentPin`). */
export const LAUNCH_PARTS = ["definition", "cli", "node", "endpoint"] as const;

/** A definition's behaviour, without display or local bookkeeping fields. */
export function definitionDigest(def: AgentDefinition): string {
  // A release selector resolves to actual CLI bytes or a versioned install script.
  const { description: _d, verified: _v, origin: _o, version: _version, ...behaviour } = def;
  return contentDigest(behaviour);
}

function described(path: string, inexact: string[], what: string): string | null {
  try {
    const d = pathDigest(path);
    if (!d.exact) inexact.push(`${what} exceeds the content digest limits`);
    return d.digest;
  } catch (e) {
    inexact.push(`${what} could not be read: ${(e as Error).message}`);
    return null;
  }
}

/**
 * The Agent's definition, host CLI (and its Node runtime) and profile endpoint, as identity parts.
 * Submission and the Run's start compute them the same way.
 */
export function agentParts(
  definition: AgentDefinition,
  cli: HostCli | null,
  profile: IdentityInputs["profile"],
  inexact: string[] = [],
): Record<string, string | null> {
  const parts: Record<string, string | null> = { definition: definitionDigest(definition) };
  const install = definition.install;
  if (install.kind === "host") {
    parts.cli = cli ? described(cli.source, inexact, "the host CLI") : null;
    if (cli?.node) parts.node = described(cli.node, inexact, "the Node runtime of the CLI");
    if (!cli) inexact.push("the host CLI was not found");
  } else
    inexact.push(
      install.kind === "install"
        ? "the Agent installs itself inside the run"
        : "the Agent comes with the task image",
    );
  // The profile's default model and credential kind are written into the Agent's configuration at
  // start, so a profile changed after submission must not start under the submitted identity.
  if (profile)
    parts.endpoint = contentDigest({
      kind: profile.kind,
      baseUrl: profile.baseUrl ?? null,
      model: profile.model ?? null,
      env: profile.env,
      hostNetwork: profile.hostNetwork,
    });
  return parts;
}

export function methodIdentity(i: IdentityInputs): MethodIdentity {
  const m = i.method;
  const inexact: string[] = [];
  const parts: Record<string, string | null> = {
    agent: m.agent,
    model: i.model,
    effort: m.effort ?? null,
    authKind: i.authKind,
    bundle: i.bundleDigest,
  };
  if (i.definition)
    Object.assign(parts, agentParts(i.definition, i.cli ?? null, i.profile ?? null, inexact));
  if (m.candidate) {
    const c = m.candidate;
    parts.candidate = contentDigest({
      source: c.digest,
      command: c.command,
      env: c.env ?? {},
      passEnv: c.passEnv ?? [],
    });
    for (const mount of c.mounts ?? [])
      parts[`mount:${mount.target}`] = described(mount.source, inexact, `mount ${mount.target}`);
  }
  if (m.agent === "external" && !m.candidate) {
    parts.entrypoint = m.entrypoint ?? null;
    parts.config = m.config ? contentDigest(m.config) : null;
    inexact.push("an external entrypoint is interpreted by its benchmark adapter");
  }
  if (m.agent === "policy")
    parts.policy = m.policySnapshot ? contentDigest(m.policySnapshot) : null;
  return { digest: contentDigest(parts), exact: inexact.length === 0, parts, inexact };
}
