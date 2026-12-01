import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { handle } from "../src/bench/adapter.ts";
import { scenarioAdapter } from "../src/bench/scenario-adapter.ts";
import { SCENARIO_RUNTIME } from "../src/bench/scenario-runtime.ts";
import {
  createScenario,
  previewScenario,
  readScenario,
  registeredScenarioDraft,
  scenarioCalibration,
} from "../src/bench/scenarios.ts";
import { scenarioInput } from "../src/cli/scenarios.ts";
import {
  AdapterRequest,
  AdapterSpecResponse,
  AdapterTasksResponse,
  type BenchJobDetail,
  Benchmark,
  BenchmarkInput,
  ScoreResult,
} from "../src/contracts/index.ts";
import { ScenarioDraft } from "../src/contracts/scenarios.ts";

let root: string;
const image = `sha256:${"a".repeat(64)}`;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "orbit-scenario-test-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
const paths = () => ({ home: join(root, "home"), data: join(root, "data") });
const example = () =>
  ScenarioDraft.parse({
    version: 1,
    title: "Join and reconcile records",
    image: "python:3.12-slim",
    tasks: [
      {
        id: "reconcile",
        title: "Reconcile updates",
        instruction: "Use input.json and save the latest record in result.json",
        inputs: [
          {
            path: "input.json",
            content:
              '[{"id":"x","revision":1,"active":true},{"id":"x","revision":2,"active":false}]',
          },
        ],
        expected: [{ path: "result.json", format: "json", content: '{"id":"x","active":false}' }],
      },
    ],
    provenance: { kind: "authored", note: "Explicit development fixture" },
  });
async function create(draft = example()) {
  const preview = previewScenario({ draft });
  return createScenario(
    paths(),
    {
      name: "fixture",
      directory: join(root, "scenario"),
      draft: preview.draft,
      expectedDigest: preview.digest,
    },
    async () => image,
  );
}

it("generates reproducible tasks and changes their content with the generation seed", () => {
  const input = {
    template: { kind: "data-processing", difficulty: "aggregate", tasks: 4, rows: 20, seed: 12 },
  };
  const a = previewScenario(input);
  expect(previewScenario(input)).toEqual(a);
  const b = previewScenario({ template: { ...input.template, seed: 13 } });
  expect(b.digest).not.toBe(a.digest);
  expect(a.taskCount).toBe(4);
  expect(a.draft.tasks[0]?.instruction).toContain("before filtering");
  expect(
    a.draft.tasks.every(
      (task) =>
        Object.keys(JSON.parse(task.expected[0]?.content ?? "")).join() === "north,south,west",
    ),
  ).toBe(true);
});

it("accepts CLI-authored definitions and exported preview envelopes without executing their contents", () => {
  const draft = example();
  draft.description = "中文输入与多行说明\nNo host commands are allowed.";
  const file = join(root, "draft.json");
  writeFileSync(file, JSON.stringify(draft));
  expect(scenarioInput(file, {})).toEqual({ draft });
  writeFileSync(file, JSON.stringify(previewScenario({ draft }), null, 2));
  expect(scenarioInput(file, {})).toEqual({ draft });
  writeFileSync(file, JSON.stringify({ ...draft, command: ["echo", "not allowed"] }));
  expect(() => scenarioInput(file, {})).toThrow();
});

it("rejects unsafe paths, duplicate identities, malformed references and UTF-8 overflow", () => {
  for (const path of ["../private", "/private", "a/../b", "a//b", "a/./b", "a\\b"])
    expect(() =>
      ScenarioDraft.parse({
        ...example(),
        tasks: [{ ...example().tasks[0], inputs: [{ path, content: "" }] }],
      }),
    ).toThrow();
  expect(() =>
    ScenarioDraft.parse({ ...example(), tasks: [...example().tasks, ...example().tasks] }),
  ).toThrow("unique");
  expect(() =>
    ScenarioDraft.parse({
      ...example(),
      tasks: [
        { ...example().tasks[0], expected: [{ path: "x", format: "json", content: "1e400" }] },
      ],
    }),
  ).toThrow("valid JSON");
  expect(() =>
    ScenarioDraft.parse({
      ...example(),
      tasks: [
        {
          ...example().tasks[0],
          inputs: [
            { path: "x", content: "" },
            { path: "x/y", content: "" },
          ],
        },
      ],
    }),
  ).toThrow("overlap");
  const oversized = {
    ...example(),
    tasks: Array.from({ length: 30 }, (_, index) => ({
      ...example().tasks[0],
      id: `case-${index}`,
      inputs: [{ path: "x", content: "中".repeat(60000) }],
    })),
  };
  expect(() => ScenarioDraft.parse(oversized)).toThrow("UTF-8");
});

