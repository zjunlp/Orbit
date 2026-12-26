// The official Harbor runtime's Orbit side: planning, result import and runner-verified trials.
// Runs and the Harbor runner are explicit doubles here; real Trials are validated separately.
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { handle } from "../src/bench/adapters/handlers.ts";
import { harborAdapter } from "../src/bench/adapters/harbor/index.ts";
import {
  INSTRUCTION_SENTINEL,
  officialScore,
  trialResources,
} from "../src/bench/adapters/harbor/official-runtime.ts";
import { harborReward } from "../src/bench/adapters/harbor/reward.ts";
import { harborOptions, parseHarborTask, toBenchTask } from "../src/bench/adapters/harbor/task.ts";
import { agentBlocker } from "../src/bench/hub.ts";
import { BenchmarkRegistry } from "../src/bench/library/registry.ts";
import { checkTaskMethods } from "../src/bench/planning.ts";
import { toRunSpec } from "../src/bench/run-spec.ts";
import { BenchService } from "../src/bench/service.ts";
import { TrialMachine } from "../src/bench/trials.ts";
import { ensureHome, orbitPaths } from "../src/config/paths.ts";
import {
  AdapterRequest,
  type AdapterRunSpec,
  type BenchJobSpec,
  Method,
  Run,
  type RunSpecInput,
  type Trial,
} from "../src/contracts/index.ts";
import { agentCommand } from "../src/harness/index.ts";
import { builtinRegistry } from "../src/harness/registry.ts";
import { RunService } from "../src/runs/service.ts";
import { Store } from "../src/store/index.ts";

const dirs: string[] = [];
const stores: Store[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const s of stores.splice(0)) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const at = "2026-12-13T00:00:00.000Z";
const write = (file: string, text: string) => {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, text);
};

function task(root: string, name: string, toml: string, compose?: string) {
  const dir = join(root, "tasks", name);
  write(join(dir, "task.toml"), toml);
  write(join(dir, "instruction.md"), "Write hello.txt");
  write(join(dir, "environment", "Dockerfile"), "FROM alpine:3.20\n");
  if (compose) write(join(dir, "environment", "docker-compose.yaml"), compose);
  write(join(dir, "tests", "test.sh"), "echo 1 > /logs/verifier/reward.txt\n");
  write(join(dir, "solution", "solve.sh"), "echo hello > hello.txt\n");
  return dir;
}

const SEPARATE = `[agent]
timeout_sec = 120
[verifier]
timeout_sec = 60
[verifier.environment]
cpus = 4
memory_mb = 1024
[environment]
cpus = 1
memory_mb = 2048
`;

function root() {
  const r = mkdtempSync(join(tmpdir(), "orbit-harbor-official-"));
  dirs.push(r);
  return r;
}

function interpreterFixture() {
  const dir = root();
  const target = join(dir, "interpreter");
  const python = join(dir, "venv with spaces", "bin", "python");
  const marker = join(dir, "executed");
  write(target, `#!/bin/sh\ntouch "${marker}"\nexit 1\n`);
  chmodSync(target, 0o700);
  mkdirSync(join(python, ".."), { recursive: true });
  symlinkSync(target, python);
  return { target, python, marker };
}

it("checks the official executable without running it or blocking accepted retries", async () => {
  const advance = vi.spyOn(TrialMachine.prototype, "advanceAll").mockImplementation(() => {});
  const r = root();
  task(r, "sep", SEPARATE);
  const paths = orbitPaths({ ORBIT_HOME: root() });
  ensureHome(paths);
  const store = new Store(paths.db);
  stores.push(store);
  const runs = new RunService({ store, paths, probe: vi.fn() });
  const registry = new BenchmarkRegistry(paths.benchmarks);
  const { target, python, marker } = interpreterFixture();
  const bench = new BenchService({
    store,
    paths,
    runs,
    registry,
    self: [process.execPath, fileURLToPath(new URL("../src/bin.ts", import.meta.url))],
  });
  const input = {
    requestId: randomUUID(),
    benchmark: "fixture",
    methods: [{ name: "o", agent: "oracle" as const }],
  };
  const register = (harborPython: string) =>
    bench.library.register({
      name: "fixture",
      path: r,
      adapter: "harbor",
      config: { harborPython },
    });
  const invalid = /harborPython.*executable.*daemon/i;
  await register(join(python, ".."));
  await expect(bench.check(input)).rejects.toThrow(invalid);
  chmodSync(target, 0o600);
  await register(python);
  await expect(bench.submit(input)).rejects.toThrow(invalid);
  expect(existsSync(paths.bench)).toBe(false);
  chmodSync(target, 0o700);
  expect((await bench.check(input)).tasks).toEqual(["sep"]);
  const job = await bench.submit(input);
  expect(job.benchmarkSnapshot?.config.harborPython).toBe(python);
  renameSync(target, `${target}-moved`);
  expect((await bench.submit(input)).id).toBe(job.id);
  await expect(bench.check(input)).rejects.toThrow(invalid);
  await expect(bench.submit({ ...input, requestId: randomUUID() })).rejects.toThrow(invalid);
  expect(readdirSync(paths.bench)).toEqual([job.id]);
  expect(advance).toHaveBeenCalledTimes(1);
  expect(existsSync(marker)).toBe(false);
  expect(existsSync(paths.runs)).toBe(false);
});

