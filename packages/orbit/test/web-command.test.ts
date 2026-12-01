// Actual CLI parsing with a synthetic client; no daemon, Docker or Agent execution.
import { execFileSync } from "node:child_process";
import { Command } from "commander";
import { expect, it, vi } from "vitest";
import { cliCommand } from "../../web/src/lib/format.ts";
import { conversationRun } from "../../web/test/fixtures/conversation.ts";
import { addRunOptions, buildSpec, type RunOpts } from "../src/cli/run.ts";
import { registerWarm } from "../src/cli/warm.ts";
import type { OrbitClient } from "../src/client/index.ts";
import { Run, RunSpec } from "../src/contracts/index.ts";

function argv(run: Run): string[] {
  // Only tokenize known fixture text; the generated orbit command is never executed.
  const text = execFileSync("sh", ["-c", `set -- ${cliCommand(run)}\nprintf '%s\\0' "$@"`], {
    encoding: "utf8",
  });
  const words = text.split("\0").slice(0, -1);
  expect(words[0]).toBe("orbit");
  return words.slice(1);
}

it("copies a reusable environment through the actual warm CLI with all three bounds and common flags", async () => {
  const run = Run.parse({
    ...conversationRun("copy-warm"),
    folder: "copy-check/environment",
    spec: {
      command: ["python3", "-c", "print('synthetic fixture')", "a b", "$(printf harmless)"],
      name: "Candidate's workspace",
      group: "copy-check",
      image: "synthetic-image",
      resources: {
        gpus: 1,
        gpuMemGB: 8,
        gpuIds: ["GPU-synthetic"],
        cpus: 3,
        memGB: 6,
        node: "local",
      },
      mounts: [
        { source: "/synthetic/data with spaces", target: "/data/training", mode: "ro" },
        { dataset: "shared", target: "/datasets/shared", mode: "ro" },
      ],
      env: { NOTE: "it's a literal $(printf harmless)" },
      passEnv: ["FIXTURE_ACCESS_TOKEN", "FIXTURE_SECOND"],
      network: false,
      auth: "fixture",
      snapshot: false,
      root: true,
      trajectory: { format: "atif", path: "trajectory.json" },
      timeoutMin: 95,
      warm: { idleTimeoutMin: 11, initialStepTimeoutMin: 7, maxSteps: 9 },
      tags: { iteration: "one", purpose: "copy command" },
    },
  });
  const check = vi.fn().mockResolvedValue({ ok: true, checks: [] });
  const submit = vi.fn().mockResolvedValue(run);
  const program = new Command().exitOverride();
  registerWarm(program, async () => ({ check, submit }) as unknown as OrbitClient, vi.fn());
  await program.parseAsync(argv(run), { from: "user" });
  expect(check).toHaveBeenCalledTimes(1);
  expect(submit).toHaveBeenCalledTimes(1);
  expect(submit.mock.calls[0]?.[1]).toBe(run.folder);
  const spec = RunSpec.parse(submit.mock.calls[0]?.[0]);
  expect(spec.warm).toEqual(run.spec.warm);
  expect(spec.timeoutMin).toBe(95);
  expect(spec).toMatchObject({
    command: run.spec.command,
    name: run.spec.name,
    group: run.spec.group,
    image: run.spec.image,
    resources: run.spec.resources,
    mounts: run.spec.mounts,
    env: run.spec.env,
    passEnv: run.spec.passEnv,
    network: false,
    auth: "fixture",
    snapshot: false,
    root: true,
    trajectory: run.spec.trajectory,
    tags: run.spec.tags,
  });
  expect(spec.project).toBeUndefined();
});

it.each([
  { mode: "rw" as const, checkpoint: undefined },
  { mode: "ro" as const, checkpoint: { maxSizeGB: 2.5 } },
])(
  "keeps ordinary run project, build and arguments with a $mode mount and optional checkpoint",
  async ({ mode, checkpoint }) => {
    const run = Run.parse({
      ...conversationRun("copy-run"),
      spec: {
        command: ["sh", "-c", "printf '%s' '--initial-timeout 99'", "--check"],
        project: "/synthetic/project with spaces",
        dockerfile: "/synthetic/build/Dockerfile",
        resources: { gpus: 0, cpus: 2, memGB: 4 },
        hostNetwork: true,
        timeoutMin: 30,
        checkpoint,
        mounts: [{ source: "/synthetic/results", target: "/results", mode }],
      },
    });
    let parsed: RunSpec | undefined;
    const program = new Command().exitOverride();
    addRunOptions(program.command("run").argument("<command...>")).action(
      async (command: string[], options: RunOpts) => {
        parsed = RunSpec.parse(await buildSpec(options, command));
      },
    );
    await program.parseAsync(argv(run), { from: "user" });
    expect(parsed).toBeDefined();
    expect(parsed?.warm).toBeUndefined();
    expect(parsed?.checkpoint).toEqual(checkpoint);
    expect(parsed).toMatchObject({
      command: run.spec.command,
      project: run.spec.project,
      dockerfile: run.spec.dockerfile,
      mounts: run.spec.mounts,
      resources: run.spec.resources,
      hostNetwork: true,
      timeoutMin: 30,
    });
  },
);
