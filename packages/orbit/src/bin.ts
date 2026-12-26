#!/usr/bin/env node
// Composition root for the `orbit` executable: the CLI talks to the daemon over HTTP,
// `orbit daemon` runs the daemon in this same binary, `__docker-shim` is the `docker` that process
// runs see and `__adapter` runs a built-in bench adapter (both kept light: they load nothing else).
const [, , first, ...rest] = process.argv;

if (first === "__worker") {
  if (!process.env.SSH_CONNECTION || process.stdout.isTTY) throw new Error("SSH session required");
  const { connect } = await import("./cli/program.ts");
  const { orbitPaths } = await import("./config/paths.ts");
  const client = await connect(orbitPaths());
  process.stdout.write(JSON.stringify(await client.workerSession()));
} else if (first === "__docker-shim") {
  const { shimMain } = await import("./executor/process/shim.ts");
  shimMain(rest[0] ?? "", rest.slice(1));
} else if (first === "__agent-install") {
  const { agentInstallMain } = await import("./harness/agent-install.ts");
  await agentInstallMain(rest[0] ?? "");
} else if (first === "__pull") {
  const { pullMain } = await import("./bench/library/dataset-pull-worker.ts");
  await pullMain(rest[0] ?? "");
} else if (first === "__prepare") {
  const { preparationMain } = await import("./bench/library/preparation-worker.ts");
  await preparationMain(rest[0] ?? "");
} else if (first === "__adapter") {
  const { adapterMain } = await import("./bench/adapters/handlers.ts");
  await adapterMain(rest[0] ?? "", rest[1] ?? "");
} else {
  try {
    await runCli();
  } catch (error) {
    console.error(`orbit: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}

async function runCli() {
  const version = await import("./lib/version.ts").catch(() => null);
  if (!version?.VERSION)
    throw new Error(
      "Cannot read the Orbit package version. Reinstall Orbit or rebuild this checkout.",
    );
  if ((first === "--version" || first === "-V") && !rest.length)
    return console.log(version.VERSION);
  // The daemon is loaded only by `orbit daemon` (and the CLI auto-starting one), not every command.
  const runDaemon: import("./cli/program.ts").ProgramDeps["runDaemon"] = async (paths, port) =>
    (await import("./daemon/main.ts")).runDaemon(paths, port);
  let program: import("commander").Command;
  try {
    if (first === "config" || first === "sdk-path") {
      const { Command } = await import("commander");
      program = new Command().name("orbit").enablePositionalOptions();
      if (first === "config") (await import("./cli/config.ts")).registerConfig(program);
      else (await import("./cli/sdk.ts")).registerSdk(program);
    } else {
      program = (await import("./cli/program.ts")).createProgram({ runDaemon });
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ERR_MODULE_NOT_FOUND")
      throw new Error("Missing Orbit package files. Reinstall Orbit or rebuild this checkout.");
    throw error;
  }
  await program.parseAsync();
}
