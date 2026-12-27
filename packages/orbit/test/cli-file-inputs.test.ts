// Real local readers and CLI parser with an explicit in-memory daemon double.
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { registerAgent } from "../src/cli/agent.ts";
import { registerAuth } from "../src/cli/auth.ts";
import { registerBench } from "../src/cli/bench.ts";
import { parseMethod } from "../src/cli/bench-jobs.ts";
import { readBenchSubmission } from "../src/cli/bench-submission.ts";
import { registerEvidence } from "../src/cli/evidence.ts";
import { readExperiment } from "../src/cli/experiment.ts";
import { addRunOptions, buildSpec, type RunOpts } from "../src/cli/run.ts";
import { readRunSpec } from "../src/cli/submission.ts";
import { registerTrajectory } from "../src/cli/trajectory.ts";
import type { OrbitClient } from "../src/client/index.ts";

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "orbit-cli-home with spaces-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("CLAUDE_CONFIG_DIR", join(home, "unused"));
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

function fixture() {
  const api = {
    benchSubmit: vi.fn(),
    benchmarks: vi.fn(),
    benchLabel: vi.fn(),
    queryEvidence: vi.fn(),
    exportTrajectories: vi.fn(),
    agentPut: vi.fn(),
    authPut: vi.fn(),
  };
  const connect = vi.fn(async () => api as unknown as OrbitClient);
  const parse = async (...args: string[]) => {
    const cli = new Command().exitOverride();
    registerBench(cli, connect, vi.fn());
    registerEvidence(cli, connect);
    registerTrajectory(cli, connect);
    registerAgent(cli, connect, vi.fn());
    registerAuth(cli, connect, vi.fn());
    await cli.parseAsync([...args, "--json"], { from: "user" });
  };
  return { api, connect, parse };
}

const method = { name: "from-file", agent: "codex", auth: "fixture", bundle: "~/literal" };
const submission = { benchmark: "demo", methods: [method], tasks: ["~/task"] };

it.each([
  ["demo", "--seeds", "0", "--seeds: must be at least 1"],
  ["demo", "--seeds", "101", "--seeds: must be at most 100"],
  ["demo", "--seeds", "0.5", "--seeds: expected a safe integer"],
  ["demo", "--timeout", "0", "--timeout: must be greater than 0"],
  ["demo", "--timeout", "bad", "--timeout: expected a finite decimal number"],
  ["demo", "--checkpoint", "-1", "--checkpoint"],
  ["demo", "--folder", "invalid path", "--folder"],
  ["bad name", "--seeds", "1", "benchmark"],
])("checks bench run %s %s %s before connecting", async (name, flag, value, message) => {
  const { connect, parse } = fixture();
  await expect(parse("bench", "run", name, "-m", "empty", flag, value)).rejects.toThrow(message);
  expect(connect).not.toHaveBeenCalled();
});

it("names the failing calibration option before connecting", async () => {
  const { connect, parse } = fixture();
  await expect(parse("bench", "calibrate", "demo", "--sample", "0")).rejects.toThrow(
    /^bench calibrate: --sample: must be at least 1$/,
  );
  expect(connect).not.toHaveBeenCalled();
});