it("lists only the single-step instruction that Harbor gives the agent", () => {
  const r = root();
  const single = task(r, "one", SEPARATE);
  write(
    join(single, "instruction.md"),
    "# Canary: hidden\r\n<!-- CANARY -->\r\n\r\nWrite hello.txt.\r\n# Canary in content\r\n",
  );
  const staged = task(r, "staged", `${SEPARATE}[[steps]]\nname = "later"\n`);
  write(join(staged, "steps", "later", "instruction.md"), "A future step");
  const linked = task(r, "linked", SEPARATE);
  rmSync(join(linked, "instruction.md"));
  symlinkSync(join(single, "solution", "solve.sh"), join(linked, "instruction.md"));
  const hard = task(r, "hard", SEPARATE);
  rmSync(join(hard, "instruction.md"));
  linkSync(join(hard, "solution", "solve.sh"), join(hard, "instruction.md"));
  const binary = task(r, "binary", SEPARATE);
  writeFileSync(join(binary, "instruction.md"), Buffer.from([0xff]));
  const outside = task(root(), "other", SEPARATE);
  symlinkSync(outside, join(r, "tasks", "outside"));
  const large = task(r, "large", SEPARATE);
  write(join(large, "instruction.md"), "a".repeat(128 * 1024 + 1));
  const tasks = harborAdapter.tasks(
    AdapterRequest.parse({
      protocol: 1,
      op: "tasks",
      benchmark: {
        name: "fixture",
        path: r,
        config: { runtime: "official", harborPython: "/opt/harbor/bin/python" },
      },
    }),
  );
  expect(tasks.filter((t) => t.public).map((t) => [t.id, t.public])).toEqual([
    ["one", { prompt: "Write hello.txt.\n# Canary in content\n" }],
  ]);
  expect(tasks.find((t) => t.id === "large")?.supported).toBe(true);
  expect(
    toBenchTask(parseHarborTask(single, "one"), { root: r, remaining: 4 }).public,
  ).toBeUndefined();
});

it("requires registration consent for a host namespace even with official Compose", () => {
  const dir = task(
    root(),
    "monitor",
    SEPARATE,
    "services:\n  monitor:\n    image: demo\n    pid: host\n",
  );
  expect(parseHarborTask(dir, "monitor")).toMatchObject({
    supported: false,
    reason: expect.stringContaining("hostNamespaces=allow"),
  });
  expect(parseHarborTask(dir, "monitor", { hostNamespaces: "allow" })).toMatchObject({
    supported: true,
    deviations: expect.arrayContaining([expect.stringContaining("PID/cgroup")]),
  });
});

it("reports a service-specific GPU role at listing time for official Trials", () => {
  const dir = task(
    root(),
    "gpu",
    SEPARATE,
    "services:\n  sim:\n    image: demo\n    x-orbit-role: simulation\n",
  );
  expect(parseHarborTask(dir, "gpu")).toMatchObject({
    supported: false,
    reason: expect.stringContaining("own GPU role"),
  });
});

it("leases the larger of the agent and separate verifier environments plus the runner", () => {
  const r = root();
  const t = parseHarborTask(
    task(r, "sep", SEPARATE, "services:\n  db:\n    image: redis\n    mem_limit: 512m\n"),
    "sep",
  );
  // The fallback verifier starts a fresh copy of environment/, including the database.
  expect(trialResources(t)).toEqual({ cpus: 5, memGB: 3.5, gpus: 0 });
  // Harbor adds an unlimited egress-control sidecar to environments with a non-public phase.
  const closed = parseHarborTask(
    task(
      r,
      "closed",
      SEPARATE.replace("[environment]\n", '[environment]\nnetwork_mode = "no-network"\n'),
    ),
    "closed",
  );
  expect(trialResources(closed)).toEqual({ cpus: 4, memGB: 4, gpus: 0 });
});

it("leases the separate verifier's own sidecars and applies the same namespace rules", () => {
  const dir = task(root(), "compose", SEPARATE, "services:\n  app:\n    image: demo\n");
  const compose = join(dir, "tests", "docker-compose.yaml");
  write(
    compose,
    "services:\n  db:\n    image: demo\n    deploy:\n      resources:\n        limits:\n          cpus: '1.5'\n          memory: 4g\n",
  );
  expect(trialResources(parseHarborTask(dir, "compose"))).toEqual({ cpus: 5.5, memGB: 6, gpus: 0 });
  write(compose, "services:\n  db:\n    image: demo\n    pid: host\n");
  expect(parseHarborTask(dir, "compose").reason).toMatch(/hostNamespaces=allow/);
});

it.each([
  ["separate", 561],
  ["shared", 531],
])("reserves the full Harbor setup, solve and %s verification deadlines", (mode, expected) => {
  const r = root();
  task(
    r,
    "long",
    `[environment]
build_timeout_sec = 1800
[agent]
timeout_sec = 28800
[verifier]
timeout_sec = 300
environment_mode = "${mode}"
`,
  );
  const solve = harborAdapter.solve({
    protocol: 1,
    op: "solve",
    benchmark: {
      name: "fixture",
      path: r,
      config: { runtime: "official", harborPython: "/opt/harbor/bin/python" },
    },
    trial: {
      id: "job.00001",
      task: "long",
      method: Method.parse({ name: "o", agent: "oracle" }),
      seed: 1,
      options: {},
      staging: join(r, "stage"),
      hostNetwork: false,
    },
  });
  expect(solve.spec.timeoutMin).toBe(expected);
});

it("shows incompatible verifier network options before submission", () => {
  const r = root();
  const path = task(r, "offline", '[environment]\nnetwork_mode = "no-network"\n');
  expect(parseHarborTask(path, "offline").supported).toBe(true);
  expect(parseHarborTask(path, "offline", { verifierUvMirror: "http://cache" }).reason).toContain(
    "public verifier network",
  );
  expect(parseHarborTask(path, "offline", { requireCtrf: "true" }).supported).toBe(true);
});

