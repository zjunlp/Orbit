import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Command } from "commander";
import type { OrbitClient } from "../client/index.ts";
import { RunSpec, type RunSpecInput } from "../contracts/index.ts";
import { detectAgent } from "./agent.ts";
import { formatDoctor } from "./format.ts";
import { harnessgradChecks } from "./harnessgrad-check.ts";
import { collect, kv, num } from "./options.ts";
import { preflight, waitAll } from "./run.ts";

export function harnessgradAsset(name: string): string {
  const paths = [
    join(import.meta.dirname, "../../assets/harnessgrad", name),
    join(import.meta.dirname, "assets/harnessgrad", name),
  ];
  const path = paths.find(existsSync);
  if (!path) throw new Error("HarnessGrad runner asset is missing; rebuild or reinstall Orbit");
  return path;
}

export function harnessgradRunner(): string {
  return readFileSync(harnessgradAsset("runner.py"), "utf8");
}

export function harnessgradSpec(
  spec: RunSpecInput,
  args: string[],
  python: string,
  runner: string,
): RunSpecInput {
  if (!spec.project || spec.snapshot === false)
    throw new Error("HarnessGrad needs a project checkout with snapshot enabled");
  return RunSpec.parse({
    ...spec,
    backend: "process",
    command: [python, "-u", "-c", runner, ...args],
    passEnv: [...new Set([...(spec.passEnv ?? []), "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"])],
    tags: { ...spec.tags, integration: "harnessgrad" },
  });
}

interface Options {
  project: string;
  python?: string;
  name?: string;
  group?: string;
  folder?: string;
  gpus: number;
  cpus: number;
  mem: number;
  timeout: number;
  env: string[];
  passEnv: string[];
  json?: boolean;
  wait?: boolean;
  check?: boolean;
  plan?: boolean;
}

export function registerHarnessgrad(program: Command, client: () => Promise<OrbitClient>): void {
  program
    .command("harnessgrad")
    .description(
      "run native HarnessGrad through Orbit: [Orbit options] -- [harnessgrad run options]",
    )
    .argument("[args...]")
    .passThroughOptions()
    .option("--project <dir>", "HarnessGrad checkout root", ".")
    .option(
      "--python <executable>",
      "prepared Python 3.12+ (default: active venv, python3.12, then python3)",
    )
    .option("-n, --name <name>", "run name")
    .option("-g, --group <group>", "experiment group")
    .option("-f, --folder <path>", "logical folder")
    .option("--gpus <n>", "GPU lease for this experiment", num, 0)
    .option("--cpus <n>", "CPU reservation shared across native task slots", num, 2)
    .option("--mem <GB>", "memory reservation shared across native task slots", num, 4)
    .option("--timeout <min>", "experiment execution deadline", num, 60)
    .option("-e, --env <KEY=VALUE>", "nonsecret configuration (stored)", collect, [])
    .option(
      "--pass-env <VAR>",
      "copy from the daemon environment without storing the value",
      collect,
      [],
    )
    .option("--check", "check local Python/native arguments and Orbit admission without submitting")
    .option("--plan", "print RunSpec for orbit submit without contacting the daemon")
    .option("-w, --wait", "wait for execution and cleanup")
    .option("--json", "print JSON")
    .action(async (args: string[], o: Options) => {
      const runner = harnessgradRunner();
      const spec = harnessgradSpec(
        {
          project: resolve(o.project),
          name: o.name ?? "HarnessGrad experiment",
          group: o.group,
          command: [o.python ?? "python3"],
          resources: { gpus: o.gpus, cpus: o.cpus, memGB: o.mem },
          timeoutMin: o.timeout,
          env: kv(o.env, "--env"),
          passEnv: o.passEnv,
          agent: detectAgent(),
        },
        args,
        o.python ?? "python3",
        runner,
      );
      if (o.plan) return console.log(JSON.stringify(spec, null, 2));
      const setup = await harnessgradChecks(spec, args, runner, o.python);
      if (setup.help !== undefined) return console.log(setup.help.trimEnd());
      if (setup.checks.some((check) => !check.ok)) {
        const report = { ok: false, checks: setup.checks };
        if (o.check) console.log(o.json ? JSON.stringify(report, null, 2) : formatDoctor(report));
        else console.error(formatDoctor(report));
        process.exitCode = 1;
        return;
      }
      spec.command[0] = setup.python;
      const c = await client();
      if (!(await preflight(c, spec, o, setup.checks))) return;
      const run = await c.submit(spec, o.folder);
      if (o.wait) {
        console.error(`submitted ${run.id}; waiting for execution and cleanup`);
        return waitAll(c, [run.id], Boolean(o.json), true);
      }
      console.log(o.json ? JSON.stringify(run, null, 2) : `${run.id}  ${run.state}`);
    });
}
