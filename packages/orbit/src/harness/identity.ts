// Exact identity of an evaluated configuration (contracts.MethodIdentity): what decides behaviour,
// by content. The same Harness gets the same identity from any entry (CLI, SDK) and on any path;
// a changed command template, CLI binary, bundle or mounted dependency gets a new one.
import type { AgentDefinition, Method, MethodIdentity } from "../contracts/index.ts";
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
}

/** A definition's behaviour, without display or local bookkeeping fields. */
export function definitionDigest(def: AgentDefinition): string {
  const { description: _d, verified: _v, origin: _o, ...behaviour } = def;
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
  if (i.definition) {
    parts.definition = definitionDigest(i.definition);
    const install = i.definition.install;
    if (install.kind === "host") {
      parts.cli = i.cli ? described(i.cli.source, inexact, "the host CLI") : null;
      if (i.cli?.node) parts.node = described(i.cli.node, inexact, "the Node runtime of the CLI");
      if (!i.cli) inexact.push("the host CLI was not found");
    } else
      inexact.push(
        install.kind === "install"
          ? "the Agent installs itself inside the run"
          : "the Agent comes with the task image",
      );
  }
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