it("reports only the first JSON issue and preserves Unicode paths without echoing input", async () => {
  const { connect, parse } = fixture();
  const file = join(home, "input.json");
  const message = async (body: object, ...args: string[]) => {
    writeFileSync(file, JSON.stringify(body));
    const error = await parse(...args, file).catch((e: Error) => e);
    expect(error).toBeInstanceOf(Error);
    const text = (error as Error).message;
    expect(text.length).toBeLessThan(400);
    expect(text).not.toMatch(/synthetic-private|\n|\uFFFD/);
    return text;
  };
  const label = ["bench", "label", "demo", "--taxonomy-file"];
  expect(await message({ domains: Array(5000).fill("synthetic-private") }, ...label)).toMatch(
    /^--taxonomy-file: domains\[0\]:/,
  );
  expect(await message({ "synthetic-private": true }, ...label)).toContain("unknown field");
  const definition = { name: "demo", path: "/demo", adapter: "manifest" };
  const add = ["bench", "add-file", "--check"];
  expect(await message({ ...definition, env: { "synthetic-private": "input" } }, ...add)).toMatch(
    /env: invalid environment variable name/,
  );
  expect(await message({ ...definition, config: { "中文.字段 名": false } }, ...add)).toContain(
    'config["中文.字段 名"]',
  );
  expect(await message({ ...definition, config: { "a\n\u202E\u2028b": false } }, ...add)).toContain(
    'config["a???b"]',
  );
  expect(
    await message({ ...definition, config: { ["山🧪".repeat(500)]: false } }, ...add),
  ).toContain("…");
  expect(
    await message(
      {
        name: "p",
        version: "v1",
        connector: "openpi-ws",
        randomness: { backend: "torch", scope: "service", initialSeed: "synthetic-private" },
      },
      "policy",
      "add",
    ),
  ).toContain("randomness.initialSeed");
  expect(connect).not.toHaveBeenCalled();
});

it("chooses the applicable submission branch and omits invalid JSON excerpts", async () => {
  const file = join(home, "job.json");
  for (const [body, path] of [
    [{ ...submission, seeds: "bad" }, "seeds"],
    [{ ...submission, methods: [{ agent: "empty" }] }, "methods[0].name"],
    [{ ...submission, samplePlan: { version: 1, items: [null] } }, "samplePlan.items[0]"],
  ] as const) {
    writeFileSync(file, JSON.stringify(body));
    await expect(readBenchSubmission(file)).rejects.toThrow(`bench submit: ${path}:`);
  }
  writeFileSync(file, '{"key":private}');
  await expect(readBenchSubmission(file)).rejects.toThrow(/^bench submit requires UTF-8 JSON$/);
  writeFileSync(file, JSON.stringify({ ...submission, private: "data" }));
  await expect(readBenchSubmission(file)).rejects.toThrow(
    /^bench submit: unknown submission field$/,
  );
  const typo = { ...method, modal: "fixture" };
  writeFileSync(file, JSON.stringify({ ...submission, methods: [method, typo] }));
  await expect(readBenchSubmission(file)).rejects.toThrow(
    "bench submit: methods[1]: unknown field",
  );
});

it("rejects malformed or oversized method and plan files without connecting", async () => {
  const { connect, parse } = fixture();
  const file = join(home, "input.json");
  const run = (flag: string) => parse("bench", "run", "demo", "-m", "empty", flag, file);
  writeFileSync(file, "{}");
  await expect(run("--methods-file")).rejects.toThrow(/--methods-file.*array/);
  for (const invalid of ["[null]", JSON.stringify(Array(150_000).fill({}))]) {
    writeFileSync(file, invalid);
    await expect(run("--methods-file")).rejects.toThrow(/--methods-file.*1/);
  }
  writeFileSync(file, JSON.stringify([method, { ...method, agentVerison: "1.0.0" }]));
  await expect(run("--methods-file")).rejects.toThrow(/^--methods-file item 2: unknown field$/);
  writeFileSync(file, '{"items":[{}]}');
  await expect(run("--sample-plan")).rejects.toThrow(/--sample-plan.*1/);
  for (const option of ["--methods-file", "--sample-plan"]) {
    writeFileSync(file, Buffer.from('[{"name":"a","agent":"empty","model":"\xff"}]', "latin1"));
    await expect(run(option)).rejects.toThrow(/UTF-8/);
    truncateSync(file, 64 * 1024 * 1024 + 1);
    await expect(run(option)).rejects.toThrow(/exceeds/);
  }
  expect(connect).not.toHaveBeenCalled();
});

