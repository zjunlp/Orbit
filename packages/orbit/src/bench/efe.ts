// Embodied First Exam protocol 3.0. The bundled task_seed.py owns both the
// random draw and all per-seed replacements, including hashes and instructions.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { parse } from "smol-toml";
import type { AgentTool, BenchTask } from "../contracts/index.ts";
import type { TrialRequest } from "./adapter.ts";
import type { HarborOptions } from "./harbor.ts";

export const EFE_VERSION = "d069b7e1cf76d192839271a59db821c2f1eaf501";
const modes = ["standard", "privileged", "realtime"];

export function efeFilter(base: string, opts: HarborOptions) {
  if (!opts.efeSet) return () => true;
  const document = parse(readFileSync(join(dirname(base), "docs/core_set.toml"), "utf8"));
  if (!Array.isArray(document.task) || !document.task.length) throw new Error("Empty EFE core set");
  const core = new Set<string>();
  for (const entry of document.task) {
    if (
      typeof entry !== "object" ||
      !("task" in entry) ||
      typeof entry.task !== "string" ||
      !entry.task ||
      core.has(entry.task)
    )
      throw new Error("Invalid or duplicate EFE core task");
    core.add(entry.task);
  }
  return (dir: string) => {
    const id = basename(dir);
    const mode = id.slice(id.lastIndexOf("-") + 1);
    return (
      modes.includes(mode) &&
      (!opts.efeMode || opts.efeMode === mode) &&
      (opts.efeSet === "all" || core.has(id.slice(0, -mode.length - 1)))
    );
  };
}

export function efeRobot(servers: unknown): AgentTool | undefined {
  if (!Array.isArray(servers) || servers.length !== 1) return;
  const s = servers[0];
  if (
    s?.name !== "efe-robot" ||
    s.transport !== "stdio" ||
    s.command !== "python3" ||
    !Array.isArray(s.args) ||
    s.args.length !== 1 ||
    s.args[0] !== "/opt/tools/efe_mcp/server.py" ||
    Object.keys(s).length !== 4
  )
    return;
  return { name: s.name, command: [s.command, ...s.args] };
}

// A full reference solution can be supplied for only a subset of allowed seeds.
// Calibration draws from the same distribution as normal trials.
export function efeOracleCoversDraw(seeds: Record<string, unknown>, instance: unknown) {
  const allowed = seeds.allowed ?? [instance];
  const oracle = new Set(
    Array.isArray(seeds.oracle) && seeds.oracle.length ? seeds.oracle : [instance],
  );
  if (Array.isArray(allowed)) return allowed.every((seed) => oracle.has(seed));
  if (allowed && typeof allowed === "object" && "from" in allowed && "to" in allowed) {
    const { from, to } = allowed;
    if (typeof from === "number" && typeof to === "number" && from <= to)
      return (
        [...oracle].filter((n) => typeof n === "number" && n >= from && n <= to).length ===
        to - from + 1
      );
  }
  return false;
}

export function efeGroup(t: BenchTask): string {
  const { mode, cutoff, resets, slowdown, network, verifierCpus } = t.tags;
  return (
    [
      mode,
      cutoff && `${cutoff}s`,
      resets && `${resets} resets`,
      slowdown && `x${slowdown}`,
      network,
      verifierCpus && `${verifierCpus} verifier CPUs`,
    ]
      .filter(Boolean)
      .join(", ") || "unparsed"
  );
}

export function efeCopy(base: string, dir: string, trial: TrialRequest["trial"]): string {
  const root = dirname(base);
  const git = (...args: string[]) =>
    execFileSync("git", ["--no-optional-locks", "-C", root, ...args], { encoding: "utf8" }).trim();
  if (
    git("rev-parse", "HEAD") !== EFE_VERSION ||
    git("status", "--porcelain", "--untracked-files=normal")
  )
    throw new Error("Use the clean pinned EFE 3.0 checkout for seed materialization");
  mkdirSync(trial.staging, { recursive: true });
  const out = mkdtempSync(join(trial.staging, "efe-"));
  // Keep the same draw across agents and verifier restaging. Use a separate random
  // stream for each task so choosing the same trial seed does not couple all tasks.
  const rng = BigInt(
    `0x${createHash("sha256")
      .update(JSON.stringify([trial.task, trial.seed]))
      .digest("hex")}`,
  ).toString();
  // Isolate the trusted imports from ignored modules and caches in the working tree.
  for (const file of [
    "scripts/task_seed.py",
    "scripts/stamp_mtimes.py",
    "scripts/task_conventions.py",
    "ci_checks/benchmarks/embodied-olympics-match/exported.toml",
    "images/monitor/rcb_monitor/__init__.py",
    "images/monitor/rcb_monitor/inject.py",
    "images/monitor/rcb_monitor/rcb_limits.py",
    "embodied_first_exam/standard/mcp/inject.py",
  ]) {
    const destination = join(out, file);
    mkdirSync(dirname(destination), { recursive: true });
    writeFileSync(destination, execFileSync("git", ["-C", root, "show", `${EFE_VERSION}:${file}`]));
  }
  execFileSync(
    "python3",
    [
      "-I",
      "-B",
      "-S",
      join(out, "scripts/task_seed.py"),
      "materialize",
      dir,
      "--seed",
      "draw",
      "--rng",
      rng,
      "--out",
      out,
    ],
    { cwd: root, timeout: 90000 },
  );
  return join(out, basename(dir));
}

export function efeReward(dir: string, mode: string, resetBudget: string | undefined) {
  const row = JSON.parse(readFileSync(join(dir, "reward.json"), "utf8"));
  if (row.infra_error || row.grader_error || row.no_verdict)
    throw new Error("EFE verifier reported no valid verdict");
  const score = row.success;
  if (score !== 0 && score !== 1) throw new Error("EFE requires a binary success verdict");
  const first =
    row.first_success ??
    (resetBudget === "0" || row.resets === 0 ? score : row.resets == null ? undefined : 0);
  return {
    score,
    ...(mode !== "privileged" && (first === 0 || first === 1) ? { first } : {}),
  };
}
