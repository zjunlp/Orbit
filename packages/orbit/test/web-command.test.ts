// Real sh/bash and CLI RunSpec parsing with an explicit capture command; no daemon or Docker.
import { spawnSync } from "node:child_process";
import { Readable } from "node:stream";
import { expect, it } from "vitest";
import { cliCommand, launchJson, shellQuote } from "../../web/src/lib/format.ts";
import { conversationRun } from "../../web/test/fixtures/conversation.ts";
import { readRunSpec } from "../src/cli/submission.ts";
import { Run, RunSpec } from "../src/contracts/index.ts";

function readCommand(command: string, shell = "/bin/sh") {
  const parser = new URL("../src/cli/submission.ts", import.meta.url).href;
  const capture = shellQuote([
    process.execPath,
    "--input-type=module",
    "-e",
    `const { readRunSpec } = await import(${JSON.stringify(parser)});
     const { readFileSync } = await import("node:fs");
     const { Readable } = await import("node:stream");
     const input = readFileSync(0, "utf8");
     const spec = await readRunSpec("-", Readable.from([Buffer.from(input)]));
     process.stdout.write(JSON.stringify({args:process.argv.slice(1),input,spec}));`,
  ]);
  const child = spawnSync(shell, [], {
    input: `orbit() { ${capture} "$@"; }\n${command}\n`,
    encoding: "utf8",
    timeout: 15_000,
    maxBuffer: 4 * 1024 * 1024,
  });
  if (child.error) throw child.error;
  expect(child.status, child.stderr).toBe(0);
  return JSON.parse(child.stdout) as { args: string[]; input: string; spec: RunSpec };
}

it.each(["/bin/sh", "/bin/bash"])(
  "preserves service GPU requests and every stored execution field through %s and the real submit parser",
  (shell) => {
    const run = conversationRun("export-fixture");
    run.folder = "research/two words ' $(printf WRONG)";
    run.spec = RunSpec.parse({
      image: "synthetic",
      command: ["sh", "-c", "printf '%s' '$HOME {a,b}'\nORBIT_RUN_SPEC\n$(printf WRONG)"],
      resources: { gpus: 1, gpuReservationGB: 3.25, gpuModels: ["RTX"], cpus: 2, memGB: 4 },
      devices: [{ class: "kvm", count: 1 }],
      priority: 8,
      workdir: "/task",
      params: { seed: "1" },
      services: [
        {
          name: "policy",
          image: "synthetic",
          gpusOf: "main",
          gpuReservationGB: 2,
          cpus: 1,
          memGB: 2,
        },
      ],
      hooks: [{ service: "policy", command: "echo evidence" }],
      collect: ["/evidence"],
      shmGB: 2,
      pidsLimit: 512,
      passEnv: ["TEST_MODEL_KEY"],
      env: { LITERAL: "two words ' $HOME `printf WRONG` 中文" },
    });
    const result = readCommand(cliCommand(run), shell);
    expect(result.args).toEqual(["submit", "-", "--folder", run.folder]);
    expect(result.spec).toEqual(run.spec);
  },
);

it("retains native process execution instead of constructing an image-less Docker command", () => {
  const run = conversationRun("native");
  run.spec = RunSpec.parse({
    backend: "process",
    project: "/prepared/project",
    cwd: "/prepared/runtime",
    command: ["/prepared/python", "-c", "print('native')"],
    resources: { cpus: 1, memGB: 0.5 },
    network: false,
  });
  const result = readCommand(cliCommand(run));
  expect(result.args).toEqual(["submit", "-"]);
  expect(result.spec).toEqual(run.spec);
});

it("exports historical Warm settings for inspection and refuses to resubmit them", async () => {
  const run = conversationRun("historical-warm");
  run.spec = {
    ...RunSpec.parse({ image: "synthetic", command: ["true"], timeoutMin: 120 }),
    warm: { idleTimeoutMin: 0.25, initialStepTimeoutMin: 0.02, maxSteps: 5 },
  };
  run.submission = { requestId: crypto.randomUUID(), payloadDigest: `sha256:${"a".repeat(64)}` };
  const json = launchJson(run);
  expect(JSON.parse(json)).toEqual(run.spec);
  expect(JSON.parse(json)).not.toHaveProperty("submission");
  expect(JSON.parse(json)).not.toHaveProperty("id");
  await expect(readRunSpec("-", Readable.from([Buffer.from(json)]))).rejects.toThrow(
    "Warm workflow has been retired",
  );
});

it("checks the complete configuration without starting a Run", () => {
  const run = conversationRun("check");
  run.folder = "research/control";
  const result = readCommand(cliCommand(run, true));
  expect(result.args).toEqual(["submit", "-", "--folder", run.folder, "--check"]);
  expect(result.spec).toEqual(run.spec);
});

it("retains saved configuration, dataset mounts and credential names", () => {
  const run = Run.parse({
    ...conversationRun("copy-run"),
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
      tags: { iteration: "one", purpose: "copy command" },
    },
  });
  const result = readCommand(cliCommand(run));
  expect(result.args).toEqual(["submit", "-", "--folder", run.folder]);
  expect(result.spec).toEqual(run.spec);
});

it.each([
  { mode: "rw" as const, checkpoint: undefined },
  { mode: "ro" as const, checkpoint: { maxSizeGB: 2.5 } },
])(
  "keeps ordinary run project, build and arguments with a $mode mount and optional checkpoint",
  ({ mode, checkpoint }) => {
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
    const result = readCommand(cliCommand(run));
    expect(result.args).toEqual(["submit", "-"]);
    expect(result.spec).toEqual(run.spec);
  },
);