it("checks methods without normalizing the request retained for a retry", async () => {
  const { api, parse } = fixture();
  const file = join(home, "methods.json");
  const external = { name: "main", agent: "external", entrypoint: "  eval:run  " };
  const requestId = "d3458373-dc8b-4ffa-81ed-97337db7ad9c";
  writeFileSync(file, JSON.stringify([external]));
  await parse("bench", "run", "demo", "--methods-file", file, "--request-id", requestId);
  expect(JSON.parse(JSON.stringify(api.benchSubmit.mock.calls[0]?.[0]))).toEqual({
    benchmark: "demo",
    methods: [external],
    tasks: [],
    options: {},
    requestId,
  });
});

it.each([
  ["tasks", "two words"],
  ["coverage", "two words"],
  [
    "split",
    "two words",
    "--evolve",
    "0.5",
    "--gate",
    "0.2",
    "--final",
    "0.3",
    "--seed",
    "2",
    "--out",
    "new",
  ],
  ["label", "two words", "--clear"],
  ["label", "demo", "--id", "Unknown Family"],
])("rejects invalid bench %s names or labels before connecting", async (...args) => {
  const { connect, parse } = fixture();
  await expect(parse("bench", ...args)).rejects.toThrow(/benchmark|bench label/);
  expect(connect).not.toHaveBeenCalled();
});

it.each(["policy", "bench"])("rejects invalid names for %s rm before connecting", async (group) => {
  const { connect } = fixture();
  const program = new Command();
  registerBench(program, connect, vi.fn());
  await expect(program.parseAsync([group, "rm", "two words"], { from: "user" })).rejects.toThrow(
    /benchmark|policy/,
  );
  expect(connect).not.toHaveBeenCalled();
});

it("rejects ambiguous or empty label changes before reading files or contacting the daemon", async () => {
  const { connect, parse } = fixture();
  const label = (...flags: string[]) => parse("bench", "label", "demo", ...flags);
  await expect(label()).rejects.toThrow(/specify --id/);
  for (const flag of ["--title", "--version", "--variant"]) {
    await expect(label(flag, "", "--taxonomy-file", "missing")).rejects.toThrow(
      `${flag} requires --id`,
    );
  }
  for (const flag of [
    "--id",
    "--title",
    "--version",
    "--variant",
    "--taxonomy",
    "--taxonomy-file",
  ]) {
    await expect(label("--clear", flag, "value")).rejects.toThrow(/--clear cannot/);
  }
  expect(connect).not.toHaveBeenCalled();
});

it("omits malformed key/value input from usage errors", async () => {
  const { connect, parse } = fixture();
  await expect(
    parse("bench", "run", "demo", "-m", "empty", "--option", "private\nvalue"),
  ).rejects.toThrow(/^--option must be KEY=VALUE$/);
  expect(connect).not.toHaveBeenCalled();
});

it("retains the other label and accepts mixed-case registrations when updating from a file", async () => {
  const { api, parse } = fixture();
  const name = "Run_02.a-B";
  const identity = { id: "old", name: "Old" };
  const taxonomy = { targets: null, participants: [] };
  api.benchmarks.mockResolvedValue([{ name, labels: { identity, taxonomy } }]);
  writeFileSync(join(home, "labels.json"), JSON.stringify({ domains: ["science"] }));
  await parse("bench", "label", name, "--taxonomy-file", "~/labels.json");
  expect(api.benchLabel).toHaveBeenLastCalledWith(name, {
    identity,
    taxonomy: { domains: ["science"] },
  });
  await parse(
    "bench",
    "label",
    name,
    "--id",
    "custom_1.2-a",
    "--title",
    "自定义",
    "--version",
    "v1",
  );
  expect(api.benchLabel).toHaveBeenLastCalledWith(name, {
    identity: { id: "custom_1.2-a", name: "自定义", version: "v1" },
    taxonomy,
  });
  await parse("bench", "label", name, "--clear");
  expect(api.benchLabel).toHaveBeenLastCalledWith(name, {});
  expect(api.benchmarks).toHaveBeenCalledTimes(2);
});