it("creates immutable registered inputs and refuses drift, overwrite and symlink sources", async () => {
  const created = await create();
  expect(BenchmarkInput.parse(created.definition).adapter).toBe("scenario");
  expect(created.image).toBe(image);
  expect(
    readScenario({ path: created.directory, config: { digest: created.digest } }).draft.image,
  ).toBe(image);
  await expect(create()).rejects.toThrow("already exists");
  const original = JSON.parse(readFileSync(join(created.directory, "scenario.json"), "utf8"));
  writeFileSync(
    join(created.directory, "scenario.json"),
    JSON.stringify({ ...original, title: "changed" }),
  );
  expect(() =>
    readScenario({ path: created.directory, config: { digest: created.digest } }),
  ).toThrow("changed");
  writeFileSync(join(created.directory, "scenario.json"), JSON.stringify(original));
  writeFileSync(join(created.directory, "runtime.py"), `${SCENARIO_RUNTIME}\nprint('changed')\n`);
  expect(() =>
    readScenario({ path: created.directory, config: { digest: created.digest } }),
  ).toThrow("trusted runtime");
  const draft = example();
  await expect(
    createScenario(
      paths(),
      { name: "other", directory: join(root, "other"), draft, expectedDigest: "0".repeat(64) },
      async () => image,
    ),
  ).rejects.toThrow("after preview");
  symlinkSync(root, join(root, "linked"));
  await expect(
    createScenario(
      paths(),
      {
        name: "other",
        directory: join(root, "linked", "new"),
        draft,
        expectedDigest: previewScenario({ draft }).digest,
      },
      async () => image,
    ),
  ).rejects.toThrow("symlink");
});

it("only mounts public inputs to CLI solves and returns standard Orbit contracts", async () => {
  const created = await create();
  const benchmark = {
    name: created.name,
    path: created.directory,
    config: { digest: created.digest },
  };
  const listing = AdapterTasksResponse.parse(
    handle(scenarioAdapter, { protocol: 1, op: "tasks", benchmark }),
  );
  expect(listing.capabilities?.conditions.scenarioDigest).toBe(created.digest);
  const req = AdapterRequest.parse({
    protocol: 1,
    op: "solve",
    benchmark,
    trial: {
      id: "trial",
      task: "reconcile",
      method: { name: "agent", agent: "codex", auth: "explicit-test-profile" },
      seed: 1,
      options: {},
      staging: join(root, "staging"),
      hostNetwork: false,
    },
  });
  const reply = AdapterSpecResponse.parse(handle(scenarioAdapter, req));
  expect(reply.spec.network).toBe(true);
  expect(reply.spec.agentTask?.instruction).not.toContain('"active":false');
  expect(reply.spec.mounts).toEqual([
    { source: join(root, "staging", "scenario-input"), target: "/scenario/input", mode: "ro" },
  ]);
  expect(readFileSync(join(root, "staging", "scenario-input", "input.json"), "utf8")).toBe(
    example().tasks[0]?.inputs[0]?.content,
  );
});

it("the real Python grader rejects wrong, missing, malformed, typed-different and linked outputs", async () => {
  const created = await create();
  const benchmark = {
    name: created.name,
    path: created.directory,
    config: { digest: created.digest },
  };
  const solve = join(root, "solve");
  const verify = join(root, "verify");
  mkdirSync(solve);
  mkdirSync(verify);
  const privateFile = join(root, "private.json");
  writeFileSync(
    privateFile,
    JSON.stringify({
      scenarioDigest: created.digest,
      task: "reconcile",
      expected: example().tasks[0]?.expected,
    }),
  );
  const run = (mode: string, output: string) => {
    const result = spawnSync(
      "python3",
      [join(created.directory, "runtime.py"), mode, privateFile, solve],
      { env: { ...process.env, ORBIT_OUTPUT: output }, encoding: "utf8" },
    );
    expect(result.status, result.stderr).toBe(0);
  };
  const grade = () => {
    run("verify", verify);
    return JSON.parse(readFileSync(join(verify, "result.json"), "utf8"));
  };
  expect(grade().score).toBe(0);
  run("wrong", solve);
  expect(grade().score).toBe(0);
  run("oracle", solve);
  expect(grade().score).toBe(1);
  writeFileSync(join(solve, "result.json"), '{"active":false,"id":"x"}');
  expect(grade().score).toBe(1);
  writeFileSync(join(solve, "result.json"), '{"active":0,"id":"x"}');
  expect(grade().score).toBe(0);
  writeFileSync(join(solve, "result.json"), Buffer.from([255, 254]));
  expect(grade().score).toBe(0);
  writeFileSync(join(solve, "result.json"), "x".repeat(2 * 1024 * 1024 + 1));
  expect(grade().score).toBe(0);
  rmSync(join(solve, "result.json"));
  symlinkSync(privateFile, join(solve, "result.json"));
  expect(grade().score).toBe(0);
  const req = {
    protocol: 1 as const,
    op: "score" as const,
    benchmark,
    trial: {
      id: "trial",
      task: "reconcile",
      method: { name: "oracle", agent: "oracle" },
      options: {},
      seed: 1,
      staging: join(root, "staging"),
      hostNetwork: false,
    },
    solve: { output: solve },
    verify: { output: verify },
  };
  expect(ScoreResult.parse(handle(scenarioAdapter, req as never))).toMatchObject({
    score: 0,
    invalid: false,
  });
  writeFileSync(join(verify, "result.json"), JSON.stringify({ ...grade(), task: "other" }));
  expect(ScoreResult.parse(handle(scenarioAdapter, req as never))).toMatchObject({
    score: null,
    invalid: true,
  });
});

