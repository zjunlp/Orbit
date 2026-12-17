// `orbit __agent-install <plan>`: the body of an Agent release install Run. It installs the npm
// release into a private prefix without running package scripts, checks that the CLI reports the
// requested release, and only then moves it into place.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { AgentVersion, InstalledAgentVersion } from "../contracts/index.ts";
import { exec } from "../lib/exec.ts";
import { nowIso } from "../lib/ids.ts";
import { writePrivateJson } from "../lib/private-json.ts";
import { locateManaged } from "./registry.ts";
import { MANIFEST, releaseOf, versionDir } from "./versions.ts";

export const AgentInstallPlan = z.object({
  agent: z.string(),
  package: z.string(),
  version: AgentVersion,
  root: z.string(),
  registry: z.string().optional(),
});
export type AgentInstallPlan = z.infer<typeof AgentInstallPlan>;

function run(argv: string[]): Promise<void> {
  return new Promise((ok, fail) => {
    const child = spawn(argv[0] as string, argv.slice(1), {
      stdio: ["ignore", "inherit", "inherit"],
    });
    child.on("error", (e) => fail(new Error(`${argv[0]} could not start: ${e.message}`)));
    child.on("close", (code) =>
      code === 0 ? ok() : fail(new Error(`${argv[0]} exited with ${code}`)),
    );
  });
}

async function verify(plan: AgentInstallPlan, dir: string): Promise<string> {
  const cli = locateManaged(plan.agent, dir);
  if (!cli)
    throw new Error(
      `No native ${plan.agent} executable for this platform in ${plan.package}@${plan.version}`,
    );
  const r = await exec(cli.hostBin, ["--version"]);
  const line = r.stdout.trim().split("\n")[0] ?? "";
  if (r.code !== 0 || releaseOf(line) !== plan.version)
    throw new Error(
      `${cli.hostBin} --version reported "${line || r.stderr.trim()}", not ${plan.version}`,
    );
  return line;
}

export async function installAgentVersion(plan: AgentInstallPlan): Promise<InstalledAgentVersion> {
  const dir = versionDir(plan.root, plan.agent, plan.version);
  if (existsSync(join(dir, MANIFEST))) {
    await verify(plan, dir);
    console.log(`${plan.agent} ${plan.version} is already installed: ${dir}`);
    return InstalledAgentVersion.parse(JSON.parse(readFileSync(join(dir, MANIFEST), "utf8")));
  }
  if (existsSync(dir)) throw new Error(`${dir} exists without an Orbit manifest; remove it first.`);
  const partial = `${dir}.partial`;
  rmSync(partial, { recursive: true, force: true });
  mkdirSync(partial, { recursive: true, mode: 0o700 });
  console.log(`Installing ${plan.package}@${plan.version} (package scripts disabled)`);
  await run([
    "npm",
    "install",
    "--prefix",
    partial,
    "--no-save",
    "--no-audit",
    "--no-fund",
    "--ignore-scripts",
    ...(plan.registry ? ["--registry", plan.registry] : []),
    `${plan.package}@${plan.version}`,
  ]);
  const record = (cliVersion: string): InstalledAgentVersion => ({
    version: plan.version,
    path: dir,
    package: plan.package,
    cliVersion,
    installedAt: nowIso(),
  });
  writePrivateJson(join(partial, MANIFEST), record("unverified"));
  const cliVersion = await verify(plan, partial);
  writePrivateJson(join(partial, MANIFEST), record(cliVersion));
  mkdirSync(dirname(dir), { recursive: true, mode: 0o700 });
  renameSync(partial, dir);
  await verify(plan, dir);
  console.log(`Installed ${cliVersion}: ${dir}`);
  return record(cliVersion);
}

export async function agentInstallMain(file: string): Promise<void> {
  try {
    if (!process.env.ORBIT_OUTPUT)
      throw new Error("Agent installs must run through the Orbit daemon.");
    await installAgentVersion(AgentInstallPlan.parse(JSON.parse(readFileSync(file, "utf8"))));
  } catch (e) {
    console.error(`Install failed: ${(e as Error).message}`);
    process.exitCode = 1;
  }
}
