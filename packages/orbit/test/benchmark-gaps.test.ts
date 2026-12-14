import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, expect, it } from "vitest";
import { officialSolve } from "../src/bench/adapters/harbor/official-runtime.ts";
import { findHarborTasks } from "../src/bench/adapters/harbor/task.ts";
import { toRunSpec } from "../src/bench/run-spec.ts";
import {
  AdapterSpecResponse,
  AdapterTasksResponse,
  RunSpec,
  ScoreResult,
} from "../src/contracts/index.ts";
import { runCommand } from "../src/executor/container/phases.ts";

const root = mkdtempSync(join(tmpdir(), "orbit-gap-fixtures-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const write = (path: string, content: string) => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content);
};

it.each(["automationbench", "chartography"])("validates %s against the real protocol", (name) => {
  const dir = fileURLToPath(new URL(`../../../examples/bench-adapters/${name}/`, import.meta.url));
  const raw = execFileSync(
    "python3",
    [
      "-B",
      "-c",
      `
import json, sys
sys.path.insert(0, sys.argv[1])
import adapter
from test_adapter import AdapterTest
fixture = AdapterTest()
fixture.setUp()
try:
    fixture.evidence()
    print(json.dumps({"tasks": adapter.tasks(fixture.req), "solve": adapter.plan(fixture.req, "solve"),
                      "verify": adapter.plan(fixture.req, "verify"), "score": adapter.score(fixture.req)}))
finally:
    fixture.doCleanups()
`,
      dir,
    ],
    { encoding: "utf8" },
  );
  const reply = JSON.parse(raw);
  expect(AdapterTasksResponse.parse(reply.tasks).tasks).toHaveLength(1);
  for (const phase of ["solve", "verify"])
    expect(RunSpec.parse(AdapterSpecResponse.parse(reply[phase]).spec).resources.gpus).toBe(0);
  expect(ScoreResult.parse(reply.score).invalid).toBe(false);
});

it("leaves command users and artifact filters in the task passed to Harbor", () => {
  const tasks = join(root, "harbor");
  write(
    join(tasks, "one/task.toml"),
    `schema_version = "1.3"
[[artifacts]]
source = "/app"
exclude = ["**/.git/**", "**/*.o", "./tests", "cache"]
[agent]
user = "agent"
[environment]
docker_image = "example:fixture"
[verifier]
environment_mode = "separate"
[verifier.environment]
docker_image = "example:verifier-fixture"
`,
  );
  write(join(tasks, "one/instruction.md"), "Explicit test fixture");
  const task = findHarborTasks(tasks)[0];
  if (!task) throw new Error("missing fixture");
  expect(task.supported).toBe(true);
  const staging = join(root, "staging");
  const { spec } = officialSolve(
    task,
    { trial: { id: "test", method: { agent: "empty" }, staging } } as never,
    { harborPython: "/fixture/python" },
  );
  expect(spec.backend).toBe("process");
  expect(spec.commandUser).toBeUndefined();
  expect(spec.after).toBeUndefined();
  expect(JSON.parse(readFileSync(join(staging, "harbor-trial.json"), "utf8")).taskPath).toBe(
    join(tasks, "one"),
  );
});

it("limits command users to supported Docker runs and keeps the later phase outside the user switch", () => {
  const spec = { image: "fixture", command: ["true"], root: true, commandUser: "agent" };
  for (const change of [
    { root: false },
    { project: "/code" },
    { checkpoint: {} },
    { commandUser: "agent;id" },
    { backend: "process", image: undefined },
  ])
    expect(RunSpec.safeParse({ ...spec, ...change }).success).toBe(false);
  const command = runCommand(
    RunSpec.parse({ ...spec, after: { command: ["true"], timeoutMin: 1 } }),
  );
  expect(command.slice(0, 2)).toEqual(["/bin/sh", "/orbit/phases/run.sh"]);
  expect(command).toContain("agent");
});

it("lets explicit pass-through credentials override defaults only in their intended phase", () => {
  const benchmark = {
    name: "fixture",
    adapter: "harbor",
    path: root,
    config: {},
    env: {},
    passEnv: ["GRADER_KEY"],
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  };
  const method = {
    name: "fixture",
    agent: "external",
    entrypoint: "fixture",
    passEnv: ["MODEL_KEY"],
  };
  const spec = {
    image: "fixture",
    command: ["true"],
    env: { MODEL_KEY: "", KEEP: "main" },
    after: { command: ["true"], timeoutMin: 1, env: { GRADER_KEY: "", KEEP: "after" } },
  };
  const solve = toRunSpec(spec, method, benchmark, "solve", () => {
    throw new Error("This external-method fixture must not request a CLI Agent");
  });
  expect(solve.env).toEqual({ KEEP: "main" });
  expect(solve.passEnv).toEqual(["MODEL_KEY"]);
  expect(solve.after?.env).toEqual({ KEEP: "after" });
  expect(solve.after?.passEnv).toEqual(["GRADER_KEY"]);
  const verify = toRunSpec(
    { image: "fixture", command: ["true"], env: { GRADER_KEY: "", KEEP: "verify" } },
    method,
    benchmark,
    "verify",
    () => {
      throw new Error("This external-method fixture must not request a CLI Agent");
    },
  );
  expect(verify.env).toEqual({ KEEP: "verify" });
  expect(verify.passEnv).toEqual(["GRADER_KEY"]);
  expect(spec.after.env).toEqual({ GRADER_KEY: "", KEEP: "after" });
});
