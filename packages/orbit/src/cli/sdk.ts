import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Command } from "commander";

export function registerSdk(program: Command): void {
  program
    .command("sdk-path")
    .description("print the installable Python evaluation SDK directory")
    .action(() => {
      const path = [
        join(import.meta.dirname, "../../assets/python"),
        join(import.meta.dirname, "assets/python"),
      ].find((candidate) => existsSync(join(candidate, "pyproject.toml")));
      if (!path) throw new Error("Python SDK is missing; rebuild or reinstall Orbit");
      console.log(path);
    });
}