it("validates public verifier dependency origins without accepting credentials", () => {
  const base = { runtime: "official", harborPython: "/opt/harbor/bin/python" };
  for (const key of ["verifierProxy", "verifierUvMirror"]) {
    expect(harborOptions({ ...base, [key]: "http://fixture:8080" })).toMatchObject({
      [key]: "http://fixture:8080",
    });
    for (const url of [
      "http://user@proxy",
      "http://proxy/private",
      "http://proxy?x",
      "file:///tmp/x",
    ]) {
      expect(() => harborOptions({ ...base, [key]: url })).toThrow(/HTTP origin/);
    }
  }
  expect(() => harborOptions({ ...base, requireCtrf: "yes" })).toThrow(/requireCtrf/);
});

it("restricts the pinned verifier archive to shared single-step public tasks", () => {
  const r = root();
  const verifierUvArchive = join(r, "uv.tar.gz");
  const base = { runtime: "official", harborPython: "/opt/bin/python" };
  expect(() => harborOptions({ ...base, verifierUvArchive: "relative" })).toThrow(/absolute/);
  const opts = harborOptions({ ...base, verifierUvArchive });
  const offline = task(r, "private", '[environment]\nnetwork_mode = "no-network"\n');
  expect(parseHarborTask(offline, "private", opts).reason).toContain("public verifier network");
  const sep = task(r, "sep", SEPARATE);
  expect(parseHarborTask(sep, "sep", opts).reason).toContain("single-step shared verifier");
  const multi = task(r, "multi", '[[steps]]\nname = "one"\n');
  expect(parseHarborTask(multi, "multi", opts).reason).toContain("single-step shared verifier");
  const dir = task(r, "one", "[environment]\nallow_internet=true\n");
  expect(parseHarborTask(dir, "one", opts).supported).toBe(true);
  const req = AdapterRequest.parse({
    protocol: 1,
    op: "solve",
    benchmark: { name: "fixture", path: r, config: { ...base, verifierUvArchive } },
    trial: {
      id: "job.00001",
      task: "one",
      method: { name: "o", agent: "oracle" },
      seed: 1,
      options: {},
      staging: join(r, "stage"),
      hostNetwork: false,
    },
  });
  const { spec } = handle(harborAdapter, req) as { spec: AdapterRunSpec };
  const request = JSON.parse(readFileSync(spec.command?.[3] ?? "", "utf8"));
  expect(request.verifierUvArchive).toBe(verifierUvArchive);
  expect(request.environmentEnv).toBeUndefined();
});

it("plans one process Run that the runner verifies, with the frozen runtime choice", () => {
  const r = root();
  task(r, "sep", SEPARATE);
  const benchmark = {
    name: "fixture",
    path: r,
    config: {
      runtime: "official",
      harborPython: "/opt/harbor/bin/python",
      harborVersion: "0.27.0",
    },
  };
  const req = (op: string, method: unknown, extra = {}) =>
    AdapterRequest.parse({
      protocol: 1,
      op,
      benchmark,
      trial: {
        id: "job.00001",
        task: "sep",
        method,
        seed: 1,
        options: {},
        staging: join(r, "staging"),
        hostNetwork: false,
      },
      ...extra,
    });
  const tasks = handle(
    harborAdapter,
    AdapterRequest.parse({ protocol: 1, op: "tasks", benchmark }),
  );
  expect(
    (tasks as { capabilities: { methods: string[]; rescore: string } }).capabilities,
  ).toMatchObject({
    methods: ["oracle", "empty", "cli"],
    rescore: "none",
  });
  const reply = handle(harborAdapter, req("solve", { name: "o", agent: "oracle" })) as {
    spec: Record<string, unknown>;
    verification: unknown;
  };
  expect(reply.verification).toEqual({ by: "runner", environment: "separate" });
  expect(reply.spec).toMatchObject({
    backend: "process",
    composeProjects: "sequential",
    resources: { cpus: 4, memGB: 3, gpus: 0 },
  });
  const command = reply.spec.command as string[];
  expect(command.slice(0, 2)).toEqual(["/opt/harbor/bin/python", "-I"]);
  expect(command[2]).toMatch(/orbit_harbor_trial\.py$/);
  expect(JSON.parse(readFileSync(command[3] as string, "utf8")).harborVersion).toBe("0.27.0");
  // A CLI Agent is Orbit's own Harness behind the runner: Orbit renders its argv, auth and bundle.
  const codex = { name: "c", agent: "codex", auth: "p", model: "gpt-5" };
  const cli = handle(harborAdapter, req("solve", codex)) as { spec: AdapterRunSpec };
  expect(cli.spec.command).toBeUndefined();
  expect(cli.spec.agentTask).toEqual({
    instruction: INSTRUCTION_SENTINEL,
    wrapper: [...command, "--"],
  });
  const def = builtinRegistry().get("codex");
  if (!def) throw new Error("missing codex definition");
  const method = Method.parse(codex);
  const spec = toRunSpec(
    cli.spec,
    method,
    { ...benchmark, env: {}, passEnv: [] } as never,
    "solve",
    () => def,
  );
  expect(spec.backend).toBe("process");
  expect(spec.auth).toBe("p");
  expect(spec.command?.slice(0, 5)).toEqual([...command, "--"]);
  expect(spec.command?.slice(5)).toEqual(agentCommand(def, method, INSTRUCTION_SENTINEL, false));
  expect(() =>
    harborAdapter.verify({ ...req("verify", { name: "o", agent: "oracle" }), solve: {} } as never),
  ).toThrow(/verifies itself/);
});

function summary(output: string, value: unknown) {
  write(join(output, "harbor", "t1", "orbit-harbor.json"), JSON.stringify(value));
}

