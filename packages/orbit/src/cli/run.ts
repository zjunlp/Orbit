import type { Command } from "commander";
import type { OrbitClient } from "../client/index.ts";
import {
  Folder,
  fitRunName,
  isTerminal,
  type Run,
  type RunCursor,
  type RunSpecInput,
  RunSubmissionRequestId,
  runDisplayName,
} from "../contracts/index.ts";
import { exec } from "../lib/exec.ts";
import { detectAgent } from "./agent.ts";
import { parseDataset } from "./cluster.ts";
import { formatDoctor } from "./format.ts";
import { runWaitError } from "./logs.ts";
import { collect, integer, kv, num, optionPath, resolveCliPath } from "./options.ts";

export interface RunOpts {
  name?: string;
  group?: string;
  project?: string | false;
  image?: string;
  dockerfile?: string;
  gpus: number;
  gpuMem?: number;
  gpuReserve?: number;
  gpuIds?: string;
  cpus: number;
  mem: number;
  mount: string[];
  dataset: string[];
  node?: string;
  manual?: boolean;
  env: string[];
  passEnv: string[];
  network: boolean;
  hostNetwork?: boolean;
  auth?: string;
  snapshot: boolean;
  root?: boolean;
  commandUser?: string;
  timeout?: number;
  checkpoint?: number;
  trajectory?: string;
  tag: string[];
  json?: boolean;
  wait?: boolean;
  folder?: string;
  check?: boolean;
  smoke?: string;
  smokeTimeout: number;
  requestId?: string;
}

export function runRequestId(o: RunOpts): string | undefined {
  if (o.requestId === undefined) return undefined;
  if (o.check || o.smoke !== undefined)
    throw new Error("--request-id cannot be combined with --check or --smoke");
  return RunSubmissionRequestId.parse(o.requestId);
}

export function addRunOptions(cmd: Command): Command {
  return cmd
    .option("-n, --name <name>", "run name")
    .option("-g, --group <group>", "group runs (sweeps, ablations) for comparison")
    .option(
      "-f, --folder <path>",
      "file the run in a folder, e.g. rcb/noskills (orbit mv to change)",
    )
    .option("--project <dir>", "git repo to snapshot into /workspace (default: current repo)")
    .option("--no-project", "do not mount or snapshot any project")
    .option("--image <image>", "docker image")
    .option("--dockerfile <path>", "build the image from this Dockerfile (context: its directory)")
    .option("--gpus <n>", "number of GPUs", integer, 0)
    .option("--gpu-mem <GB>", "minimum physical memory per GPU", num)
    .option(
      "--gpu-reserve <GiB>",
      "share GPUs with this peak memory reservation per card (not a hard limit)",
      num,
    )
    .option("--gpu-ids <ids>", "pin GPUs (comma-separated UUIDs or indexes)")
    .option("--cpus <n>", "CPU limit", num, 4)
    .option("--mem <GB>", "memory limit in GB", num, 16)
    .option("-m, --mount <src:dst[:rw]>", "bind mount (read-only unless :rw)", collect, [])
    .option(
      "-d, --dataset <name[:dst[:rw]]>",
      "mount a registered dataset (orbit data ls; default /data/<name>, read-only)",
      collect,
      [],
    )
    .option("--node <name>", "run on this node (default: any node that can run it)")
    .option("--manual", "keep queued until placed in Resources or with orbit place")
    .option(
      "-e, --env <KEY=VALUE>",
      "environment variable (stored with the run: no secrets)",
      collect,
      [],
    )
    .option(
      "--pass-env <VAR>",
      "pass this variable from the daemon's environment (for secrets; the value is not stored)",
      collect,
      [],
    )
    .option("--no-network", "disable networking")
    .option("--host-network", "share the host network (e.g. to reach a proxy on 127.0.0.1)")
    .option(
      "--auth <profile>",
      "mount the Agent CLI with this credential profile (orbit auth list)",
    )
    .option("--no-snapshot", "mount the project read-only instead of snapshotting it")
    .option(
      "--checkpoint <GB>",
      "save a failure checkpoint up to this size (shared image layers excluded)",
      num,
    )
    .option(
      "--trajectory <path>",
      "import native ATIF from this relative output path after execution",
    )
    .option("--root", "run as root instead of your user")
    .option(
      "--command-user <user>",
      "run the command as an existing image account (needs --root --no-project)",
    )
    .option("--timeout <min>", "stop the run after this many minutes", num)
    .option("-t, --tag <KEY=VALUE>", "tag", collect, [])
    .option("-w, --wait", "wait for completion and exit with the run's status")
    .option("--check", "only run the pre-flight checks (data, output disk, image, placement)")
    .option(
      "--smoke <command>",
      "first run this short shell command with the same settings; submit only if it succeeds",
    )
    .option("--smoke-timeout <min>", "time limit of the smoke run", num, 15)
    .option("--json", "print JSON");
}

/**
 * Pre-flight checks of `spec` on the daemon. Prints them all with --check, else only warnings and
 * failures. False when nothing should be submitted.
 */