it("bounds benchmark files, rejecting invalid UTF-8 before schema checks or connection", async () => {
  const { connect, parse } = fixture();
  const file = join(home, "definition.json");
  for (const args of [
    ["policy", "add"],
    ["bench", "add-file", "--check"],
    ["bench", "label", "demo", "--taxonomy-file"],
    ["bench", "calibrate", "demo", "--policy", "policy", "--sample-plan"],
  ]) {
    writeFileSync(file, Buffer.from('{"value":"\xff"}', "latin1"));
    await expect(parse(...args, file)).rejects.toThrow(/UTF-8/);
    truncateSync(file, (args.includes("--sample-plan") ? 64 : 1) * 1024 * 1024 + 1);
    await expect(parse(...args, file)).rejects.toThrow(/exceeds/);
  }
  writeFileSync(file, JSON.stringify({ items: Array(500).fill({}) }));
  await expect(
    parse("bench", "calibrate", "demo", "--policy", "policy", "--sample-plan", file),
  ).rejects.toThrow(/^--sample-plan item 1:/);
  expect(connect).not.toHaveBeenCalled();
});

it.each([
  ["bench", "run", "demo", "-m", "empty", "--methods-file"],
  ["bench", "run", "demo", "-m", "empty", "--sample-plan"],
  ["bench", "calibrate", "demo", "--policy", "policy", "--sample-plan"],
  ["bench", "label", "demo", "--taxonomy-file"],
  ["bench", "rerun", "--check"],
  ["evidence", "query", "demo", "--tasks-file"],
  ["policy", "add"],
])("rejects a FIFO for %s %s without waiting for a writer (%#)", (...args) => {
  const file = join(home, "pipe");
  execFileSync("mkfifo", [file]);
  const result = spawnSync(
    process.execPath,
    [join(import.meta.dirname, "../src/bin.ts"), ...args, file],
    { env: { HOME: home, PATH: home }, cwd: home, encoding: "utf8", timeout: 5000 },
  );
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("regular file");
  expect(readdirSync(home)).toEqual(["pipe"]);
});

it("resolves the task list, adjacent split, methods and explicit bundle without rewriting data", async () => {
  const { api, parse } = fixture();
  mkdirSync(join(home, "nested", "inner"), { recursive: true });
  symlinkSync(join(home, "nested", "inner"), join(home, "link"));
  writeFileSync(join(home, "nested", "tasks.txt"), "~/task\n");
  writeFileSync(join(home, "methods.json"), JSON.stringify([method]));
  const run = () =>
    parse(
      "bench",
      "run",
      "demo",
      "--tasks-file",
      "~/link/../tasks.txt",
      "--methods-file",
      "~/methods.json",
      "-m",
      "live=codex,auth=fixture,bundle=~/my bundle,model=~/model",
      "--option",
      "path=~/value",
    );
  await run();
  expect(api.benchSubmit.mock.calls[0]?.[0]).toMatchObject({
    tasks: ["~/task"],
    methods: [{ bundle: join(home, "my bundle"), model: "~/model" }, method],
    options: { path: "~/value" },
  });
  expect(parseMethod("a=codex,bundle=./~/literal").bundle).toBe(resolve("./~/literal"));
  expect(parseMethod("a=external,entrypoint=hf://example/~/file").entrypoint).toBe(
    "hf://example/~/file",
  );
  writeFileSync(join(home, "nested", "split.json"), "{");
  await expect(run()).rejects.toThrow(SyntaxError);
  expect(api.benchSubmit).toHaveBeenCalledOnce();
});

it("loads the local sample plan and keeps its task IDs", async () => {
  const { api, parse } = fixture();
  const digest = `sha256:${"a".repeat(64)}`;
  const plan = {
    version: 1,
    digest,
    items: [
      {
        sampleId: digest,
        taskId: "~/task",
        benchmarkProfile: "fixture",
        initialStateId: "0",
        initialStateDigest: digest,
        environmentSeed: 0,
        policySeed: 0,
        repetition: 0,
      },
    ],
  };
  writeFileSync(join(home, "sample.json"), JSON.stringify(plan));
  await parse("bench", "run", "demo", "-m", "empty", "--sample-plan", "~/sample.json");
  expect(api.benchSubmit.mock.calls[0]?.[0].samplePlan).toEqual(plan);
});