it("imports Harbor results conservatively", async () => {
  const r = root();
  const t = parseHarborTask(task(r, "sep", SEPARATE), "sep");
  const solve = { run: {} as Run, output: join(r, "out") };
  const score = () => officialScore(t, "t1", solve);
  expect(await score()).toMatchObject({ invalid: true, failure: "infra" });
  const finished = { state: "finished", verifierMode: "separate", exception: null };
  summary(solve.output, { ...finished, rewards: { reward: 1 } });
  const taskDigest = `sha256:${"a".repeat(64)}`;
  write(
    join(solve.output, "harbor/t1/lock.json"),
    JSON.stringify({ task: { digest: taskDigest } }),
  );
  write(join(solve.output, "harbor/t1/artifacts/manifest.json"), "[]");
  expect(await score()).toMatchObject({
    score: 1,
    invalid: false,
    metrics: { resolved: 100 },
    review: {
      details: { taskDigest },
      files: expect.arrayContaining([
        expect.objectContaining({ path: "harbor/t1/artifacts/manifest.json" }),
      ]),
    },
  });
  summary(solve.output, { ...finished, rewards: { a: 0.5, b: 1 } });
  expect(await score()).toMatchObject({ invalid: true, failure: "scorer_error" });
  summary(solve.output, { ...finished, verifierMode: "shared", rewards: { reward: 1 } });
  expect((await score()).issues?.[0]).toMatch(/shared mode; the task declares separate/);
  const exception = (type: string, known: boolean, hasValidReward: boolean) => ({
    ...finished,
    rewards: { reward: 0 },
    exception: { type, message: "boom", known, policy: { shouldGrade: true, hasValidReward } },
  });
  summary(solve.output, exception("AgentTimeoutError", true, true));
  expect(await score()).toMatchObject({ score: 0, invalid: false });
  expect((await score()).issues?.[0]).toMatch(/AgentTimeoutError/);
  summary(solve.output, exception("AgentAuthenticationError", true, false));
  expect(await score()).toMatchObject({ invalid: true, failure: "model_unavailable" });
  summary(solve.output, exception("EnvironmentStartTimeoutError", true, false));
  expect(await score()).toMatchObject({ invalid: true, failure: "infra" });
  summary(solve.output, exception("RuntimeError", false, true));
  expect(await score()).toMatchObject({ invalid: true, failure: "infra" });
  // Multi-step: a later step's failure without a valid reward voids the trial's reward.
  const stepFailure = {
    type: "VerifierTimeoutError",
    message: "step b verifier timed out",
    known: true,
    policy: { shouldGrade: true, hasValidReward: false },
    step: "b",
  };
  summary(solve.output, { ...finished, rewards: { reward: 1 }, exceptions: [stepFailure] });
  expect(await score()).toMatchObject({ invalid: true, failure: "scorer_error" });
  expect((await score()).issues?.[0]).toMatch(/step b: VerifierTimeoutError/);
  summary(solve.output, {
    ...finished,
    rewards: { reward: 1 },
    exceptions: [],
    rewardValid: false,
  });
  expect(await score()).toMatchObject({ invalid: true, failure: "scorer_error" });
  summary(solve.output, { state: "runner_error", error: "ImportError: harbor" });
  expect((await score()).issues?.[0]).toMatch(/did not finish: runner_error/);
});

it("refuses rewards outside [0, 1] in the Trial and verifier files", async () => {
  const r = root();
  const t = parseHarborTask(task(r, "sep", SEPARATE), "sep");
  const solve = { run: {} as Run, output: join(r, "out") };
  const finished = { state: "finished", verifierMode: "separate", exceptions: [] };
  summary(solve.output, { ...finished, rewards: { reward: 5 } });
  // Before: score 5 with maxScore 1, i.e. 500% and resolved.
  expect(await officialScore(t, "t1", solve)).toMatchObject({
    invalid: true,
    score: null,
    failure: "scorer_error",
    issues: [expect.stringMatching(/reward 5 is outside \[0, 1\]/)],
  });
  summary(solve.output, { ...finished, rewards: { reward: 0.5 } });
  expect(await officialScore(t, "t1", solve)).toMatchObject({ invalid: false, score: 0.5 });
  const verifier = join(r, "verifier");
  write(join(verifier, "reward.txt"), "5\n");
  expect(harborReward(verifier)).toMatchObject({ invalid: true, score: null });
  rmSync(join(verifier, "reward.txt"));
  write(join(verifier, "reward.json"), JSON.stringify({ reward: -1 }));
  expect(harborReward(verifier)).toMatchObject({ invalid: true, score: null });
  write(join(verifier, "reward.json"), JSON.stringify({ reward: 1 }));
  expect(harborReward(verifier)).toMatchObject({ invalid: false, score: 1 });
});

it("reads the verifier's own failure reports", async () => {
  const r = root();
  const t = parseHarborTask(task(r, "sep", SEPARATE), "sep");
  const solve = { run: {} as Run, output: join(r, "out") };
  const verifier = join(solve.output, "harbor", "t1", "verifier");
  summary(solve.output, {
    state: "finished",
    verifierMode: "separate",
    rewards: { reward: 0 },
    exceptions: [],
  });
  // Embodied First Exam reports its own infrastructure failure beside a reward of 0.
  write(join(verifier, "reward.json"), JSON.stringify({ reward: 0, infra_error: 1 }));
  expect(await officialScore(t, "t1", solve)).toMatchObject({
    invalid: true,
    score: null,
    failure: "infra",
  });
  write(join(verifier, "reward.json"), JSON.stringify({ reward: 0, grader_error: 1 }));
  expect(await officialScore(t, "t1", solve)).toMatchObject({
    invalid: true,
    failure: "scorer_error",
  });
  // TextArena's verifier writes 0 when the game server is unreachable.
  rmSync(join(verifier, "reward.json"));
  write(join(verifier, "reward.txt"), "0\n");
  write(join(verifier, "test-stdout.txt"), "✗ Could not reach game server: timed out\n");
  expect(await officialScore(t, "t1", solve)).toMatchObject({ invalid: true, failure: "infra" });
  // A plain 0 stays a valid 0.
  rmSync(join(verifier, "test-stdout.txt"));
  expect(await officialScore(t, "t1", solve)).toMatchObject({ invalid: false, score: 0 });
});