export async function preflight(
  c: OrbitClient,
  spec: RunSpecInput,
  o: Pick<RunOpts, "check" | "json" | "requestId">,
): Promise<boolean> {
  // The daemon resolves accepted requests before checking today's admission conditions.
  if (o.requestId && !o.check) return true;
  const r = await c.check(spec);
  if (o.check) {
    console.log(o.json ? JSON.stringify(r, null, 2) : formatDoctor(r));
    if (!r.ok) process.exitCode = 1;
    return false;
  }
  const notable = r.checks.filter((x) => !x.ok || x.warn);
  if (notable.length) console.error(formatDoctor({ ok: r.ok, checks: notable }));
  if (!r.ok) process.exitCode = 1;
  return r.ok;
}

/**
 * The --smoke run: `spec` with the smoke command (in `sh -c`, `{key}` substituted), outside any
 * group. Returns its id when it succeeded, else null.
 */
export async function smokeRun(
  c: OrbitClient,
  spec: RunSpecInput,
  o: RunOpts,
  params: Record<string, string> = {},
): Promise<string | null> {
  const command = ["sh", "-c", substitute([o.smoke ?? ""], params)[0] ?? ""];
  const run = await c.submit(
    {
      ...spec,
      name: fitRunName(runDisplayName(spec), " (smoke)"),
      group: undefined,
      params: {},
      tags: { ...spec.tags, smoke: "true" },
      command,
      timeoutMin: o.smokeTimeout,
    },
    o.folder,
  );
  console.error(`smoke run ${run.id} submitted; waiting for it`);
  const r = await waitUntilCleaned(c, run.id);
  if (r.state === "succeeded" && r.cleanup === "done") {
    console.error(`smoke run ${r.id} succeeded`);
    return r.id;
  }
  const inspect = r.cleanup === "failed" ? "show" : "logs";
  console.error(
    `smoke run ${r.id} ${waitStatus(r)}; nothing else submitted (orbit ${inspect} ${r.id})`,
  );
  process.exitCode = 1;
  return null;
}

async function gitRoot(dir: string): Promise<string | null> {
  const r = await exec("git", ["-C", dir, "rev-parse", "--show-toplevel"]);
  return r.code === 0 ? r.stdout.trim() : null;
}

export async function buildSpec(o: RunOpts, command: string[]): Promise<RunSpecInput> {
  const dockerfile =
    o.dockerfile === undefined ? undefined : optionPath("--dockerfile", o.dockerfile);
  if (!o.image && !dockerfile) throw new Error("--image or --dockerfile is required");
  if (o.trajectory === "") throw new Error("--trajectory requires a path");
  if (o.smoke !== undefined && !o.smoke.trim()) throw new Error("--smoke requires a command");
  if (o.manual && o.smoke) throw new Error("--manual cannot be combined with --smoke");
  if (o.folder) {
    const folder = Folder.safeParse(o.folder);
    if (!folder.success) throw new Error(folder.error.issues[0]?.message ?? "invalid folder");
  }
  let project: string | undefined;
  if (typeof o.project === "string") project = optionPath("--project", o.project);
  else if (o.project !== false && (await gitRoot(process.cwd()))) project = process.cwd();
  const mounts = o.mount.map((m) => {
    const parts = m.split(":");
    const [source, target, mode] = parts;
    if (!source || !target || parts.length > 3 || (mode && mode !== "rw" && mode !== "ro")) {
      throw new Error(`--mount must be SRC:DST[:rw]: ${m}`);
    }
    return {
      source: resolveCliPath(source),
      target,
      mode: (mode as "rw" | "ro" | undefined) ?? "ro",
    };
  });
  const datasets = o.dataset.map(parseDataset);
  const gpuIds = o.gpuIds
    ?.split(",")
    .filter(Boolean)
    .map((id) => id.trim());
  return {
    name: o.name,
    group: o.group,
    manual: o.manual,
    project,
    image: o.image,
    dockerfile,
    command,
    resources: {
      // Pinned GPUs without a count: one per pinned id.
      gpus: o.gpus || (gpuIds?.length ?? 0),
      gpuMemGB: o.gpuMem,
      gpuReservationGB: o.gpuReserve,
      gpuIds,
      cpus: o.cpus,
      memGB: o.mem,
      node: o.node,
    },
    mounts: [...mounts, ...datasets],
    env: kv(o.env, "--env"),
    passEnv: o.passEnv,
    network: o.network,
    hostNetwork: Boolean(o.hostNetwork),
    auth: o.auth,
    snapshot: o.snapshot,
    root: o.root ?? false,
    commandUser: o.commandUser,
    trajectory: o.trajectory ? { format: "atif", path: o.trajectory } : undefined,
    timeoutMin: o.timeout,
    checkpoint: o.checkpoint === undefined ? undefined : { maxSizeGB: o.checkpoint },
    tags: kv(o.tag, "--tag"),
    params: {},
    agent: detectAgent(),
  };
}

export type WaitSummary = Pick<Run, "id" | "state" | "reason" | "cleanup">;

