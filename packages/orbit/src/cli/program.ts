import { spawn } from "node:child_process";
import { buffer as readBuffer } from "node:stream/consumers";
import { Command, Option } from "commander";
import { ApiError, submissionRejected } from "../client/index.ts";
import { daemonPaths, type OrbitPaths, orbitPaths, parsePort } from "../config/paths.ts";
import {
  fitRunName,
  type Run,
  RunNoteText,
  type RunPlacement,
  type RunSpecInput,
  RunSubmissionRequestId,
} from "../contracts/index.ts";
import { shellQuote } from "../contracts/naming.ts";
import { newId } from "../lib/ids.ts";
import { VERSION } from "../lib/version.ts";
import { registerAgent } from "./agent.ts";
import { registerAuth, registerNotify } from "./auth.ts";
import { registerBench } from "./bench.ts";
import { registerCluster } from "./cluster.ts";
import { registerConfig } from "./config.ts";
import { confirmTyped } from "./confirm.ts";
import { connect, stopDaemon } from "./daemon.ts";
import { registerPull } from "./datasets.ts";
import { registerEvidence } from "./evidence.ts";
import { registerFeishu } from "./feishu.ts";
import {
  cancellationStatus,
  fmtBytes,
  formatDoctor,
  formatFolders,
  formatLedger,
  formatRun,
  formatRuns,
  metricsReadInfo,
} from "./format.ts";
import { printSamples, streamLogs } from "./logs.ts";
import { collect, integer, num, resolveCliPath } from "./options.ts";
import { registerPlugin } from "./plugin.ts";
import { sampleResources } from "./resource-samples.ts";
import {
  addRunOptions,
  buildSpec,
  expandGrid,
  preflight,
  type RunOpts,
  runRequestId,
  runTargets,
  smokeRun,
  substitute,
  type WaitSummary,
  waitAll,
} from "./run.ts";
import { registerSdk } from "./sdk.ts";
import { registerSubmission } from "./submission.ts";
import { registerTrajectory } from "./trajectory.ts";

export interface ProgramDeps {
  /** Run the daemon in the foreground; provided by the composition root (src/bin.ts). */
  runDaemon(paths: OrbitPaths, port?: number): Promise<void>;
}

export { connect };

async function openBrowser(url: string): Promise<void> {
  const failed = await new Promise<boolean>((resolve) => {
    const child = spawn("xdg-open", [url], { detached: true, stdio: "ignore" });
    // An opener can keep running for the lifetime of the browser.
    const timer = setTimeout(() => resolve(false), 500);
    const finish = (failed: boolean) => {
      clearTimeout(timer);
      resolve(failed);
    };
    child.once("error", () => finish(true));
    child.once("exit", (code) => finish(code !== 0));
    child.unref();
  }).catch(() => true);
  if (failed)
    console.error(
      "Could not open a browser. Open the printed login URL on the Orbit host and keep it private.",
    );
}

function showRunTarget(run: Run, json?: boolean, sweepSize = 0): void {
  if (json || !process.stderr.isTTY) return;
  if (sweepSize < 2 && run.placement?.mode === "manual") return;
  const group = run.spec.group;
  console.error(
    sweepSize
      ? `Sweep${group ? ` group ${group}` : ""} · first Run ${run.id}`
      : `Waiting for Run ${run.id} and cleanup`,
  );
}

