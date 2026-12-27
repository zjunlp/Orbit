import { accessSync, constants, existsSync, lstatSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import type { Command } from "commander";
import {
  checkDataDirectory,
  checkDataRoot,
  dataDirectories,
  hasDataDirectories,
  type OrbitConfig,
  type OrbitPaths,
  orbitPaths,
  physicalPath,
  readConfig,
  resolveStoragePath,
  updateConfig,
} from "../config/paths.ts";
import { loadSampling, samplingFile } from "../config/sampling.ts";
import { integer, resolveCliPath } from "./options.ts";

async function liveStorage(paths: OrbitPaths) {
  const { ApiError, tryConnect } = await import("../client/index.ts");
  const daemon = await tryConnect(paths);
  if (!daemon) return null;
  try {
    return await daemon.storage(5000);
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) {
      console.error(
        "The running daemon cannot verify the data path. Restart it to check the saved setting.",
      );
      return null;
    }
    throw new Error("Cannot check the running daemon's data path. Check orbit doctor and retry.");
  }
}

async function setDataDirectory(paths: OrbitPaths, dir: string) {
  // Reject unwritable disks before updateConfig creates the home. Recheck under its lock.
  accessSync(checkDataDirectory(paths, dir), constants.W_OK | constants.X_OK);
  const live = await liveStorage(paths);
  const shadowed = paths.dataSource === "env" && dir !== paths.data;
  const previous = new Set<string>();
  const select = (config: OrbitConfig) => {
    const parent = checkDataDirectory(paths, dir, config.dataDir);
    const physical = physicalPath(dir);
    if (live && physicalPath(paths.home) !== live.home)
      throw new Error("ORBIT_HOME changed while checking the running daemon. Retry.");
    if (live?.boundData && live.boundData !== physical)
      throw new Error(
        `This Orbit database uses ${live.boundData}. Keep that data directory or use a separate ORBIT_HOME for a new history.`,
      );
    for (const root of new Set([paths.data, config.dataDir])) {
      if (!root || resolve(root) === dir) continue;
      try {
        if (physicalPath(root) === physical) continue;
        if (hasDataDirectories(root)) previous.add(resolve(root));
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "EACCES" && code !== "EPERM") throw error;
        console.error(
          `Cannot inspect the previous directory ${root}. Check its contents before restarting.`,
        );
      }
    }
    accessSync(parent, constants.W_OK | constants.X_OK);
    config.dataDir = dir;
  };
  updateConfig(paths, select, () => {
    // An existing database may refer to another disk. Only the daemon can check it.
    if (!shadowed && !existsSync(paths.db)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  });
  if (shadowed) {
    console.log(`Saved data directory ${dir}. ORBIT_DATA still takes precedence (${paths.data}).`);
    console.log("Unset ORBIT_DATA before starting the daemon to use the saved directory.");
  } else console.log(`data directory set to ${dir} for the next daemon start`);
  if (!shadowed && !live && existsSync(paths.db) && existsSync(dir))
    console.log(
      "The daemon will check the saved path on startup. Keep the original path for existing records.",
    );
  if (!shadowed && !existsSync(dir))
    console.log("The daemon will check the existing database before creating this directory.");
  for (const root of previous)
    console.log(
      `Existing data stays in ${root}. No files or registered paths were moved.\n` +
        "Keep the original data path for a database with Runs or evaluations. Use another ORBIT_HOME for a separate history.",
    );
}

export function registerConfig(
  program: Command,
  resolvePaths: () => OrbitPaths = orbitPaths,
): void {
  program
    .command("config")
    .description("inspect local paths or set the data directory and Docker concurrency")
    .argument("[key]", "data, sampling or max-docker-runs")
    .argument("[value]", "directory, positive limit or unlimited")
    .option("--json", "show resolved paths and settings as JSON without starting the daemon")
    .action((key: string | undefined, value: string | undefined, opts: { json?: boolean }) => {
      const paths = resolvePaths();
      if (opts.json && value !== undefined) throw new Error("--json is for reading settings only");
      if (key === undefined) {
        checkDataRoot(paths);
        const { home, data, dataSource } = paths;
        const sampling = samplingFile(home);
        const config = readConfig(paths.config);
        const configuredData = config.dataDir ?? null;
        const maxConcurrentDockerRuns = config.maxConcurrentDockerRuns ?? null;
        if (opts.json)
          return console.log(
            JSON.stringify(
              {
                home,
                data,
                dataSource,
                configuredData,
                directories: dataDirectories(data),
                config: paths.config,
                database: paths.db,
                sampling,
                maxConcurrentDockerRuns,
              },
              null,
              2,
            ),
          );
        console.log(`home  ${home}  (database, profiles, config)`);
        console.log(`data  ${data}  (runs, staging, datasets and caches; from ${dataSource})`);
        if (configuredData && resolve(configuredData) !== data)
          console.log(`saved data  ${configuredData}  (overridden by ORBIT_DATA)`);
        console.log(`sampling  ${sampling}  (loaded at daemon start)`);
        console.log(`max-docker-runs  ${maxConcurrentDockerRuns ?? "unlimited"}`);
        return;
      }
      if (key === "sampling") {
        if (value !== undefined)
          throw new Error(`edit ${samplingFile(paths.home)} and restart the daemon`);
        console.log(
          JSON.stringify({ file: samplingFile(paths.home), ...loadSampling(paths.home) }, null, 2),
        );
        return;
      }
      if (key === "max-docker-runs") {
        if (value === undefined) {
          const limit = readConfig(paths.config).maxConcurrentDockerRuns;
          return console.log(opts.json ? JSON.stringify(limit ?? null) : (limit ?? "unlimited"));
        }
        const limit = value === "unlimited" ? undefined : integer(value);
        if (limit !== undefined && limit < 1)
          throw new Error("max-docker-runs must be a positive safe integer or unlimited");
        if (limit !== undefined || lstatSync(paths.home, { throwIfNoEntry: false }))
          updateConfig(paths, (config) => {
            if (limit === undefined) delete config.maxConcurrentDockerRuns;
            else config.maxConcurrentDockerRuns = limit;
          });
        console.log(`Docker concurrency set to ${value}; takes effect on the next scheduling tick`);
        return;
      }
      if (key !== "data")
        throw new Error(`unknown config key ${key || '""'} (data, sampling, max-docker-runs)`);
      if (value !== undefined) {
        const path = resolveCliPath(value, "input");
        return setDataDirectory(paths, resolveStoragePath(path, "config data"));
      }
      checkDataRoot(paths);
      return console.log(opts.json ? JSON.stringify(paths.data) : paths.data);
    });
}