it("does not score an official Harness that stopped before any model response", async () => {
  const r = root();
  const t = parseHarborTask(task(r, "sep", SEPARATE), "sep");
  const solve = { run: {} as Run, output: join(r, "out") };
  const stopped = {
    type: "AgentTimeoutError",
    message: "Agent execution timed out after 120.0 seconds",
    known: true,
    policy: { shouldGrade: true, hasValidReward: true },
  };
  summary(solve.output, {
    state: "finished",
    verifierMode: "separate",
    rewards: { reward: 0 },
    exceptions: [stopped],
  });
  // An oracle or empty trial keeps Harbor's verdict.
  expect(await officialScore(t, "t1", solve)).toMatchObject({ invalid: false, score: 0 });
  // No readable session (a Harness Orbit has no reader for): Harbor's verdict, with the gap noted.
  expect(await officialScore(t, "t1", solve, true)).toMatchObject({
    invalid: false,
    score: 0,
    issues: expect.arrayContaining([expect.stringMatching(/no readable Agent session/)]),
  });
  const declared = {
    ...solve,
    run: {
      ...solve.run,
      transcript: {
        agent: "custom",
        home: "custom",
        source: { format: "atif" as const, glob: "trajectory.json" },
      },
    },
  };
  expect(await officialScore(t, "t1", declared, true)).toMatchObject({
    invalid: true,
    score: null,
    failure: "infra",
  });
  // A diagnostic trajectory with prior model work is still a failed workspace.
  write(
    join(r, "agent", "custom", "trajectory.json"),
    JSON.stringify({
      schema_version: "ATIF-v1.7",
      agent: { name: "miniswe", version: "fixture" },
      steps: [{ step_id: 1, source: "agent", message: "working" }],
      final_metrics: { extra: { stop_reason: "workspace_error", error: "TypeError: fixture" } },
    }),
  );
  expect(await officialScore(t, "t1", declared, true)).toMatchObject({
    invalid: true,
    score: null,
    failure: "infra",
    issues: ["Workspace Agent exited with an error"],
  });
  // A Codex session holding only the task: the endpoint never answered (the real failure: a
  // relay on a closed port kept Codex retrying until Harbor's agent limit; it was a valid 0).
  const sessions = join(r, "agent", "codex", "sessions", "2026", "12", "14");
  const row = (payload: unknown) => JSON.stringify({ type: "response_item", payload });
  const user = row({
    type: "message",
    role: "user",
    content: [{ type: "input_text", text: "task" }],
  });
  write(join(sessions, "rollout.jsonl"), `${user}\n`);
  expect(await officialScore(t, "t1", solve, true)).toMatchObject({
    invalid: true,
    score: null,
    failure: "model_unavailable",
  });
  // The model answered and the Agent ran out of time: a valid 0.
  const answer = row({
    type: "message",
    role: "assistant",
    content: [{ type: "output_text", text: "working" }],
  });
  write(join(sessions, "rollout.jsonl"), `${user}\n${answer}\n`);
  expect(await officialScore(t, "t1", solve, true)).toMatchObject({ invalid: false, score: 0 });
});

it("scores a runner-verified trial from its solve Run without a verify Run", async () => {
  const r = root();
  task(r, "sep", SEPARATE);
  const home = root();
  const paths = orbitPaths({ ORBIT_HOME: home });
  ensureHome(paths);
  const store = new Store(paths.db);
  stores.push(store);
  const runs = new RunService({ store, paths, probe: vi.fn() });
  const submitted: Run[] = [];
  vi.spyOn(runs, "submit").mockImplementation(async (spec, options) => {
    const queued = Run.parse({
      id: `run-${submitted.length + 1}`,
      spec,
      state: "queued",
      reason: null,
      exitCode: null,
      node: "fixture",
      image: null,
      containerId: null,
      lease: null,
      code: null,
      cleanup: "pending",
      note: "",
      createdAt: at,
      startedAt: null,
      endedAt: null,
    });
    store.putRun(queued);
    options?.onAccepted?.(queued);
    submitted.push(queued);
    return queued;
  });
  const registry = new BenchmarkRegistry(paths.benchmarks);
  registry.put({
    name: "fixture",
    path: r,
    adapter: "harbor",
    passEnv: ["FIXTURE_JUDGE_SETTING"],
    config: { runtime: "official", harborPython: interpreterFixture().python },
  });
  const bench = new BenchService({
    store,
    paths,
    runs,
    registry,
    self: [process.execPath, fileURLToPath(new URL("../src/bin.ts", import.meta.url))],
  });
  bench.start();
  const job = await bench.submit({
    benchmark: "fixture",
    methods: [{ name: "o", agent: "oracle" }],
  });
  await expect.poll(() => store.trials(job.id)[0]?.state, { timeout: 15_000 }).toBe("solving");
  const trial = store.trials(job.id)[0];
  expect(trial?.verification).toEqual({ by: "runner", environment: "separate" });
  const solve = submitted[0] as Run;
  expect(solve.spec.passEnv).toEqual(["FIXTURE_JUDGE_SETTING"]);
  expect(solve.spec.env).not.toHaveProperty("FIXTURE_JUDGE_SETTING");
  expect(solve.spec.command).not.toContain("FIXTURE_JUDGE_SETTING");
  write(
    join(runs.dirs(solve.id).output, "harbor", trial?.id ?? "", "orbit-harbor.json"),
    JSON.stringify({ state: "finished", verifierMode: "separate", rewards: { reward: 1 } }),
  );
  const done = {
    ...solve,
    state: "succeeded" as const,
    exitCode: 0,
    cleanup: "done" as const,
    startedAt: at,
    endedAt: at,
  };
  store.putRun(done);
  runs.emit("change", { run: done });
  await expect.poll(() => store.getTrial(trial?.id ?? "")?.state, { timeout: 15_000 }).toBe("done");
  const outcome = store.getTrial(trial?.id ?? "")?.outcome;
  expect(outcome).toMatchObject({ evaluation: "valid", score: 1, cleanup: "done" });
  expect(submitted).toHaveLength(1);
  expect(() => bench.rescore(job.id)).toThrow(/does not support rescoring/);
  bench.stop();
});

