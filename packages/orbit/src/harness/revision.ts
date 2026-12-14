// Method revisions (design §7.2): what a method is made of, hashed, so results of the same content
// line up across jobs and a changed bundle, model or CLI is a new revision even under the same name.
// The exact content identity of the same configuration is identity.ts.
import type { Method, MethodBasis, MethodRevision } from "../contracts/index.ts";
import { inspectBundle } from "../lib/bundle.ts";
import { contentDigest, stableDigest } from "../lib/content-digest.ts";

/** Digest the files installed into the Agent home, following bundle links like the installer. */
export function bundleDigest(dir: string): string {
  return inspectBundle(dir).digest;
}

export function revisionOf(basis: MethodBasis, approximate = false): MethodRevision {
  const revision = stableDigest(basis);
  return { revision, basis, approximate };
}

/**
 * The basis of a method. `cliVersion` and `bundleDigest` are what the submitting node sees; for an
 * older job without them pass null (the revision is then marked approximate).
 */
export function methodBasis(
  m: Method,
  extra: { authKind: string | null; cliVersion: string | null; bundleDigest: string | null },
): MethodBasis {
  return {
    agent: m.agent,
    model: m.model ?? null,
    effort: m.effort ?? null,
    authKind: extra.authKind,
    cliVersion: extra.cliVersion,
    bundleDigest: extra.bundleDigest,
    entrypoint: m.entrypoint ?? null,
    config: m.config && Object.keys(m.config).length ? m.config : null,
    ...(m.candidate
      ? {
          candidateDigest: contentDigest({
            digest: m.candidate.digest,
            command: m.candidate.command,
            env: m.candidate.env ?? {},
            passEnv: m.candidate.passEnv ?? [],
            mounts: m.candidate.mounts ?? [],
          }),
        }
      : {}),
    ...(m.agent === "policy" && m.policySnapshot
      ? { policyDigest: contentDigest(m.policySnapshot) }
      : {}),
  };
}