export function createProgram(deps: ProgramDeps, paths?: OrbitPaths): Command {
  const program = new Command()
    .name("orbit")
    .description("Evaluate agents on benchmarks, schedule runs and inspect local results")
    .version(VERSION)
    .enablePositionalOptions();
  const resolvePaths = () => paths ?? orbitPaths();
  const client = () => connect(paths);
  registerTrajectory(program, client);
  registerEvidence(program, client);
  registerSubmission(program, client);
  registerSdk(program);
  const print = (json: boolean | undefined, value: unknown, text: () => string) =>
    console.log(json ? JSON.stringify(value, null, 2) : text());

  program
    .command("daemon")
    .description(
      "run the daemon in the foreground. Client commands start it in the background as needed",
    )
    .option("-p, --port <port>", "listen port on 127.0.0.1 (0 picks a free port)", (s) =>
      parsePort(s),
    )
    .option(
      "--stop",
      "stop the daemon without cancelling runs. It reattaches to active runs on restart",
    )
    .action(async (opts: { port?: number; stop?: boolean }) => {
      if (opts.stop) return stopDaemon(paths ?? daemonPaths());
      return deps.runDaemon(resolvePaths(), opts.port);
    });

  addRunOptions(
    program
      .command("run")
      .description("run a command in a container: orbit run [options] -- <command...>")
      .argument("<command...>")
      .passThroughOptions(),
  )
    .option("--request-id <uuid>", "recover this exact Run submission across retries")
    .action(async (command: string[], o: RunOpts) => {
      const requestId = runRequestId(o);
      const spec = await buildSpec(o, command);
      const c = await client();
      if (!(await preflight(c, spec, o))) return;
      if (o.smoke) {
        const parentId = await smokeRun(c, spec, o);
        if (!parentId) return;
        spec.parentId = parentId;
      }
      const run = await c.submit(requestId ? { requestId, spec } : spec, o.folder);
      if (o.wait) {
        showRunTarget(run, o.json);
        return waitAll(c, [run.id], Boolean(o.json), true);
      }
      print(o.json, run, () => `${run.id}  ${run.state}${run.reason ? ` (${run.reason})` : ""}`);
    });

  program
    .command("place <id>")
    .description("place an undispatched queued run without bypassing the scheduler")
    .option("--node <name>", "choose a node")
    .option("--gpu-ids <uuids>", "choose the exact GPUs on that node (comma-separated UUIDs)")
    .option("--auto", "return to automatic scheduling with the original resource constraints")
    .option("--manual", "wait for a placement without reserving capacity")
    .option("--check", "preview the placement without changing the run")
    .option("--json", "print JSON")
    .action(
      async (
        id: string,
        o: {
          node?: string;
          gpuIds?: string;
          auto?: boolean;
          manual?: boolean;
          check?: boolean;
          json?: boolean;
        },
      ) => {
        if ([o.node, o.auto, o.manual].filter(Boolean).length !== 1)
          throw new Error("choose one of --node, --auto or --manual");
        if (o.gpuIds !== undefined && !o.node) throw new Error("--gpu-ids requires --node");
        const target: RunPlacement = o.node
          ? { mode: "target", node: o.node, gpuIds: o.gpuIds?.split(",").map((x) => x.trim()) }
          : o.manual
            ? { mode: "manual" }
            : { mode: "auto" };
        const c = await client();
        if (o.check) {
          const preview = await c.previewPlacement(id, target);
          print(o.json, preview, () => `${preview.status}  ${preview.reason}`);
          if (preview.status === "blocked") process.exitCode = 1;
          return;
        }
        const run = await c.place(id, target);
        print(o.json, run, () => `${run.id}  ${run.state}  ${o.node ?? target.mode}`);
      },
    );

  program
    .command("submission <requestId>")
    .description("look up one retained Run by its submission request ID without creating work")
    .option("--json", "print JSON")
    .action(async (value: string, o: { json?: boolean }) => {
      const requestId = RunSubmissionRequestId.parse(value);
      const result = await (await client()).runSubmission(requestId);
      print(o.json, result, () =>
        result.run
          ? `${result.run.id}  ${result.run.state}\nRequest: ${requestId}`
          : "No retained Run found; submission may still be in flight or its Run may have been deleted.",
      );
    });

  addRunOptions(
    program
      .command("sweep")
      .description("submit one run per parameter combination; {key} in the command is substituted")
      .option(
        "-p, --param <KEY=V1,V2,...>",
        "parameter values (required, repeat a key to append values)",
        collect,
        [],
      )
      .argument("<command...>")
      .passThroughOptions(),
  ).action(async (command: string[], o: RunOpts & { param: string[] }) => {
    const grid = expandGrid(o.param, o.check);
    const unused = Object.keys(grid[0] ?? {}).filter(
      (k) => !command.some((a) => a.includes(`{${k}}`)),
    );
    if (unused.length)
      throw new Error(`--param ${unused.join(", ")} not used as {key} in the command`);
    const group = o.group ?? o.name ?? `sweep-${newId()}`;
    const base = await buildSpec({ ...o, group }, command);
    const specs = grid.map((params) => {
      const suffix = Object.entries(params)
        .map(([k, v]) => `${k}=${v}`)
        .join(",");
      return {
        ...base,
        name: fitRunName(o.name ?? group, `[${suffix}]`),
        command: substitute(command, params),
        params,
      };
    });
    // Every combination shares the settings that are checked; the first stands for all of them.
    const first = specs[0] as RunSpecInput;
    const c = await client();
    if (!(await preflight(c, first, o))) return;
    const parentId = o.smoke ? await smokeRun(c, first, o, first.params) : undefined;
    if (parentId === null) return;
    const runs: Run[] = [];
    for (const spec of specs) {
      let run: Run;
      try {
        run = await c.submit({ ...spec, parentId }, o.folder);
      } catch (error) {
        const rejected = error instanceof ApiError && submissionRejected(error.status);
        if (!runs.length && rejected) throw error;
        const firstRun = runs[0] ? ` (first Run ${runs[0].id})` : "";
        const lookup = group ? ["--group", group] : ["--all"];
        if (runs.length >= 50) lookup.push("--limit", String(runs.length + 1));
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(
          `${message}\nConfirmed ${runs.length} of ${specs.length} submissions in this sweep${firstRun}.` +
            (rejected ? "" : " The last request may have been accepted.") +
            `\nCheck existing Runs before retrying.\n  ${shellQuote(["orbit", "ps", ...lookup])}`,
          { cause: error },
        );
      }
      if (!runs.length && (o.wait || specs.length > 1)) showRunTarget(run, o.json, specs.length);
      runs.push(run);
    }
    if (o.wait)
      return waitAll(
        c,
        runs.map((r) => r.id),
        Boolean(o.json),
      );
    print(o.json, runs, () => `group ${group}\n${formatRuns(runs)}`);
  });

  program
    .command("resume <id>")
    .description(
      "restore a checkpoint into a new standalone run and continue its native Agent session",
    )
    .option(
      "--command <shell>",
      "run this shell command instead (e.g. inspect files without calling a model)",
    )
    .option("-w, --wait", "wait for completion")
    .option("--json", "print JSON")
    .action(async (id: string, o: { command?: string; wait?: boolean; json?: boolean }) => {
      const c = await client();
      const run = await c.resume(id, {
        command: o.command === undefined ? undefined : ["sh", "-c", o.command],
      });
      if (o.wait) {
        showRunTarget(run, o.json);
        return waitAll(c, [run.id], Boolean(o.json));
      }
      print(o.json, run, () => formatRun(run));
    });

  program
    .command("ps")
    .description("list runs (active by default)")
    .option("-a, --all", "include finished runs")
    .option("-g, --group <group>", "only this group")
    .option("-f, --folder <path>", "only this folder and its subfolders")
    .option("-l, --limit <n>", "max runs", integer, 50)
    .option("--json", "print JSON")
    .action(
      async (o: {
        all?: boolean;
        group?: string;
        folder?: string;
        limit: number;
        json?: boolean;
      }) => {
        if (o.limit < 0) throw new Error("--limit must be a non-negative integer");
        const states =
          o.all || o.group || o.folder ? undefined : (["queued", "starting", "running"] as const);
        const runs = await (await client()).list({
          states: states ? [...states] : undefined,
          group: o.group,
          folder: o.folder?.replace(/\/+$/, "") || o.folder,
          limit: o.limit,
        });
        print(o.json, runs, () => formatRuns(runs));
      },
    );

  program
    .command("mv")
    .description('file runs or bench jobs in a folder (a job takes its runs along); "" for none')
    .argument("<ids...>", "run or bench job ids, then the folder")
    .action(async (args: string[]) => {
      const folder = (args.at(-1) ?? "").replace(/\/+$/, "");
      const ids = args.slice(0, -1);
      if (ids.length === 0) throw new Error("usage: orbit mv <id...> <folder>");
      const r = await (await client()).move(ids, folder);
      console.log(
        `moved ${r.runs.length} run(s)${r.jobs.length ? ` and ${r.jobs.length} job(s)` : ""} to ${folder || "(no folder)"}`,
      );
    });

  program
    .command("folders")
    .description("list folders with their runs, jobs and size (subfolders included)")
    .option("--json", "print JSON")
    .action(async (o: { json?: boolean }) => {
      const fs = await (await client()).folders();
      print(o.json, fs, () => formatFolders(fs));
    });

  program
    .command("export")
    .description("copy a folder's runs (files and records) and jobs into a new directory")
    .argument("<folder>")
    .argument("<dest>")
    .option("--json", "print JSON")
    .action(async (folder: string, dest: string, o: { json?: boolean }) => {
      const r = await (await client()).exportFolder(
        folder.replace(/\/+$/, ""),
        resolveCliPath(dest),
      );
      print(o.json, r, () =>
        [
          `exported ${r.runs} run(s) and ${r.jobs} job(s), ${fmtBytes(r.bytes)}, to ${r.dest}`,
          ...r.skipped.map((x) => `skipped ${x}`),
        ].join("\n"),
      );
    });

  registerConfig(program, resolvePaths);

  program
    .command("show")
    .description("show a run with its latest metrics")
    .argument("<id>")
    .option("--json", "print JSON")
    .action(async (id: string, o: { json?: boolean }) => {
      const c = await client();
      const [run, metrics] = await Promise.all([c.get(id), c.metrics(id)]);
      print(o.json, { run, metrics: metrics.summary, metricsRead: metricsReadInfo(metrics) }, () =>
        formatRun(run, metrics.summary, metrics),
      );
    });

  program
    .command("samples <run>")
    .description("print this Run's resource history as JSON")
    .action(async (run: string) => {
      await printSamples(await client(), run);
    });

  program
    .command("logs")
    .description("print run logs")
    .argument("<id>")
    .option("-f, --follow", "keep printing until logs are fully collected")
    .option("--tail <bytes>", "start this many bytes before the end", num)
    .action(async (id: string, o: { follow?: boolean; tail?: number }) => {
      if (o.tail !== undefined && (!Number.isSafeInteger(o.tail) || o.tail <= 0))
        throw new Error("--tail must be a positive integer");
      await streamLogs(await client(), id, { follow: o.follow, tail: o.tail });
    });

  program
    .command("wait")
    .description("wait for runs to finish; exits 1 if any did not succeed")
    .argument("[ids...]")
    .option("-g, --group <group>", "wait for every run in this group")
    .option("--json", "print JSON")
    .action(async (ids: string[], o: { group?: string; json?: boolean }) => {
      const finished = o.group && !o.json ? new Map<string, WaitSummary>() : undefined;
      const { client: c, targets } = await runTargets(client, ids, o.group, finished);
      await waitAll(c, targets, Boolean(o.json), false, finished);
    });

  program
    .command("cancel")
    .description("cancel queued or running runs")
    .argument("<ids...>")
    .action(async (ids: string[]) => {
      const c = await client();
      for (const id of ids) {
        const r = await c.cancel(id);
        const stopping = cancellationStatus(r);
        console.log(`${r.id}  ${r.state}${stopping ? `  ${stopping}` : ""}`);
        const size = r.spec.tags.execution_batch && r.spec.tags.batch_size;
        if (Number(size) > 1 && (stopping || r.state === "cancelled"))
          console.log(
            `Cancellation covers unfinished work in this ${size}-episode batch. Completed episodes are still verified.`,
          );
      }
    });

  // POST /runs/delete checks all selected runs before removing any of them.
  const maxDeletion = 5_000;
  program
    .command("rm")
    .description(
      "permanently delete finished runs (records, logs, outputs); asks you to type the id or group",
    )
    .argument("[ids...]")
    .option(
      "-g, --group <group>",
      `every run of this group (up to ${maxDeletion} runs per deletion)`,
    )
    .option("-y, --yes", "skip the typed confirmation (required without a terminal)")
    .option("--json", "print JSON")
    .action(async (ids: string[], o: { group?: string; yes?: boolean; json?: boolean }) => {
      const { client: c, targets } = await runTargets(client, ids, o.group);
      if (targets.length > maxDeletion)
        throw new Error(
          `Selected ${targets.length} runs. Choose at most ${maxDeletion} run IDs. Nothing deleted.`,
        );
      const expected =
        o.group && ids.length === 0
          ? o.group
          : targets.length === 1
            ? (targets[0] as string)
            : `delete ${targets.length} runs`;
      const scope = o.group
        ? ids.length
          ? ` from the supplied IDs and group ${o.group}`
          : ` of group ${o.group}`
        : "";
      await confirmTyped(`delete ${targets.length} run(s)${scope}`, expected, o.yes);
      const r = await c.deleteRuns(targets);
      print(o.json, r, () =>
        [
          `deleted ${r.deleted.length} run(s)`,
          ...r.leftovers.map((d) => `could not fully remove ${d}`),
        ].join("\n"),
      );
    });

  program
    .command("note")
    .description(
      "attach an analysis note to a run (text, or - for stdin); replaces the previous note",
    )
    .argument("<id>")
    .argument("<text>")
    .option("--if-current <previous>", "save only if the current note matches this text exactly")
    .action(async (id: string, text: string, options: { ifCurrent?: string }) => {
      const expected = RunNoteText.optional().parse(options.ifCurrent);
      const note = RunNoteText.parse(
        text === "-" ? (await readBuffer(process.stdin)).toString("utf8") : text,
      );
      await (await client()).note(id, note, expected);
      console.log(`noted ${id}`);
    });

  program
    .command("resources")
    .alias("ledger")
    .description(
      "show GPUs, devices, CPU, memory, disk space, leases and queues on this node and its workers",
    )
    .option("--json", "print JSON")
    .option("--sample <seconds>", "stream compact local resource samples as JSONL", num)
    .option("--count <n>", "stop after n samples (default: until interrupted)", integer)
    .action(async (o: { json?: boolean; sample?: number; count?: number }) => {
      if (o.sample !== undefined) return sampleResources(client, o.sample, o.count);
      if (o.count !== undefined) throw new Error("--count requires --sample");
      const l = await (await client()).ledger();
      print(o.json, l, () => formatLedger(l));
    });

  program
    .command("doctor")
    .description(
      "start the daemon if needed and check home and data storage, Docker, nvidia-smi, Git, Node and Agent CLIs",
    )
    .option("--json", "print JSON")
    .action(async (o: { json?: boolean }) => {
      const r = await (await client()).doctor();
      print(o.json, r, () => formatDoctor(r));
      if (!r.ok) process.exitCode = 1;
    });

  program
    .command("reconcile")
    .description(
      "remove Docker leftovers of finished runs and release leaked leases now (the daemon also does it every 10 min)",
    )
    .option("--json", "print JSON")
    .action(async (o: { json?: boolean }) => {
      const r = await (await client()).reconcile();
      print(o.json, r, () =>
        r.skipped
          ? "docker did not answer; nothing was decided"
          : [
              `removed ${r.removed.length} leftover(s), released ${r.released.length} lease(s)`,
              ...r.removed.map((x) => `  - ${x}`),
              ...r.failed.map((x) => `  ! failed: ${x}`),
            ].join("\n"),
      );
      if (r.failed.length || r.skipped) process.exitCode = 1;
    });

  registerAgent(program, client, print);
  registerPull(program, client, print);
  registerAuth(program, client, print);
  registerNotify(program, client, print);
  registerFeishu(program, client, print);
  registerBench(program, client, print);
  registerCluster(program, client, print);
  registerPlugin(program);

  program
    .command("web [id]")
    .description("print the local Web UI login URL (optionally deep-linked to a run)")
    .addOption(new Option("--open", "open it in the default browser"))
    .action(async (id: string | undefined, o: { open?: boolean }) => {
      const c = await client();
      const next = id ? `&next=${encodeURIComponent(`/runs/${id}`)}` : "";
      console.log(`${c.info.url}/login?token=${c.info.token}${next}`);
      if (o.open) {
        const { code } = await c.loginCode();
        const url = `${c.info.url}/login?code=${code}${next}`;
        await openBrowser(url);
      }
    });

  return program;
}
