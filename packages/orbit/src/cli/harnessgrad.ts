import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Command } from "commander";
import type { OrbitClient } from "../client/index.ts";
import { RunSpec, type RunSpecInput } from "../contracts/index.ts";
import { detectAgent } from "./agent.ts";
import { collect, kv, num } from "./options.ts";
import { preflight, waitAll } from "./run.ts";

export function harnessgradRunner(): string {
  const paths = [
    join(import.meta.dirname, "../../assets/harnessgrad/runner.py"),
    join(import.meta.dirname, "assets/harnessgrad/runner.py"),
  ];
  const path = paths.find(existsSync);
  if (!path) throw new Error("HarnessGrad runner asset is missing; rebuild or reinstall Orbit");
  return readFileSync(path, "utf8");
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
  python: string;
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
      "prepared Python 3.12+ outside the checkout and /tmp",
      "python3",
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
    .option("--check", "Orbit preflight only; use -- --check-only for native readiness")
    .option("--plan", "print RunSpec for orbit submit without contacting the daemon")
    .option("-w, --wait", "wait for execution and cleanup")
    .option("--json", "print JSON")
    .action(async (args: string[], o: Options) => {
      const spec = harnessgradSpec(
        {
          project: resolve(o.project),
          name: o.name ?? "HarnessGrad experiment",
          group: o.group,
          command: [o.python],
          resources: { gpus: o.gpus, cpus: o.cpus, memGB: o.mem },
          timeoutMin: o.timeout,
          env: kv(o.env, "--env"),
          passEnv: o.passEnv,
          agent: detectAgent(),
        },
        args,
        o.python,
        harnessgradRunner(),
      );
      if (o.plan) return console.log(JSON.stringify(spec, null, 2));
      const c = await client();
      if (!(await preflight(c, spec, o))) return;
      const run = await c.submit(spec, o.folder);
      if (o.wait) return waitAll(c, [run.id], Boolean(o.json), true);
      console.log(o.json ? JSON.stringify(run, null, 2) : `${run.id}  ${run.state}`);
    });
}