function waitStatus({ state, reason, cleanup }: WaitSummary): string {
  return `${state}${reason ? ` (${reason})` : ""}${cleanup !== "done" ? `; cleanup ${cleanup}` : ""}`;
}

/** Resolve and validate the entire group before waiting, prompting or deleting. */
export async function runTargets(
  connect: () => Promise<OrbitClient>,
  ids: string[],
  group?: string,
  finished?: Map<string, WaitSummary>,
) {
  if (group === "") throw new Error("--group must not be empty");
  if (!ids.length && !group) throw new Error("give run ids or --group");
  const client = await connect();
  const targets = new Set(ids);
  if (group) {
    const limit = 500;
    const seen = new Set<string>();
    let before: RunCursor | undefined;
    for (;;) {
      const { runs, next } = await client.listPage({ group, before, limit });
      if (runs.length > limit) throw new Error("daemon exceeded the run page limit");
      for (const { id, createdAt, spec, state, reason, cleanup } of runs) {
        if (spec.group !== group)
          throw new Error("daemon returned a run outside the requested group");
        if (
          !id ||
          !createdAt ||
          seen.has(id) ||
          (before &&
            (createdAt > before.createdAt || (createdAt === before.createdAt && id >= before.id)))
        )
          throw new Error("daemon returned invalid or repeated group runs");
        seen.add(id);
        targets.add(id);
        if (finished && isTerminal(state) && cleanup === "done")
          finished.set(id, { id, state, reason, cleanup });
        before = { createdAt, id };
      }
      if (next === null) {
        // Older daemons can omit next, which the client decodes as null.
        if (runs.length === limit)
          throw new Error("missing run page cursor. Update or restart the daemon.");
        if (runs.length) {
          const end = await client.listPage({ group, before, limit: 1 });
          if (end.runs.length || end.next !== null)
            throw new Error("incomplete group listing. Update or restart the daemon.");
        }
        break;
      }
      if (!runs.length || next?.id !== before?.id || next?.createdAt !== before?.createdAt)
        throw new Error("daemon returned an invalid run page cursor");
    }
  }
  if (!targets.size) throw new Error("give run ids or --group");
  return { client, targets: [...targets] };
}

/** Wait for all runs to finish; exit code 1 if any did not succeed. */
export async function waitAll(
  client: OrbitClient,
  ids: string[],
  json: boolean,
  single = false,
  finished?: ReadonlyMap<string, WaitSummary>,
): Promise<void> {
  const done: Run[] = [];
  let failed = false;
  for (const id of ids) {
    let r = finished?.get(id);
    if (!r) {
      const run = await waitUntilCleaned(client, id);
      if (json) done.push(run);
      r = run;
    }
    if (r.state !== "succeeded" || r.cleanup !== "done") failed = true;
    if (!json) console.log(`${r.id}  ${waitStatus(r)}`);
  }
  if (json) console.log(JSON.stringify(single ? done[0] : done, null, 2));
  if (failed) process.exitCode = 1;
}

/** Expand `a=1,2 b=x,y` into the cartesian product of parameter assignments. */
export function expandGrid(params: string[], firstOnly = false): Record<string, string>[] {
  if (params.length === 0) throw new Error("give at least one --param KEY=V1,V2,...");
  const dimensions = new Map<string, string[]>();
  for (const p of params) {
    const i = p.indexOf("=");
    if (i <= 0) throw new Error(`--param must be KEY=V1,V2,...: ${p}`);
    const key = p.slice(0, i);
    if (!/^\w+$/.test(key))
      throw new Error(`--param key must be letters, digits or _ (used as {${key}}): ${key}`);
    const values = p
      .slice(i + 1)
      .split(",")
      .filter((v) => v !== "");
    if (values.length === 0) throw new Error(`--param ${key} has no values`);
    const previous = dimensions.get(key);
    if (previous) previous.push(...values);
    else dimensions.set(key, values);
  }
  let grid: Record<string, string>[] = [{}];
  for (const [key, values] of dimensions) {
    const choices = firstOnly ? values.slice(0, 1) : values;
    grid = grid.flatMap((g) => choices.map((v) => ({ ...g, [key]: v })));
  }
  return grid;
}

export function substitute(command: string[], params: Record<string, string>): string[] {
  return command.map((a) => a.replace(/\{(\w+)\}/g, (m, k: string) => params[k] ?? m));
}

export async function waitUntilCleaned(client: OrbitClient, id: string): Promise<Run> {
  try {
    let run = await client.get(id);
    if (run.state === "queued" && run.placement?.mode === "manual") {
      const group = run.spec.group ? ` in group ${run.spec.group}` : "";
      console.error(
        `Run ${id}${group} is waiting for manual placement. Choose a node in Resources or run \`orbit place ${id} --node NAME\` in another terminal.`,
      );
    }
    while (!isTerminal(run.state) || run.cleanup === "pending") run = await client.wait(id, 60);
    return run;
  } catch (error) {
    throw runWaitError(error, id);
  }
}
