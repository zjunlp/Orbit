import { lstatSync } from "node:fs";
import { join } from "node:path";
import type { Command } from "commander";
import { parse as parseToml } from "smol-toml";
import { packageLayout } from "../lib/package.ts";
import { readRegular } from "../lib/safe-fs.ts";

function checkModules(dir: string, modules: string[]) {
  if (!lstatSync(dir).isDirectory()) throw new Error(`Expected a directory at ${dir}`);
  for (const name of ["__init__", ...modules]) {
    const stat = lstatSync(join(dir, `${name}.py`));
    if (!stat.isFile() || !stat.size) throw new Error(`Invalid SDK module ${name}`);
  }
}

export function sdkPath(moduleFile?: string): string {
  const { source, assets } = packageLayout(moduleFile);
  const sdk = join(assets, "python");
  try {
    for (const dir of [assets, sdk]) {
      if (!lstatSync(dir).isDirectory()) throw new Error(`Expected a directory at ${dir}`);
    }
    const { project } = parseToml(readRegular(join(sdk, "pyproject.toml"), 64 * 1024));
    if (
      !project ||
      typeof project !== "object" ||
      !("name" in project) ||
      project.name !== "orbit-evaluation-sdk" ||
      typeof project.version !== "string" ||
      !project.version
    )
      throw new Error("Invalid SDK project");

    checkModules(join(sdk, "orbit_evals"), [
      "checkpoint",
      "client",
      "evaluation",
      "portable",
      "protocol",
      "results",
      "scheduling",
    ]);
    // The build copies the framework integrations into the installable SDK.
    if (!source) checkModules(join(sdk, "orbit_rsi"), ["_binding"]);
    return sdk;
  } catch (cause) {
    throw new Error(`Python SDK is missing or incomplete at ${sdk}. Rebuild or reinstall Orbit.`, {
      cause,
    });
  }
}

export function registerSdk(program: Command): void {
  program
    .command("sdk-path")
    .description("print the installable Python evaluation SDK directory")
    .action(() => {
      console.log(sdkPath());
    });
}
