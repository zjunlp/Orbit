// `orbit __agent-install <plan>`: the body of an Agent release install Run. It installs the npm
// release into a private prefix without running package scripts, checks that the CLI reports the
// requested release, and only then moves it into place.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { AgentVersion, type InstalledAgentVersion } from "../contracts/index.ts";
import { createWithId } from "../lib/creation.ts";
import { nowIso } from "../lib/ids.ts";
import { writePrivateJson } from "../lib/private-json.ts";
import { directoryIdentity, ensurePrivateDir } from "../lib/safe-fs.ts";
import { locateManaged, probeHostVersion } from "./registry.ts";
import { HOST_PACKAGES, MANIFEST, managedVersion, releaseOf, versionDir } from "./versions.ts";

export const AgentInstallPlan = z.object({
  agent: z.string(),
  package: z.string(),
  version: AgentVersion,
  root: z.string(),
  registry: z.string().optional(),
});
export type AgentInstallPlan = z.infer<typeof AgentInstallPlan>;

function run(argv: string[], signal?: AbortSignal): Promise<void> {
  return new Promise((ok, fail) => {
    const child = spawn(argv[0] as string, argv.slice(1), {
      stdio: ["ignore", "inherit", "inherit"],
      signal,
    });
    child.on("error", (e) => {
      // On cancellation, wait for npm to stop writing before removing its workspace.
      if (!signal?.aborted) fail(new Error(`${argv[0]} could not start: ${e.message}`));
    });
    child.on("close", (code, killed) => {
      if (signal?.aborted) fail(signal.reason);
      else if (code === 0) ok();
      else fail(new Error(`${argv[0]} exited with ${killed ?? code}`));
    });
  });
}

async function verify(plan: AgentInstallPlan, dir: string): Promise<string> {
  const cli = locateManaged(plan.agent, dir);
  if (!cli)
    throw new Error(
      `No native ${plan.agent} executable for this platform in ${plan.package}@${plan.version}`,
    );
  const r = await probeHostVersion(cli);
  const line = r.stdout.trim().split("\n")[0] ?? "";
  if (r.code !== 0) throw new Error(`${cli.hostBin} --version failed (exit ${r.code})`);
  const reported = releaseOf(line);
  if (reported !== plan.version)
    throw new Error(
      `${cli.hostBin} --version reported ${reported ?? "no version"}. Expected ${plan.version}.`,
    );
  return line;
}

async function installed(plan: AgentInstallPlan, dir: string): Promise<InstalledAgentVersion> {
  const release = managedVersion(plan.root, plan.agent, plan.version);
  if (!release) throw new Error(`${dir} exists without an Orbit manifest matching this release.`);
  await verify(plan, dir);
  if (managedVersion(plan.root, plan.agent, plan.version)?.identity !== release.identity)
    throw new Error("Installation directory changed");
  return release.record;
}

async function stageRelease(
  plan: AgentInstallPlan,
  dir: string,
  work: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const prefix = join(work, "release");
  mkdirSync(prefix, { mode: 0o700 });
  const identity = directoryIdentity(prefix);
  console.log(`Installing ${plan.package}@${plan.version} (package scripts disabled)`);
  await run(
    [
      "npm",
      "install",
      "--prefix",
      prefix,
      "--cache",
      join(work, "cache"),
      "--no-save",
      "--no-audit",
      "--no-fund",
      "--ignore-scripts",
      ...(plan.registry ? ["--registry", plan.registry] : []),
      `${plan.package}@${plan.version}`,
    ],
    signal,
  );
  if (!identity || directoryIdentity(prefix) !== identity)
    throw new Error("Installation directory changed");
  const record: InstalledAgentVersion = {
    version: plan.version,
    path: dir,
    package: plan.package,
    cliVersion: "unverified",
    installedAt: nowIso(),
  };
  writePrivateJson(join(prefix, MANIFEST), record);
  record.cliVersion = await verify(plan, prefix);
  signal?.throwIfAborted();
  if (directoryIdentity(prefix) !== identity) throw new Error("Installation directory changed");
  writePrivateJson(join(prefix, MANIFEST), record);
  if (directoryIdentity(dir)) return;
  try {
    renameSync(prefix, dir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EEXIST" || code === "ENOTEMPTY") return;
    throw error;
  }
  return identity;
}

export async function installAgentVersion(
  plan: AgentInstallPlan,
  signal?: AbortSignal,
): Promise<InstalledAgentVersion> {
  signal?.throwIfAborted();
  if (HOST_PACKAGES[plan.agent] !== plan.package) throw new Error("Unknown Agent package");
  const dir = versionDir(plan.root, plan.agent, plan.version);
  const parent = dirname(dir);
  ensurePrivateDir(plan.root);
  ensurePrivateDir(parent);
  if (directoryIdentity(dir)) {
    const record = await installed(plan, dir);
    console.log(`${plan.agent} ${plan.version} is already installed: ${dir}`);
    return record;
  }
  // A suffix such as ".partial" can itself be part of a valid release. Reserve a private
  // sibling and let createWithId remove it, including npm's cache, on every normal exit.
  const published = await createWithId(
    parent,
    (id) => stageRelease(plan, dir, join(parent, id), signal),
    `.install-${randomUUID()}`,
  );
  // Recheck from the final location without the temporary cache, including concurrent installs.
  const record = await installed(plan, dir).catch((error: unknown) => {
    if (published && directoryIdentity(dir) === published) rmSync(dir, { recursive: true });
    throw error;
  });
  console.log(`Installed ${record.cliVersion}: ${dir}`);
  return record;
}

export async function agentInstallMain(file: string): Promise<void> {
  const controller = new AbortController();
  const cancel = () => controller.abort(new Error("installation cancelled"));
  process.on("SIGTERM", cancel);
  try {
    if (!process.env.ORBIT_OUTPUT)
      throw new Error("Agent installs must run through the Orbit daemon.");
    await installAgentVersion(
      AgentInstallPlan.parse(JSON.parse(readFileSync(file, "utf8"))),
      controller.signal,
    );
  } catch (e) {
    console.error(`Install failed: ${(e as Error).message}`);
    process.exitCode = 1;
  } finally {
    process.off("SIGTERM", cancel);
  }
}
