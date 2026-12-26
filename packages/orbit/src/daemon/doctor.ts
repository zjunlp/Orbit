import { basename } from "node:path";
import {
  dataDirectoryIssue,
  dataWriteTarget,
  type OrbitPaths,
  privateStateCheck,
} from "../config/paths.ts";
import type { AgentInfo, DoctorCheck, DoctorReport, StorageStatus } from "../contracts/index.ts";
import { dockerHostInfo } from "../executor/docker.ts";
import type { AgentRegistry } from "../harness/registry.ts";
import { exec } from "../lib/exec.ts";
import { RegistryError } from "../lib/private-json.ts";
import { MIN_FREE_DISK_GB } from "../resources/allocate.ts";
import { diskCheck as disk, diskReport, stateDiskCheck } from "../resources/disk.ts";
import type { Store } from "../store/index.ts";

async function dataDisk(paths: OrbitPaths) {
  const unavailable = (detail: string) => ({
    disk: null,
    check: { name: "orbit data", ok: false, warn: false, detail },
  });
  const issue = dataDirectoryIssue(paths);
  if (issue) return unavailable(issue);
  const report = await diskReport(
    "orbit data",
    paths.data,
    "Check available space before large downloads or evaluations",
    MIN_FREE_DISK_GB,
  );
  const changed = dataDirectoryIssue(paths);
  if (changed) return unavailable(changed);
  const denied = dataWriteTarget(paths, "runs").issue ?? dataWriteTarget(paths, "bench").issue;
  if (denied) return { disk: report.disk, check: unavailable(denied).check };
  return report;
}

/** Refresh storage independently of Docker, Agents, devices and model services. */
export async function storageStatus(paths: OrbitPaths, store: Store): Promise<StorageStatus> {
  const [stateCheck, { disk, check: dataCheck }] = await Promise.all([
    stateDiskCheck(paths, true),
    dataDisk(paths),
  ]);
  const { home, data, dataSource } = paths;
  return { home, data, dataSource, boundData: store.boundData(), disk, stateCheck, dataCheck };
}

async function tool(name: string, args: string[], optional = false): Promise<DoctorCheck> {
  const r = await exec(name, args);
  if (optional && r.code === 127 && r.stderr.includes("ENOENT"))
    return {
      name,
      ok: true,
      warn: true,
      detail: "Not installed. CPU runs are available without NVIDIA tools.",
    };
  const out = (r.code === 0 ? r.stdout : r.stderr).trim().split("\n")[0] ?? "";
  return { name, ok: r.code === 0, detail: out || `exit ${r.code}`, warn: false };
}

/**
 * Agent CLIs that mount from this machine. Missing ones only matter for runs that use them, so the
 * check never fails: an `install` Agent needs no host binary at all.
 */
async function agentCheck(info: AgentInfo): Promise<DoctorCheck> {
  const install = info.definition.install;
  return {
    name: info.definition.name,
    ok: true,
    warn: !info.available,
    detail: info.available
      ? info.detail
      : `${info.detail}; runs with this Agent fail on this node${install.kind === "host" ? " (or install it and restart)" : ""}`,
  };
}

export async function runDoctor(
  paths: OrbitPaths,
  agents?: AgentRegistry,
  registries: (() => unknown)[] = [],
): Promise<DoctorReport> {
  const host = dockerHostInfo();
  const registryIssues: DoctorCheck[] = [];
  function inspect<T>(read: () => T): T | undefined {
    try {
      return read();
    } catch (error) {
      if (!(error instanceof RegistryError)) throw error;
      registryIssues.push({
        name: basename(error.file),
        ok: false,
        warn: false,
        detail: error.message,
      });
    }
  }
  for (const read of registries) inspect(read);
  const definitions = inspect(() => agents?.list()) ?? [];
  const agentChecks = agents
    ? await Promise.all((await Promise.all(definitions.map((d) => agents.info(d)))).map(agentCheck))
    : [];
  const checks = await Promise.all([
    Promise.resolve(privateStateCheck(paths)),
    ...registryIssues,
    Promise.resolve<DoctorCheck>({ name: "node", ok: true, warn: false, detail: process.version }),
    stateDiskCheck(paths, true),
    dataDisk(paths).then(({ check }) => check),
    tool("git", ["--version"]),
    tool("docker", ["version", "--format", "server {{.Server.Version}}"]),
    tool(
      "nvidia-smi",
      ["--query-gpu=driver_version", "--format=csv,noheader"],
      paths.gpus === null,
    ),
    ...agentChecks,
    host.then((info) => info.permissions),
    host.then((info) =>
      info.root
        ? disk("docker data", info.root, "large images fill it (docker `data-root`)")
        : null,
    ),
  ]);
  const all = checks.filter((c): c is DoctorCheck => c !== null);
  return { ok: all.every((c) => c.ok), checks: all };
}
