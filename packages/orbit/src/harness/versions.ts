// Agent CLI releases. Host Agents (Codex, Claude Code) run an npm release installed below
// `<data>/agent-versions/<agent>/<version>`; installer Agents pin the release in their install
// script. Which release ran is part of the method's identity and its experiment export.
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { type AgentDefinition, AgentVersion, InstalledAgentVersion } from "../contracts/index.ts";
import { readPrivateRecord } from "../lib/safe-fs.ts";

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

function ownedDirectory(path: string) {
  const st = lstatSync(path, { throwIfNoEntry: false });
  return st?.isDirectory() && st.uid === process.getuid?.() ? st : undefined;
}

function agentDirectory(root: string | undefined, agent: string) {
  if (!root || !Object.hasOwn(HOST_PACKAGES, agent) || !ownedDirectory(root)) return;
  const dir = join(root, agent);
  if (ownedDirectory(dir)) return dir;
}

/** The same ownership check governs discovery, execution and removal of installed releases. */
export function managedVersion(root: string | undefined, agent: string, version: string) {
  if (!AgentVersion.safeParse(version).success) return;
  try {
    const parent = agentDirectory(root, agent);
    if (!parent) return;
    const dir = join(parent, version);
    const release = ownedDirectory(dir);
    if (!release) return;
    const file = join(dir, MANIFEST);
    const st = lstatSync(file);
    if (!st.isFile() || st.nlink !== 1) return;
    const record = InstalledAgentVersion.parse(JSON.parse(readPrivateRecord(file)));
    if (
      record.version !== version ||
      record.package !== HOST_PACKAGES[agent] ||
      releaseOf(record.cliVersion) !== version ||
      (record.path !== dir && realpathSync(record.path) !== realpathSync(dir))
    )
      return;
    return {
      dir,
      record,
      identity: `${release.dev}:${release.ino}:${st.ino}:${st.ctimeMs}`,
    };
  } catch {
    return;
  }
}

/** Releases installed for `agent`, newest install first; incomplete or foreign entries are skipped. */
export function installedVersions(
  root: string | undefined,
  agent: string,
): InstalledAgentVersion[] {
  const out: InstalledAgentVersion[] = [];
  const dir = agentDirectory(root, agent);
  if (!dir) return [];
  for (const name of readdirSync(dir)) {
    const release = managedVersion(root, agent, name);
    if (release) out.push(release.record);
  }
  return out.sort((a, b) => b.installedAt.localeCompare(a.installedAt));
}