it.each([
  [["bench", "init", "demo", ""], "bench init requires a path"],
  [["bench", "inspect", ""], "bench inspect requires a path"],
  [["trajectory", "export", "--job", "demo", "--out", ""], "--out requires a path"],
] as const)("rejects an empty directory in %j before connecting", async (args, message) => {
  const { parse, connect } = fixture();
  await expect(parse(...args)).rejects.toThrow(message);
  expect(connect).not.toHaveBeenCalled();
});

it.each([
  ["--project", "", "requires a path"],
  ["--dockerfile", "", "requires a path"],
  ["--trajectory", "", "requires a path"],
  ["--smoke", "", "requires a command"],
  ["--smoke", "   ", "requires a command"],
])("does not silently drop %s %j from a run", async (flag, value, message) => {
  const cmd = addRunOptions(new Command());
  cmd.parse(["--image", "fixture", "--no-project", flag, value], { from: "user" });
  await expect(buildSpec(cmd.opts<RunOpts>(), ["true"])).rejects.toThrow(`${flag} ${message}`);
});

it("expands only host run inputs and keeps commands, dataset names and container paths", async () => {
  const cmd = addRunOptions(new Command());
  cmd.parse(
    [
      "--project",
      "~/project",
      "--dockerfile",
      "~/Dockerfile",
      "--node",
      "worker",
      "--mount",
      "~/source:/data/~/file:rw",
      "--mount",
      "./~/explicit:/explicit",
      "--dataset",
      "weights:/model",
      "--env",
      "ARG=~/value",
      "--trajectory",
      "~/events",
    ],
    { from: "user" },
  );
  const command = ["echo", "~/literal"];
  expect(await buildSpec(cmd.opts<RunOpts>(), command)).toMatchObject({
    project: join(home, "project"),
    dockerfile: join(home, "Dockerfile"),
    command,
    resources: { node: "worker" },
    env: { ARG: "~/value" },
    trajectory: { path: "~/events" },
    mounts: [
      { source: join(home, "source"), target: "/data/~/file", mode: "rw" },
      { source: resolve("./~/explicit"), target: "/explicit", mode: "ro" },
      { dataset: "weights", target: "/model", mode: "ro" },
    ],
  });
});

it("opens only the outer submission and experiment files, retaining local symlink semantics", async () => {
  const spec = { image: "fixture", command: ["echo", "~/literal"] };
  mkdirSync(join(home, "nested", "inner"), { recursive: true });
  symlinkSync(join(home, "nested", "inner"), join(home, "link"));
  writeFileSync(join(home, "nested", "run.json"), JSON.stringify(spec));
  writeFileSync(join(home, "submission.json"), JSON.stringify(submission));
  await expect(readRunSpec("~/link/../run.json")).resolves.toMatchObject(spec);
  await expect(readBenchSubmission("~/submission.json")).resolves.toMatchObject(submission);
  const experiment = {
    kind: "orbit.experiment",
    schemaVersion: 1,
    exportedAt: "",
    orbit: { version: "fixture", node: "worker" },
    jobs: [
      {
        id: "one",
        folder: "",
        state: "done",
        createdAt: "",
        endedAt: null,
        benchmark: {
          registration: "demo",
          adapter: "manifest",
          path: "~/remote",
          source: null,
          config: {},
        },
        datasets: [],
        tasks: { count: 1, ids: ["~/task"] },
        methods: [],
        results: [],
        warnings: [],
        settings: { options: {}, calibration: false },
        rerun: submission,
      },
    ],
    setup: ["echo ~/remote"],
  };
  writeFileSync(join(home, "experiment.json"), JSON.stringify(experiment));
  expect(await readExperiment("~/experiment.json")).toMatchObject(experiment);
  const invalid = Buffer.from(JSON.stringify(experiment));
  invalid[invalid.lastIndexOf("~/task")] = 0xff;
  writeFileSync(join(home, "experiment.json"), invalid);
  await expect(readExperiment("~/experiment.json")).rejects.toThrow(/UTF-8/);
});