it("keeps runner verification when a restart adopts an unlinked solve", async () => {
  const r = root();
  task(r, "sep", SEPARATE);
  const paths = orbitPaths({ ORBIT_HOME: root() });
  ensureHome(paths);
  const store = new Store(paths.db);
  stores.push(store);
  const runs = new RunService({ store, paths, probe: vi.fn() });
  const submitted: Run[] = [];
  vi.spyOn(runs, "submit").mockImplementation(async (spec, options) => {
    const queued = Run.parse({
      id: `run-${submitted.length + 1}`,
      spec,
      state: "queued",
      reason: null,
      exitCode: null,
      node: "fixture",
      image: null,
      containerId: null,
      lease: null,
      code: null,
      cleanup: "pending",
      note: "",
      createdAt: at,
      startedAt: null,
      endedAt: null,
    });
    store.putRun(queued);
    options?.onAccepted?.(queued);
    submitted.push(queued);
    return queued;
  });
  const registry = new BenchmarkRegistry(paths.benchmarks);
  registry.put({
    name: "fixture",
    path: r,
    adapter: "harbor",
    config: { runtime: "official", harborPython: interpreterFixture().python },
  });
  const self = [process.execPath, fileURLToPath(new URL("../src/bin.ts", import.meta.url))];
  const first = new BenchService({ store, paths, runs, registry, self });
  first.start();
  const job = await first.submit({
    benchmark: "fixture",
    methods: [{ name: "o", agent: "oracle" }],
  });
  await expect.poll(() => store.trials(job.id)[0]?.state, { timeout: 15_000 }).toBe("solving");
  first.stop();
  // The daemon stopped after submitting the solve Run and before linking it to the trial.
  const unlinked = store.trials(job.id)[0] as Trial;
  store.putTrial({ ...unlinked, state: "pending", solveRunId: null, verification: undefined });
  const solve = submitted[0] as Run;
  expect(solve.spec.tags.verification).toBe("runner:separate");
  const restarted = new BenchService({ store, paths, runs, registry, self });
  await restarted.enforceCalibrationBudgets();
  restarted.start();
  await expect
    .poll(() => store.getTrial(unlinked.id)?.solveRunId, { timeout: 15_000 })
    .toBe(solve.id);
  expect(store.getTrial(unlinked.id)?.verification).toEqual({
    by: "runner",
    environment: "separate",
  });
  write(
    join(runs.dirs(solve.id).output, "harbor", unlinked.id, "orbit-harbor.json"),
    JSON.stringify({ state: "finished", verifierMode: "separate", rewards: { reward: 1 } }),
  );
  const done = {
    ...solve,
    state: "succeeded" as const,
    exitCode: 0,
    cleanup: "done" as const,
    startedAt: at,
    endedAt: at,
  };
  store.putRun(done);
  runs.emit("change", { run: done });
  await expect.poll(() => store.getTrial(unlinked.id)?.state, { timeout: 15_000 }).toBe("done");
  expect(store.getTrial(unlinked.id)?.outcome).toMatchObject({ evaluation: "valid", score: 1 });
  expect(submitted).toHaveLength(1);
  restarted.stop();
});

it.each([
  ["the job timeout", { timeoutMin: 10 }, undefined, 600, 47],
  ["the resources file", {}, 6, 360, 43],
])(
  "gives %s to the official agent phase and keeps the runner's Run limit",
  async (_, job: { timeoutMin?: number }, fileTimeout, agentSec, runLimit) => {
    const r = root();
    task(r, "sep", SEPARATE);
    const paths = orbitPaths({ ORBIT_HOME: root() });
    ensureHome(paths);
    const store = new Store(paths.db);
    stores.push(store);
    const runs = new RunService({ store, paths, probe: vi.fn() });
    const submitted: RunSpecInput[] = [];
    vi.spyOn(runs, "submit").mockImplementation(async (spec, options) => {
      submitted.push(spec as RunSpecInput);
      const queued = Run.parse({
        id: "run-1",
        spec,
        state: "queued",
        reason: null,
        exitCode: null,
        node: "fixture",
        image: null,
        containerId: null,
        lease: null,
        code: null,
        cleanup: "pending",
        note: "",
        createdAt: at,
        startedAt: null,
        endedAt: null,
      });
      store.putRun(queued);
      options?.onAccepted?.(queued);
      return queued;
    });
    const resources = join(r, "resources.json");
    write(
      resources,
      JSON.stringify({ version: 1, default: { timeoutMin: fileTimeout }, tasks: {} }),
    );
    const registry = new BenchmarkRegistry(paths.benchmarks);
    registry.put({
      name: "fixture",
      path: r,
      adapter: "harbor",
      config: { runtime: "official", harborPython: interpreterFixture().python },
      ...(fileTimeout ? { resources } : {}),
    });
    const self = [process.execPath, fileURLToPath(new URL("../src/bin.ts", import.meta.url))];
    const bench = new BenchService({ store, paths, runs, registry, self });
    bench.start();
    await bench.submit({ benchmark: "fixture", methods: [{ name: "o", agent: "oracle" }], ...job });
    await expect.poll(() => submitted.length, { timeout: 15_000 }).toBe(1);
    const spec = submitted[0] as RunSpecInput;
    // Both environments can take 600 s to start. Agent setup adds 360 s, verification 60 s.
    expect(spec.timeoutMin).toBe(runLimit);
    const request = JSON.parse(readFileSync(spec.command?.[3] ?? "", "utf8"));
    expect(request.agent.overrideTimeoutSec).toBe(agentSec);
    bench.stop();
  },
);