it("compares JSON numbers by value while retaining boolean and container types", async () => {
  const draft = example();
  if (draft.tasks[0]?.expected[0])
    draft.tasks[0].expected[0].content = '{"count":1,"active":false}';
  const created = await create(draft);
  const solve = join(root, "solve");
  const verify = join(root, "verify");
  mkdirSync(solve);
  mkdirSync(verify);
  const payload = join(root, "private.json");
  writeFileSync(
    payload,
    JSON.stringify({
      scenarioDigest: created.digest,
      task: "reconcile",
      expected: draft.tasks[0]?.expected,
    }),
  );
  for (const [content, score] of [
    ['{"active":false,"count":1.0}', 1],
    ['{"active":0,"count":true}', 0],
    ['{"active":false,"count":NaN}', 0],
  ] as const) {
    writeFileSync(join(solve, "result.json"), content);
    const run = spawnSync(
      "python3",
      [join(created.directory, "runtime.py"), "verify", payload, solve],
      { env: { ...process.env, ORBIT_OUTPUT: verify }, encoding: "utf8" },
    );
    expect(run.status, run.stderr).toBe(0);
    expect(JSON.parse(readFileSync(join(verify, "result.json"), "utf8")).score).toBe(score);
  }
});

it("does not label a calibration passed when controls pass incorrectly, are missing or are not repeated", () => {
  const detail = {
    job: {
      id: "job",
      benchmarkSnapshot: { adapter: "scenario" },
      spec: {
        benchmark: "fixture",
        options: { scenarioControl: "v1" },
        calibration: {},
        tasks: ["task"],
        seeds: 2,
        methods: [
          { name: "empty", agent: "empty" },
          { name: "wrong", agent: "empty" },
          { name: "oracle", agent: "oracle" },
        ],
      },
    },
    trials: [],
    calibration: { phase: "done", calibrated: true, checks: [] },
  } as unknown as BenchJobDetail;
  expect(scenarioCalibration(detail).passed).toBe(false);
  const trials = ["empty", "wrong", "oracle"].flatMap((method) =>
    [1, 2].map((seed) => ({
      id: `${method}-${seed}`,
      task: "task",
      method,
      seed,
      state: "done",
      outcome: { evaluation: "valid", score: method === "empty" ? 0 : 1, cleanup: "done" },
    })),
  );
  expect(scenarioCalibration({ ...detail, trials } as unknown as BenchJobDetail).passed).toBe(
    false,
  );
  for (const trial of trials.filter((trial) => trial.method === "wrong")) trial.outcome.score = 0;
  expect(scenarioCalibration({ ...detail, trials } as unknown as BenchJobDetail).passed).toBe(true);
  expect(
    scenarioCalibration({
      ...detail,
      trials: trials.filter((trial) => trial.method !== "oracle"),
    } as unknown as BenchJobDetail).passed,
  ).toBe(false);
  expect(
    scenarioCalibration({
      ...detail,
      trials: trials.filter((trial) => trial.seed === 1),
    } as unknown as BenchJobDetail).passed,
  ).toBe(false);
  const failedCleanup = trials.find((trial) => trial.method === "wrong");
  if (failedCleanup) failedCleanup.outcome.cleanup = "failed";
  expect(scenarioCalibration({ ...detail, trials } as unknown as BenchJobDetail).passed).toBe(
    false,
  );
});

it("reopens only intact scenario registrations without changing the frozen source", async () => {
  const created = await create();
  const original = readFileSync(join(created.directory, "scenario.json"), "utf8");
  const benchmark = { ...created.definition, name: created.name };
  const bench = {
    benchmark: () =>
      Benchmark.parse({
        ...benchmark,
        createdAt: "2026-12-01T00:00:00Z",
        updatedAt: "2026-12-01T00:00:00Z",
      }),
  };
  const reopened = registeredScenarioDraft(bench, created.name);
  expect(reopened.digest).toBe(created.digest);
  expect(reopened.draft.image).toBe(image);
  expect(reopened.draft.tasks[0]?.expected).toEqual(example().tasks[0]?.expected);
  expect(readFileSync(join(created.directory, "scenario.json"), "utf8")).toBe(original);
  expect(() =>
    registeredScenarioDraft(
      { benchmark: () => ({ ...bench.benchmark(), adapter: "manifest" }) },
      created.name,
    ),
  ).toThrow("registered scenario");
  writeFileSync(
    join(created.directory, "scenario.json"),
    original.replace("Join and reconcile", "Changed and reconcile"),
  );
  expect(() => registeredScenarioDraft(bench, created.name)).toThrow(
    "Cannot reopen this frozen scenario",
  );
});