it("rejects unreadable task IDs before querying evidence", async () => {
  const { connect, parse } = fixture();
  const file = join(home, "tasks.txt");
  writeFileSync(file, Buffer.from("one\ntw\xff", "latin1"));
  await expect(parse("evidence", "query", "demo", "--tasks-file", file)).rejects.toThrow(/UTF-8/);
  expect(connect).not.toHaveBeenCalled();
});

it("resolves local review files while retaining job, task and sample values", async () => {
  const { api, parse } = fixture();
  writeFileSync(join(home, "list.txt"), "~/task\n");
  writeFileSync(join(home, "query.json"), JSON.stringify({ job: "~/job", samples: ["~/key"] }));
  await parse("evidence", "query", "--input", "~/query.json");
  await parse("evidence", "query", "demo", "--tasks-file", "~/list.txt");
  await parse("trajectory", "export", "--job", "demo", "--tasks-file", "~/list.txt", "--out", home);
  expect(api.queryEvidence.mock.calls[0]?.[0]).toMatchObject({ job: "~/job", samples: ["~/key"] });
  expect(api.queryEvidence.mock.calls[1]?.[0].tasks).toEqual(["~/task"]);
  expect(api.exportTrajectories.mock.calls[0]?.[0].tasks).toEqual(["~/task"]);
  writeFileSync(
    join(home, "old.json"),
    JSON.stringify({ jobId: "old", createdAt: "", endedAt: null, runs: [] }),
  );
  await expect(parse("bench", "profile", "--files", "~/old.json")).rejects.toThrow(
    "old: export a version 2 timeline",
  );
});

it("reads the selected Agent definition and synthetic profile input without executing either", async () => {
  const { api, parse } = fixture();
  const definition = { name: "fixture", command: ["~/literal"] };
  writeFileSync(join(home, "agent.json"), JSON.stringify(definition));
  writeFileSync(join(home, "fixture.txt"), "synthetic input\n");
  await parse("agent", "add", "~/agent.json");
  await parse(
    "auth",
    "add",
    "profile",
    "--harness",
    "codex",
    "--kind",
    "api-key",
    "--from",
    "~/fixture.txt",
  );
  expect(api.agentPut).toHaveBeenCalledWith(definition);
  expect(api.authPut).toHaveBeenCalledWith(expect.objectContaining({ secret: "synthetic input" }));
});

it("distinguishes a missing local login CLI, a failed login and a missing login file", async () => {
  const { api, parse } = fixture();
  const temp = join(home, "temporary");
  mkdirSync(temp);
  vi.stubEnv("TMPDIR", temp);
  vi.stubEnv("PATH", home);
  vi.stubEnv("ORBIT_CODEX_DIR", join(home, "daemon-override"));
  const login = () => parse("auth", "add", "fixture", "--harness", "codex", "--kind", "login");
  const fake = (body: string) =>
    writeFileSync(join(home, "codex"), `#!/bin/sh\n${body}\n`, { mode: 0o700 });

  await expect(login()).rejects.toThrow(/codex.*ENOENT.*PATH.*codex --version/);
  expect(readdirSync(temp)).toEqual([]);
  fake("exit 127");
  await expect(login()).rejects.toThrow("codex login failed (exit 127)");
  expect(readdirSync(temp)).toEqual([]);
  fake("exit 0");
  await expect(login()).rejects.toThrow(/did not write.*auth.json/);
  expect(readdirSync(temp)).toEqual([]);
  expect(api.authPut).not.toHaveBeenCalled();

  fake(`[ "$1 $2" = "login --device-auth" ] || exit 3
case "$CODEX_HOME" in "$TMPDIR"/orbit-codex-login-*) ;; *) exit 4 ;; esac
printf 'synthetic login' > "$CODEX_HOME/auth.json"`);
  await login();
  expect(api.authPut).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ secret: "synthetic login" }),
  );
  expect(readdirSync(temp)).toEqual([]);
});