it("scopes downloads to the verifier and checks its CTRF evidence", () => {
  const script = fileURLToPath(new URL("../assets/python/orbit_harbor_trial.py", import.meta.url));
  const code = `
from pathlib import Path
import json, runpy, sys
runner = runpy.run_path(sys.argv[1])
options, check = runner["_verifier_options"], runner["_check_ctrf"]
assert options({}) == {}
config = options({"verifierProxy": "http://proxy:1234", "verifierUvMirror": "http://cache:1234"})
assert set(config) == {"verifier"}
env = config["verifier"]["env"]
assert env["HTTPS_PROXY"] == "http://proxy:1234"
assert "cache" in env["NO_PROXY"].split(",")
assert env["UV_DEFAULT_INDEX"] == "http://cache:1234/simple"
trial = Path(sys.argv[2])
report = trial / "verifier" / "ctrf.json"
report.parent.mkdir()
for cases, total in [(None, 0), ([], 0), ([{"status": "failed"}], 2)]:
    if cases is not None:
        report.write_text(json.dumps({"results": {"summary": {"tests": total}, "tests": cases}}))
    try:
        check(trial)
    except ValueError:
        continue
    raise AssertionError("accepted a missing or incomplete test report")
report.write_text(json.dumps({"results": {"summary": {"tests": 1}, "tests": [{"status": "failed"}]}}))
check(trial)
`;
  const result = spawnSync("python3", ["-I", "-B", "-c", code, script, root()], {
    encoding: "utf8",
  });
  expect(result.status, result.stderr).toBe(0);
});

// Real Harbor result models (set ORBIT_HARBOR_PYTHON to a Python with Harbor installed); no Trial runs.
describe.runIf(process.env.ORBIT_HARBOR_PYTHON)("runner summary of real Harbor results", () => {
  const script = fileURLToPath(new URL("../assets/python/orbit_harbor_trial.py", import.meta.url));
  it("prefixes the explicit Agent PATH with its supplied runtime in the connector", () => {
    const check = `
import importlib.util, sys
from types import SimpleNamespace
spec = importlib.util.spec_from_file_location("runner", sys.argv[1])
runner = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runner)
fixture = SimpleNamespace(_handoff={"env": {"PATH": "/private/bin:/bin"}, "pathDirs": ["/node/bin"]})
print(runner._connector_class()._env_script(fixture))
`;
    const r = spawnSync(process.env.ORBIT_HARBOR_PYTHON as string, ["-I", "-c", check, script], {
      encoding: "utf8",
    });
    if (r.status !== 0) throw new Error(r.stderr);
    expect(r.stdout).toContain("export PATH=/node/bin:/private/bin:/bin");
  });
  it("rejects version drift before creating a Trial", () => {
    const trialsDir = root();
    const request = join(trialsDir, "request.json");
    writeFileSync(
      request,
      JSON.stringify({ trialsDir, trialName: "fixture", harborVersion: "0.0.0-missing" }),
    );
    const result = spawnSync(process.env.ORBIT_HARBOR_PYTHON as string, ["-I", script, request]);
    expect(result.status).toBe(1);
    expect(
      JSON.parse(readFileSync(join(trialsDir, "fixture/orbit-harbor.json"), "utf8")),
    ).toMatchObject({
      state: "runner_error",
      error: expect.stringContaining("Harbor version changed"),
    });
  });
  const build = `
import importlib.util, json, sys
from datetime import datetime, timezone
from harbor.models.trial.result import ExceptionInfo, StepResult, TrialResult
from harbor.models.verifier.result import VerifierResult
spec = importlib.util.spec_from_file_location("runner", sys.argv[1])
runner = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runner)
failed = sys.argv[2] == "1"
now = datetime.now(timezone.utc)
error = ExceptionInfo(exception_type="VerifierTimeoutError", exception_message="timed out",
                      exception_traceback="", occurred_at=now)
steps = [StepResult(step_name="a", verifier_result=VerifierResult(rewards={"reward": 1})),
         StepResult(step_name="b", exception_info=error if failed else None,
                    verifier_result=None if failed else VerifierResult(rewards={"reward": 1}))]
result = TrialResult.model_construct(verifier_result=VerifierResult(rewards={"reward": 1}),
                                     verifier_environment_mode=None, exception_info=None,
                                     step_results=steps)
print(json.dumps(runner._outcome(result)))
`;
  const outcome = (failed: boolean) => {
    const r = spawnSync(
      process.env.ORBIT_HARBOR_PYTHON as string,
      ["-I", "-c", build, script, failed ? "1" : "0"],
      { encoding: "utf8" },
    );
    if (r.status !== 0) throw new Error(r.stderr);
    return JSON.parse(r.stdout);
  };

  it("voids the reward when a later step's verifier times out", async () => {
    const r = root();
    const solve = { run: {} as Run, output: join(r, "out") };
    const failed = outcome(true);
    expect(failed.rewardValid).toBe(false);
    expect(failed.exceptions).toMatchObject([{ type: "VerifierTimeoutError", step: "b" }]);
    summary(solve.output, { state: "finished", ...failed });
    expect(await officialScore(null, "t1", solve)).toMatchObject({ invalid: true, score: null });
    summary(solve.output, { state: "finished", ...outcome(false) });
    expect(await officialScore(null, "t1", solve)).toMatchObject({ invalid: false, score: 1 });
  });
});

