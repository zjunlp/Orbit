// The Agent of a run with `spec.auth` (L3 side): resolve its auth profile and definition, let the
// harness prepare its home, CLI, credentials and bundle, and record what was used. An Agent whose
// pinned identity parts (RunSpec.agentPin) changed since submission does not start. Execution
// backends receive the result through ExecutionHost.prepareAgent.
import type { AuthStore } from "../auth/index.ts";
import type { RunDirs } from "../config/paths.ts";
import type { Run, RunTranscript } from "../contracts/index.ts";
import { agentParts } from "../harness/identity.ts";
import {
  agentHomeDir,
  effectiveModel,
  installBundle,
  type Prepared,
  prepareAgent,
} from "../harness/index.ts";
import type { AgentRegistry } from "../harness/registry.ts";
import type { Store } from "../store/index.ts";

export async function prepareRunAgent(
  deps: { auth?: AuthStore; agents: AgentRegistry; store: Store },
  run: Run,
  dirs: RunDirs,
): Promise<Prepared & { transcript: RunTranscript }> {
  const name = run.spec.auth as string;
  const entry = deps.auth?.get(name);
  if (!entry) throw new Error(`auth profile not found: ${name}`);
  const def = deps.agents.get(entry.profile.harness, run.spec.agentOptions?.version);
  if (!def) throw new Error(`unknown Agent: ${entry.profile.harness}`);
  const pin = run.spec.agentPin;
  if (pin) {
    const now = agentParts(def, await deps.agents.host(def), entry.profile);
    const changed = Object.entries(pin)
      .filter(([part, digest]) => now[part] !== digest)
      .map(([part]) => part);
    if (changed.length)
      throw new Error(`the Agent changed since submission: ${changed.join(", ")}`);
  }
  const model = effectiveModel(run.spec.agentOptions ?? {}, entry.profile);
  const h = await prepareAgent(
    def,
    { ...entry, profile: { ...entry.profile, model } },
    dirs.agent,
    {
      hostCli: (d) => deps.agents.host(d),
    },
  );
  if (run.spec.agentBundle) {
    installBundle(run.spec.agentBundle, dirs.agent, def, run.spec.agentBundleDigest);
    deps.store.addEvent(run.id, "bundle", `method bundle ${run.spec.agentBundle}`);
  }
  deps.store.addEvent(
    run.id,
    "harness",
    `${h.cli?.version ?? def.name} · auth ${name} (${entry.profile.kind})${run.spec.hostNetwork ? " · host network" : ""}`,
  );
  return {
    ...h,
    transcript: { agent: def.name, home: agentHomeDir(def, "."), source: def.command.transcript },
  };
}
