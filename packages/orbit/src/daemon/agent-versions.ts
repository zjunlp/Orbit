// `orbit agent versions|install|uninstall`: list and manage Agent CLI releases. Installs are ordinary
// process Runs (logs, cancellation, recovery); the installed directory is the record.
import { rmSync } from "node:fs";
import { join } from "node:path";
import type { OrbitPaths } from "../config/paths.ts";
import {
  AgentVersionInstall,
  type AgentVersions,
  fitRunName,
  type Run,
  TERMINAL_STATES,
} from "../contracts/index.ts";
import type { AgentInstallPlan } from "../harness/agent-install.ts";
import type { AgentRegistry } from "../harness/registry.ts";
import {
  HOST_PACKAGES,
  installedVersions,
  installPackage,
  versionDir,
} from "../harness/versions.ts";
import { NotFoundError, UserError } from "../lib/errors.ts";
import { exec } from "../lib/exec.ts";
import { newId } from "../lib/ids.ts";
import { writePrivateJson } from "../lib/private-json.ts";
import { ensurePrivateDir } from "../lib/safe-fs.ts";
import type { RunService } from "../runs/service.ts";

const GROUP = "agent-install";

interface Deps {
  agents: AgentRegistry;
  runs: RunService;
  paths: OrbitPaths;
  self: string[];
}

export class AgentVersionService {
  private readonly deps: Deps;

  constructor(deps: Deps) {
    this.deps = deps;
    deps.runs.on("change", ({ run }) => {
      if (run.spec.group === GROUP && TERMINAL_STATES.includes(run.state))
        deps.agents.forget(run.spec.tags.agent ?? "");
    });
  }

  private def(name: string) {
    const def = this.deps.agents.get(name);
    if (!def) throw new NotFoundError(`Agent not found: ${name}`);
    return def;
  }

  private async upstream(name: string): Promise<{ upstream?: string[]; upstreamError?: string }> {
    const def = this.def(name);
    const pkg =
      HOST_PACKAGES[name] ??
      (def.install.kind === "install" ? installPackage(def.install.script) : undefined);
    if (!pkg) return {};
    const npm = def.install.kind !== "install" || def.install.script.includes("npm install");
    const r = npm
      ? await exec("npm", ["view", pkg, "versions", "--json"], { timeoutMs: 30_000 })
      : await exec("curl", ["-fsSL", "--max-time", "30", `https://pypi.org/pypi/${pkg}/json`], {
          timeoutMs: 35_000,
        });
    try {
      if (r.code !== 0) throw new Error(r.stderr.trim().split("\n")[0] || `exit ${r.code}`);
      const body = JSON.parse(r.stdout) as string[] | { releases?: Record<string, unknown> };
      const all = Array.isArray(body) ? body : Object.keys(body.releases ?? {});
      return {
        upstream: all
          .filter((v) => !/[a-z]/i.test(v.replace(/^v/, "")))
          .slice(-15)
          .reverse(),
      };
    } catch (e) {
      return { upstreamError: `could not list ${pkg} releases: ${(e as Error).message}` };
    }
  }

  async list(name: string, withUpstream = false): Promise<AgentVersions> {
    const def = this.def(name);
    const base = await this.deps.agents.versions(def);
    const pkg =
      base.package ??
      (def.install.kind === "install" ? installPackage(def.install.script) : undefined);
    const hint =
      base.pinning === "host"
        ? `Install a release with orbit agent install ${name}@VERSION, then pin it per method (agentVersion, or --method NAME=${name}@VERSION).`
        : base.pinning === "install"
          ? `Releases install inside each run; pin one per method (agentVersion, or --method NAME=${name}@VERSION).`
          : "This Agent cannot be pinned to a release; define a separate Agent with a pinned installer.";
    return {
      ...base,
      ...(pkg ? { package: pkg } : {}),
      hint,
      ...(withUpstream ? await this.upstream(name) : {}),
    };
  }

  install(name: string, value: unknown): Promise<Run> {
    const def = this.def(name);
    const input = AgentVersionInstall.parse(value);
    const pkg = HOST_PACKAGES[name];
    if (!pkg)
      throw new UserError(
        def.install.kind === "install"
          ? `${name} installs inside each run; pin it per method with agentVersion ${input.version} instead.`
          : `${name} has no installable releases; Orbit installs releases of ${Object.keys(HOST_PACKAGES).join(" and ")}.`,
      );
    if (!this.deps.self.length)
      throw new UserError(
        "This daemon cannot launch installs; restart it with the installed Orbit CLI.",
      );
    const root = this.deps.agents.versionsRoot;
    if (!root) throw new UserError("This daemon has no Agent version directory.");
    const busy = this.deps.runs
      .storeList({ group: GROUP, limit: 1000 })
      .some(
        (r) =>
          (!TERMINAL_STATES.includes(r.state) || r.cleanup === "pending") &&
          r.spec.tags.agent === name &&
          r.spec.tags.agentVersion === input.version,
      );
    if (busy) throw new UserError(`${name} ${input.version} is already being installed.`);
    const plan: AgentInstallPlan = {
      agent: name,
      package: pkg,
      version: input.version,
      root,
      ...(input.registry ? { registry: input.registry } : {}),
    };
    ensurePrivateDir(this.deps.paths.bench);
    const file = join(this.deps.paths.bench, `agent-install-${newId()}.json`);
    writePrivateJson(file, plan);
    return this.deps.runs.submit({
      backend: "process",
      command: [...this.deps.self, "__agent-install", file],
      snapshot: false,
      name: fitRunName(`Install ${name} ${input.version}`),
      group: GROUP,
      resources: { cpus: 1, memGB: 2, gpus: 0, node: this.deps.runs.nodeName },
      timeoutMin: 60,
      tags: { agent: name, agentVersion: input.version },
      env: input.proxy
        ? { http_proxy: input.proxy, https_proxy: input.proxy, no_proxy: "localhost,127.0.0.1" }
        : {},
    });
  }

  /** Remove an installed release unless an unfinished Run still uses it. */
  uninstall(name: string, version: string): void {
    this.def(name);
    const root = this.deps.agents.versionsRoot;
    if (!root || !installedVersions(root, name).some((v) => v.version === version))
      throw new NotFoundError(`${name} ${version} is not installed`);
    const user = this.deps.runs
      .storeList({ limit: 100_000 })
      .find(
        (r) =>
          !TERMINAL_STATES.includes(r.state) &&
          r.spec.agentOptions?.version === version &&
          r.spec.auth !== undefined,
      );
    if (user)
      throw new UserError(`Run ${user.id} may still use ${name} ${version}; wait for it to end.`);
    rmSync(versionDir(root, name, version), { recursive: true, force: true });
    this.deps.agents.forget(name);
  }
}