it("admits only oracle and empty for official tasks with MCP servers or skills", () => {
  const r = root();
  const dir = task(
    r,
    "tools",
    `${SEPARATE}[[environment.mcp_servers]]
name = "tools"
transport = "stdio"
command = "true"
`,
  );
  const official = toBenchTask(parseHarborTask(dir, "tools"));
  expect(official).toMatchObject({
    supported: true,
    methodLimit: { methods: ["oracle", "empty"], reason: expect.stringMatching(/mcp_servers/) },
  });
  const spec = (agent: string) =>
    ({ tasks: ["tools"], methods: [{ name: "m", agent }] }) as unknown as BenchJobSpec;
  const byId = new Map([[official.id, official]]);
  expect(() => checkTaskMethods(spec("oracle"), byId)).not.toThrow();
  expect(() => checkTaskMethods(spec("codex"), byId)).toThrow(
    /tools does not admit method m \(codex\).*official runtime/,
  );
});

it("rejects Agents installed in a container when solves are process Runs", () => {
  const codex = builtinRegistry().get("codex");
  if (!codex) throw new Error("missing built-in codex definition");
  const installed = {
    ...codex,
    install: { kind: "install" as const, script: "npm i -g x", binary: "x" },
  } as typeof codex;
  expect(agentBlocker(installed, undefined, [], "process")).toMatch(/process Runs/);
  expect(agentBlocker(installed, undefined, [], "docker")).toBeNull();
  expect(agentBlocker(codex, undefined, [], "process")).toBeNull();
});

it("refuses different agent and verifier gpu_types under one official lease", () => {
  const r = root();
  const toml = (verifierModel: string) => `[environment]
cpus = 1
memory_mb = 1024
gpus = 1
gpu_types = ["A100"]
[verifier]
environment_mode = "separate"
[verifier.environment]
cpus = 1
memory_mb = 1024
gpus = 1
gpu_types = ["${verifierModel}"]
`;
  const differ = task(r, "differ", toml("H100"));
  const same = task(r, "same", toml("A100"));
  expect(parseHarborTask(differ, "differ").reason).toMatch(/gpu_types/);
  expect(parseHarborTask(same, "same").supported).toBe(true);
});

it("records one verifier mode per trial and refuses steps that verify differently", () => {
  const r = root();
  const steps = (a: string, b: string) => `[environment]
cpus = 1
memory_mb = 1024
[verifier]
environment_mode = "separate"
[[steps]]
name = "a"
${a}
[[steps]]
name = "b"
${b}
`;
  const shared = '[steps.verifier]\nenvironment_mode = "shared"';
  const separate = '[steps.verifier]\nenvironment_mode = "separate"';
  // Harbor's own example: the first step shares the agent environment, the second is separate.
  const mixed = parseHarborTask(task(r, "mixed", steps(shared, separate)), "mixed");
  expect(mixed).toMatchObject({
    supported: false,
    reason: expect.stringMatching(/different environment modes/),
  });
  // Steps that inherit or repeat one mode: that mode is what the trial records.
  const inherited = parseHarborTask(task(r, "inherit", steps("", "")), "inherit");
  expect(inherited).toMatchObject({ supported: true, verifier: { mode: "separate" } });
  const allShared = parseHarborTask(task(r, "shared", steps(shared, shared)), "shared");
  expect(allShared).toMatchObject({ supported: true, verifier: { mode: "shared" } });
  const own = parseHarborTask(
    task(r, "own", steps("", "[steps.verifier.environment]\ncpus = 8")),
    "own",
  );
  expect(own.reason).toMatch(/steps\.verifier\.environment/);
});

it("accepts multi-step tasks and healthchecks, rejecting unsupported environments", () => {
  const r = root();
  const dir = join(r, "tasks", "steps");
  write(
    join(dir, "task.toml"),
    `[environment]
cpus = 1
memory_mb = 1024
healthcheck = { command = "true" }
[verifier]
environment_mode = "separate"
[verifier.environment]
cpus = 2
memory_mb = 2048
[[steps]]
name = "a"
[[steps]]
name = "b"
`,
  );
  write(join(dir, "environment", "Dockerfile"), "FROM alpine:3.20\n");
  write(join(dir, "steps", "a", "instruction.md"), "a");
  write(join(dir, "steps", "b", "instruction.md"), "b");
  write(join(dir, "tests", "Dockerfile"), "FROM alpine:3.20\n");
  const official = parseHarborTask(dir, "steps");
  expect(official).toMatchObject({ supported: true, steps: 2 });
  // Earlier steps verify next to the agent environment: their demands add up.
  expect(trialResources(official)).toEqual({ cpus: 3, memGB: 4, gpus: 0 });
  write(join(r, "tasks", "broken", "task.toml"), '[environment]\nos = "windows"\n');
  write(join(r, "tasks", "broken", "environment", "Dockerfile"), "FROM x\n");
  expect(parseHarborTask(join(r, "tasks", "broken"), "broken").supported).toBe(false);
});
