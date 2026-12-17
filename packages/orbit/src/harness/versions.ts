// Agent CLI releases. Host Agents (Codex, Claude Code) run an npm release installed below
// `<data>/agent-versions/<agent>/<version>`; installer Agents pin the release in their install
// script. Which release ran is part of the method's identity and its experiment export.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type AgentDefinition, AgentVersion, InstalledAgentVersion } from "../contracts/index.ts";

/** npm packages of the host built-ins; their releases install without running package scripts. */
export const HOST_PACKAGES: Record<string, string> = {
  codex: "@openai/codex",
  "claude-code": "@anthropic-ai/claude-code",
};

const NPM_LATEST = /(npm install -g(?: --ignore-scripts)? )(@?[\w./-]+)@latest\b/;
const UV_TOOL = /(uv tool install(?: --python \S+)? )([\w.-]+)(?=$|[\s;&|])/;

/** The package an installer script installs, when Orbit knows how to pin it. */
export function installPackage(script: string): string | undefined {
  return NPM_LATEST.exec(script)?.[2] ?? UV_TOOL.exec(script)?.[2];
}

/** The same installer pinned to `version`, or null when the script has no known pin point. */
export function pinInstallScript(script: string, version: string): string | null {
  AgentVersion.parse(version);
  if (NPM_LATEST.test(script)) return script.replace(NPM_LATEST, `$1$2@${version}`);
  if (UV_TOOL.test(script)) return script.replace(UV_TOOL, `$1$2==${version}`);
  return null;
}

/** `codex-cli 0.178.0` → `0.178.0`; `2.1.351 (Claude Code)` → `2.1.351`; `v24.1.0` → `24.1.0`. */
export function releaseOf(cliVersion: string | null | undefined): string | null {
  return cliVersion?.match(/(?<![\w.])v?(\d+\.\d+(?:\.\d+)?(?:[-+][0-9A-Za-z.]+)?)/)?.[1] ?? null;
}

export function pinningOf(def: AgentDefinition): "host" | "install" | "none" {
  if (def.install.kind === "host") return HOST_PACKAGES[def.name] ? "host" : "none";
  if (def.install.kind === "install")
    return pinInstallScript(def.install.script, "0.0.0") ? "install" : "none";
  return "none";
}

export const MANIFEST = "orbit-agent.json";

export function versionDir(root: string, agent: string, version: string): string {
  return join(root, agent, AgentVersion.parse(version));
}

/** Releases installed for `agent`, newest install first; incomplete or foreign entries are skipped. */
export function installedVersions(
  root: string | undefined,
  agent: string,
): InstalledAgentVersion[] {
  if (!root || !existsSync(join(root, agent))) return [];
  const out: InstalledAgentVersion[] = [];
  for (const name of readdirSync(join(root, agent))) {
    const file = join(root, agent, name, MANIFEST);
    try {
      const parsed = InstalledAgentVersion.parse(JSON.parse(readFileSync(file, "utf8")));
      if (parsed.version === name) out.push(parsed);
    } catch {}
  }
  return out.sort((a, b) => b.installedAt.localeCompare(a.installedAt));
}
