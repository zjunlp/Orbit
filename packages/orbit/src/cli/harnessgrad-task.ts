import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Command } from "commander";
import type { OrbitClient } from "../client/index.ts";
import {
  fitRunName,
  HarnessgradTaskRequest,
  RunSpec,
  RunSubmissionRequestId,
} from "../contracts/index.ts";
import { formatDoctor } from "./format.ts";
import { harnessgradChecks } from "./harnessgrad-check.ts";
import { collect, kv, num } from "./options.ts";
import { preflight, waitAll } from "./run.ts";
import { readBounded } from "./task-file.ts";

const MAX_REQUEST_BYTES = 512 * 1024;

function harnessgradAsset(name: string): string {
  const paths = [
    join(import.meta.dirname, "../../assets/harnessgrad", name),
    join(import.meta.dirname, "assets/harnessgrad", name),
  ];
  const path = paths.find(existsSync);
  if (!path) throw new Error("HarnessGrad task asset is missing; rebuild or reinstall Orbit");
  return path;
}

export async function readHarnessgradTask(
  file: string,
  input: AsyncIterable<Buffer> = process.stdin,
) {
  let bytes: Buffer;
  if (file !== "-") bytes = readBounded(file, MAX_REQUEST_BYTES);
  else {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of input) {
      size += chunk.length;
      if (size > MAX_REQUEST_BYTES) throw new Error("native task request exceeds 512 KiB");
      chunks.push(chunk);
    }
    bytes = Buffer.concat(chunks);
  }
  return HarnessgradTaskRequest.parse(
    JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
  );
}

export function taskArguments(request: HarnessgradTaskRequest) {
  const bytes = Buffer.from(JSON.stringify(request));
  if (bytes.length > MAX_REQUEST_BYTES) throw new Error("native task request exceeds 512 KiB");
  return {
    chunks: bytes.toString("base64").match(/.{1,60000}/g) ?? [],
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

interface Options {
  project: string;
  python?: string;
  cpus: number;
  mem: number;
  gpus: number;
  timeout: number;
  name?: string;
  group?: string;
  folder?: string;
  requestId?: string;
  env: string[];
  passEnv: string[];
  check?: boolean;
  wait?: boolean;
  json?: boolean;
  plan?: boolean;
  sdkPath?: boolean;
}

export function registerHarnessgradTask(
  program: Command,
  client: () => Promise<OrbitClient>,
): void {
  program
    .command("harnessgrad-task")
    .description("launch one native HarnessGrad task/trial; the caller owns the RSI loop")
    .argument("[request]", "orbit.harnessgrad-task/1 JSON file; - reads stdin")
    .option("--sdk-path", "print the packaged Python trial_executor module directory")
    .option("--project <dir>", "HarnessGrad checkout root", ".")
    .option("--python <executable>", "prepared Python 3.12+ (defaults to the active venv)")
    .option("--cpus <n>", "CPU reservation for this task", num, 2)
    .option("--mem <GiB>", "memory reservation for this task", num, 4)
    .option("--gpus <n>", "GPU reservation for this task", num, 0)
    .option("--timeout <min>", "task execution deadline including native verification", num, 60)
    .option("-n, --name <name>", "run name")
    .option("-g, --group <group>", "experiment group")
    .option("-f, --folder <path>", "logical folder")
    .option(
      "--request-id <uuid>",
      "recoverable submission identity; reuse only with identical inputs",
    )
    .option("-e, --env <KEY=VALUE>", "nonsecret runtime configuration", collect, [])
    .option(
      "--pass-env <NAME>",
      "read a credential/configuration from the daemon environment",
      collect,
      [],
    )
    .option("--check", "validate native task and Orbit admission without submitting")
    .option("--plan", "validate and print the task RunSpec without contacting a daemon")
    .option("-w, --wait", "wait for this task and cleanup")
    .option("--json", "print JSON")
    .action(async (file: string | undefined, o: Options) => {
      if (o.sdkPath) return console.log(dirname(harnessgradAsset("orbit_harnessgrad.py")));
      if (!file) throw new Error("provide a task request file or - for stdin");
      const requestId =
        o.requestId === undefined ? undefined : RunSubmissionRequestId.parse(o.requestId);
      let request = await readHarnessgradTask(file);
      const runner = readFileSync(harnessgradAsset("orbit_harnessgrad_task.py"), "utf8");
      const spec = RunSpec.parse({
        backend: "process",
        project: resolve(o.project),
        command: [o.python ?? "python3"],
        name:
          o.name ??
          fitRunName(
            `HG ${request.context.experiment} r${request.context.round} ${request.task.task_id}`,
          ),
        group: o.group ?? request.context.experiment,
        resources: { cpus: o.cpus, memGB: o.mem, gpus: o.gpus },
        timeoutMin: o.timeout,
        env: kv(o.env, "--env"),
        passEnv: [...new Set([...o.passEnv, "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"])],
      });
      const setup = await harnessgradChecks(spec, taskArguments(request).chunks, runner, o.python);
      if (setup.checks.some((check) => !check.ok)) {
        const report = { ok: false, checks: setup.checks };
        if (o.check) console.log(o.json ? JSON.stringify(report, null, 2) : formatDoctor(report));
        else console.error(formatDoctor(report));
        process.exitCode = 1;
        return;
      }
      request = HarnessgradTaskRequest.parse(setup.details?.request);
      const encoded = taskArguments(request);
      spec.command = [setup.python, "-u", "-B", "-c", runner, ...encoded.chunks];
      spec.tags = {
        integration: "harnessgrad-task",
        "hg.experiment": request.context.experiment,
        "hg.round": String(request.context.round),
        "hg.task": request.task.task_id,
        "hg.request_sha256": encoded.sha256,
        "hg.harness_sha256": request.expected_harness_sha256 as string,
      };
      if (o.plan) return console.log(JSON.stringify(spec, null, 2));
      const c = await client();
      if (!(await preflight(c, spec, o, setup.checks))) return;
      const run = await c.submit(requestId ? { requestId, spec } : spec, o.folder);
      if (o.wait) {
        console.error(`submitted task ${run.id}; waiting for execution and cleanup`);
        return waitAll(c, [run.id], Boolean(o.json), true);
      }
      console.log(o.json ? JSON.stringify(run, null, 2) : `${run.id}  ${run.state}`);
    });
}
