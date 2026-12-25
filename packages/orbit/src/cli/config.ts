import { accessSync, constants, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import type { Command } from "commander";
import {
  checkDataRoot,
  dataDirectories,
  hasDataDirectories,
  type OrbitPaths,
  readConfig,
  updateConfig,
} from "../config/paths.ts";
import { loadSampling, samplingFile } from "../config/sampling.ts";

export function registerConfig(program: Command, paths: OrbitPaths): void {
  program
    .command("config")
    .description("inspect local paths or set the data directory and Docker concurrency")
    .argument("[key]", "data, sampling or max-docker-runs")
    .argument("[value]", "directory, positive limit or unlimited")
    .option("--json", "show resolved paths and settings as JSON without starting the daemon")
    .action((key: string | undefined, value: string | undefined, opts: { json?: boolean }) => {
      if (opts.json && value !== undefined) throw new Error("--json is for reading settings only");
      if (!key || (key === "data" && !value)) checkDataRoot(paths);
      if (!key) {
        const { home, data, dataSource } = paths;
        const sampling = samplingFile(home);
        const maxConcurrentDockerRuns = readConfig(paths.config).maxConcurrentDockerRuns ?? null;
        if (opts.json)
          return console.log(
            JSON.stringify(
              {
                home,
                data,
                dataSource,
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
        if (!value) {
          const limit = readConfig(paths.config).maxConcurrentDockerRuns;
          return console.log(opts.json ? JSON.stringify(limit ?? null) : (limit ?? "unlimited"));
        }
        const limit = value === "unlimited" ? undefined : Number(value);
        if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1))
          throw new Error("max-docker-runs must be a positive safe integer or unlimited");
        updateConfig(paths, (config) => {
          if (limit === undefined) delete config.maxConcurrentDockerRuns;
          else config.maxConcurrentDockerRuns = limit;
        });
        console.log(`Docker concurrency set to ${value}; takes effect on the next scheduling tick`);
        return;
      }
      if (key !== "data")
        throw new Error(`unknown config key ${key} (data, sampling, max-docker-runs)`);
      if (!value) return console.log(opts.json ? JSON.stringify(paths.data) : paths.data);
      const dir = resolve(value);
      const changing = dir !== resolve(paths.data) && hasDataDirectories(paths.data);
      updateConfig(paths, (config) => {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        accessSync(dir, constants.W_OK | constants.X_OK);
        config.dataDir = dir;
      });
      console.log(`data directory set to ${dir} for the next daemon start`);
      if (paths.dataSource === "env") console.log("note: ORBIT_DATA still takes precedence");
      if (changing)
        console.log(
          `Existing data stays in ${paths.data}. No files or registered paths were moved.\n` +
            "Before restarting, back up the original directories and verify the new location contains your data.",
        );
    });
}
