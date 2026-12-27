import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  asiScore,
  modelError,
  oracleTemplate,
  parseTaskMeta,
  scorerIssues,
} from "../src/bench/adapters/asi.ts";
import { handle } from "../src/bench/adapters/handlers.ts";
import { harborAdapter } from "../src/bench/adapters/harbor/index.ts";
import { harborReward } from "../src/bench/adapters/harbor/reward.ts";
import { findHarborTasks } from "../src/bench/adapters/harbor/task.ts";
import { classify, solveVerdict } from "../src/bench/classify.ts";
import { AdapterClient, callAdapter } from "../src/bench/library/adapter-client.ts";
import {
  applyOverride,
  loadResources,
  resolveResources,
  taskOverride,
} from "../src/bench/library/resources.ts";
import { toRunSpec } from "../src/bench/run-spec.ts";
import { compareJobs, summarize } from "../src/bench/service.ts";
import { usageRow } from "../src/bench/usage.ts";
import { parseMethod } from "../src/cli/bench-jobs.ts";
import {
  AdapterRunSpec,
  type BenchJob,
  type Benchmark,
  isAgentMethod,
  isCliMethod,
  Method,
  type Run,
  RunSpec,
  type Trial,
} from "../src/contracts/index.ts";
import { rewriteDockerArgs, type ShimConfig } from "../src/executor/process/shim.ts";
import { agentCommand, agentErrorKind } from "../src/harness/index.ts";
import { requireAgent } from "../test-support/agents.ts";

const tmp = mkdtempSync(join(tmpdir(), "orbit-bench-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const write = (file: string, text: string) => {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, text);
};

describe("docker shim", () => {
  const cfg: ShimConfig = {
    realDocker: "/usr/bin/docker",
    dockerConfig: "/h/.docker",
    runId: "r1",
    homeLabel: "abc",
    gpuIds: ["GPU-1"],
    gpuMode: "gpus",
    hostNetwork: true,
    auth: null,
  };

  it("owns native runner networks and volumes without changing their restrictions", () => {
    for (const kind of ["network", "volume"])
      expect(rewriteDockerArgs([kind, "create", "--label", "native=true", "fixture"], cfg)).toEqual(
        [
          kind,
          "create",
          "--label",
          "orbit.parent=r1",
          "--label",
          "orbit.home=abc",
          "--label",
          "native=true",
          "fixture",
        ],
      );
    expect(rewriteDockerArgs(["network", "create", "--internal", "isolated"], cfg)).toContain(
      "--internal",
    );
    expect(rewriteDockerArgs(["network", "rm", "isolated"], cfg)).toEqual([
      "network",
      "rm",
      "isolated",
    ]);
  });

  it("labels containers, maps --gpus to the lease and keeps the command intact", () => {
    const out = rewriteDockerArgs(
      ["run", "--rm", "-v", "/a:/b", "--gpus", "all", "img", "--gpus", "x"],
      cfg,
    );
    const label = out.indexOf("--label");
    expect(out.slice(label, label + 6)).toEqual([
      "--label",
      "orbit.parent=r1",
      "--label",
      "orbit.home=abc",
      "--label",
      "orbit.run=",
    ]);
    expect(out).toContain('"device=GPU-1"');
    expect(out).not.toContain("all");
    // Arguments after the image belong to the container command.
    expect(out.slice(-3)).toEqual(["img", "--gpus", "x"]);
  });

  it("refuses GPUs without a lease, adds host network to builds, passes other commands", () => {
    expect(() => rewriteDockerArgs(["run", "--gpus=all", "img"], { ...cfg, gpuIds: [] })).toThrow(
      /leased no GPUs/,
    );
    expect(rewriteDockerArgs(["build", "-t", "x", "."], cfg)).toEqual([
      "build",
      "--network",
      "host",
      "-t",
      "x",
      ".",
    ]);
    expect(rewriteDockerArgs(["ps", "-a"], cfg)).toEqual(["ps", "-a"]);
  });

  it("injects the Agent CLI, credentials and PATH when the run has auth", () => {
    const out = rewriteDockerArgs(
      ["run", "img", "sh"],
      {
        ...cfg,
        auth: {
          mounts: [{ source: "/cli", target: "/orbit/cli", mode: "ro" }],
          agentDir: "/run/agent",
          env: { CODEX_HOME: "/orbit/agent/codex" },
          envFile: "/run/env",
          pathDirs: ["/orbit/cli/bin"],
        },
      },
      () => "/usr/bin:/bin",
    );
    expect(out).toContain("/cli:/orbit/cli:ro");
    expect(out).toContain("CODEX_HOME=/orbit/agent/codex");
    expect(out).toContain("/run/env");
    expect(out.find((a) => a.startsWith("PATH="))).toMatch(
      /^PATH=\/orbit\/cli\/bin.*\/usr\/bin:\/bin$/,
    );
  });

  it("prefixes the Agent's configured PATH with its mounted runtimes", () => {
    const out = rewriteDockerArgs(
      ["run", "img", "sh"],
      {
        ...cfg,
        auth: {
          mounts: [],
          agentDir: "/run/agent",
          env: { PATH: "/private/bin:/bin" },
          envFile: null,
          pathDirs: ["/orbit/cli/bin"],
        },
      },
      () => "/usr/bin:/bin",
    );
    expect(out.filter((a) => a.startsWith("PATH="))).toEqual([
      "PATH=/orbit/cli/bin:/private/bin:/bin",
    ]);
  });

  it("keeps Orbit's Agent home when a native runner sets its own home", () => {
    const out = rewriteDockerArgs(
      [
        "run",
        "-e",
        "CODEX_HOME=/codex-home",
        "--env=CLAUDE_CONFIG_DIR=/claude-home",
        "-e",
        "CLAUDE_CODE_EFFORT_LEVEL=low",
        "img",
      ],
      {
        ...cfg,
        auth: {
          mounts: [],
          agentDir: "/run/agent",
          env: {
            CODEX_HOME: "/orbit/agent/codex",
            CLAUDE_CONFIG_DIR: "/orbit/agent/claude",
            CLAUDE_CODE_EFFORT_LEVEL: "high",
          },
          envFile: null,
          pathDirs: [],
        },
      },
    );
    expect(out.indexOf("CODEX_HOME=/orbit/agent/codex")).toBeGreaterThan(
      out.indexOf("CODEX_HOME=/codex-home"),
    );
    expect(out.indexOf("CLAUDE_CONFIG_DIR=/orbit/agent/claude")).toBeGreaterThan(
      out.indexOf("--env=CLAUDE_CONFIG_DIR=/claude-home"),
    );
    expect(out.at(-1)).toBe("img");
    expect(out.indexOf("CLAUDE_CODE_EFFORT_LEVEL=low")).toBeGreaterThan(
      out.indexOf("CLAUDE_CODE_EFFORT_LEVEL=high"),
    );
  });
});

describe("harbor adapter", () => {
  const root = join(tmp, "tbs");
  const task = (name: string, toml: string, files: string[] = []) => {
    const d = join(root, "tasks", name);
    write(join(d, "task.toml"), toml);
    for (const f of ["instruction.md", "environment/Dockerfile", "tests/Dockerfile", ...files])
      write(join(d, f), "x\n");
    return d;
  };
  task(
    "sr",
    `artifacts = ["/app/out/"]
[task]
name = "symbolic regression"
[metadata]
domain = "physics"
[agent]
timeout_sec = 600
[environment]
cpus = 4
memory_mb = 8192
network_mode = "no-network"
[verifier]
environment_mode = "separate"
timeout_sec = 120
[solution.env]
SEED = 1
`,
    ["solution/solve.sh"],
  );
  task(
    "shared",
    `[environment]\nnetwork_mode = "no-network"\n[verifier]\nenvironment_mode = "shared"\ntimeout_sec = 90\n[verifier.env]\nG = "1"\n`,
    ["tests/test.sh"],
  );
  write(
    join(
      task("compose", `[verifier]\nenvironment_mode = "separate"\n`),
      "environment",
      "docker-compose.yaml",
    ),
    "services:\n  db:\n    image: postgres:16\n    volumes: [data:/var/lib/postgresql]\nvolumes:\n  data: {}\n",
  );
  // A simulator next to the Agent, as in TB-Science (a harbor-canary compose, trimmed).
  const sidecar = task(
    "sidecar",
    `artifacts = ["/app/out.json", { source = "/state/usage.json", service = "sim" }]
[environment]
cpus = 2
memory_mb = 4096
[environment.env]
SIM_URL = "http://sim:8788"
[verifier]
environment_mode = "separate"
`,
    ["environment/sim/Dockerfile"],
  );
  write(
    join(sidecar, "environment", "docker-compose.yaml"),
    `services:
  main:
    depends_on:
      sim:
        condition: service_healthy
    working_dir: /app
    command: ["sleep", "infinity"]
    networks: [default, task]
  sim:
    build:
      context: \${CONTEXT_DIR}
      dockerfile: sim/Dockerfile
    pull_policy: build
    cpus: \${CPUS:-1}
    mem_limit: 3g
    command: python3 /srv/sim.py
    read_only: true
    cap_drop: [ALL]
    networks: [task]
    healthcheck:
      test: ["CMD", "python3", "-c", "print('ok')"]
      interval: 2s
      timeout: 1500ms
      retries: 5
      start_period: 1m
networks:
  task:
    internal: true
`,
  );
  write(join(root, "tasks", "broken", "task.toml"), "not = [toml");
  // No mode and no [verifier.environment]: Harbor's default is shared.
  task("implicit-shared", `[verifier]\ntimeout_sec = 60\n`);
  // [verifier.environment] implies separate; its network defaults to public like any environment.
  task("implicit-separate", `[verifier.environment]\ncpus = 1\n`);
  // Separate without tests/Dockerfile: a fresh copy of the (prebuilt) task image, tests mounted.
  const fallback = join(root, "tasks", "fallback");
  write(
    join(fallback, "task.toml"),
    `[environment]
docker_image = "ghcr.io/x/env:1"
workdir = "/repo"
network_mode = "no-network"
[environment.env]
A = "1"
[verifier]
environment_mode = "separate"
[verifier.env]
B = "2"
`,
  );
  for (const f of ["instruction.md", "tests/test.sh"]) write(join(fallback, f), "x\n");
  task(
    "conditions",
    `[environment]
network_mode = "allowlist"
allowed_hosts = ["api.example.com"]
gpu_types = ["H100"]
mcp_servers = [{ name = "m", url = "http://m" }]
[environment.env]
KEY = "\${OPENAI_API_KEY}"
[agent]
user = "agent"
[verifier]
environment_mode = "separate"
[[verifier.collect]]
command = "true"
`,
  );
  task(
    "empty-lists",
    `mcp_servers = []\n[environment]\nmcp_servers = []\n[verifier.environment]\n`,
  );

  it("lists tasks and explains the unsupported ones", () => {
    const ts = findHarborTasks(root);
    const by = Object.fromEntries(ts.map((t) => [t.id, t]));
    expect(Object.keys(by).sort()).toEqual([
      "broken",
      "compose",
      "conditions",
      "empty-lists",
      "fallback",
      "implicit-separate",
      "implicit-shared",
      "shared",
      "sidecar",
      "sr",
    ]);
    expect(by.sr?.supported).toBe(true);
    expect(by.sr?.env).toMatchObject({ cpus: 4, memGB: 8, network: false });
    expect(by.sr?.tags).toEqual({ domain: "physics" });
    expect(by.shared?.reason).toBeNull();
    expect(by.compose?.supported).toBe(true);
    expect(by.sidecar?.compose?.services).toMatchObject([{ name: "sim", cpus: 2, memGB: 3 }]);
    expect(by.conditions?.reason).toContain("template without a default");
    expect(by.conditions?.reason).toContain("gpu_types without a GPU reservation");
    expect(by.conditions?.env.network).toBe(false);
    expect(by["implicit-shared"]?.verifier.mode).toBe("shared");
    expect(by["implicit-shared"]?.reason).toContain("tests/test.sh missing");
    expect(by["implicit-separate"]?.verifier.mode).toBe("separate");
    expect(by.fallback).toMatchObject({
      supported: true,
      verifier: { mode: "separate", network: false },
    });
    expect(by.broken?.reason).toMatch(/^task.toml:/);
    const req = { protocol: 1 as const, op: "tasks" as const };
    const reply = handle(harborAdapter, {
      ...req,
      benchmark: {
        name: "t",
        path: root,
        config: { runtime: "official", harborPython: "/fixture/python" },
      },
    });
    expect((reply as { tasks: { id: string }[] }).tasks.map((t) => t.id)).toContain("sr");
    expect(() =>
      handle(harborAdapter, {
        ...req,
        op: "solve",
        benchmark: {
          name: "t",
          path: root,
          config: { runtime: "official", harborPython: "/fixture/python" },
        },
      }),
    ).toThrow(/solve request without trial/);
  });

  it("refuses execution of old snapshots instead of switching the frozen runtime", () => {
    const snapshots: Record<string, string>[] = [
      {},
      { runtime: "orbit" },
      { runtime: "orbit", harborPython: "/fixture/python" },
    ];
    for (const config of snapshots) {
      expect(() =>
        handle(harborAdapter, {
          protocol: 1,
          op: "tasks",
          benchmark: { name: "t", path: root, config },
        }),
      ).toThrow(/retired/);
    }
  });
  it("reads rewards from reward.txt or reward.json", () => {
    const d = (n: string) => join(tmp, "reward", n);
    write(join(d("txt"), "reward.txt"), "0.75\n");
    write(join(d("json"), "reward.json"), '{"reward": 1}');
    write(join(d("single"), "reward.json"), '{"accuracy": 0.5}');
    write(join(d("bad"), "reward.txt"), "n/a");
    mkdirSync(d("none"), { recursive: true });
    expect(harborReward(d("txt"))).toMatchObject({ score: 0.75, maxScore: 1, invalid: false });
    expect(harborReward(d("json")).score).toBe(1);
    expect(harborReward(d("single")).score).toBe(0.5);
    expect(harborReward(d("bad")).invalid).toBe(true);
    expect(harborReward(d("none"))).toMatchObject({ score: null, invalid: true });
  });
});

describe("adapter Run planning", () => {
  it("lets Orbit add the Agent command, auth, env and grader secrets", () => {
    const b = {
      name: "tbs",
      adapter: "manifest",
      path: tmp,
      config: {},
      env: { B: "1" },
      passEnv: ["GRADER_KEY"],
    } as unknown as Benchmark;
    const codex = { name: "c", agent: "codex" as const, auth: "p", bundle: "/m", model: "m" };
    const oracle = { name: "oracle", agent: "oracle" as const };

    const agent = toRunSpec(
      { image: "x", network: false, agentTask: { instruction: "x\n" } },
      codex,
      b,
      "solve",
      () => requireAgent("codex"),
    );
    expect(agent.command?.slice(0, 2)).toEqual(["codex", "exec"]);
    expect(agent.command?.at(-1)).toBe("x\n");
    expect(agent).toMatchObject({ auth: "p", agentBundle: "/m", network: false, snapshot: false });
    expect(agent.env).toEqual({ B: "1" });
    expect(agent.passEnv ?? []).toEqual([]);

    const solve = toRunSpec(
      { image: "x", command: ["true"], env: { SEED: "1" } },
      oracle,
      b,
      "solve",
      () => requireAgent("codex"),
    );
    expect(solve.auth).toBeUndefined();
    expect(solve.env).toEqual({ B: "1", SEED: "1" });
    const verify = toRunSpec({ image: "x", command: ["true"] }, oracle, b, "verify", () =>
      requireAgent("codex"),
    );
    expect(verify).toMatchObject({ passEnv: ["GRADER_KEY"], priority: 1 });

    const task = { agentTask: { instruction: "go" }, image: "x" };
    const wrapped = AdapterRunSpec.parse({
      ...task,
      agentTask: { ...task.agentTask, wrapper: ["python", "/start.py"] },
    });
    const wrappedRun = toRunSpec(wrapped, codex, b, "solve", () => requireAgent("codex"));
    expect(wrappedRun.command?.slice(0, 4)).toEqual(["python", "/start.py", "codex", "exec"]);
    expect(wrappedRun.command?.at(-1)).toBe("go");
    expect(() => toRunSpec(task, oracle, b, "solve", () => requireAgent("codex"))).toThrow(
      /asked for an Agent/,
    );
    expect(() => toRunSpec(task, codex, b, "verify", () => requireAgent("codex"))).toThrow(
      /cannot ask for an Agent/,
    );
    expect(() =>
      toRunSpec({ command: ["true"] }, oracle, b, "solve", () => requireAgent("codex")),
    ).toThrow(/image/);
    expect(() =>
      toRunSpec(
        { image: "x", command: ["true"], resources: { memGb: 6 } },
        oracle,
        b,
        "solve",
        () => requireAgent("codex"),
      ),
    ).toThrow(/resources/);
    expect(AdapterRunSpec.safeParse({ command: ["true"], auth: "p" }).success).toBe(false);
    expect(AdapterRunSpec.safeParse({ image: "x" }).success).toBe(false);
    const badAfter = {
      image: "x",
      command: ["true"],
      after: { command: ["true"], timeoutMin: 1, passEnv: ["SECRET_KEY"] },
    };
    expect(AdapterRunSpec.safeParse(badAfter).success).toBe(false);
    expect(() => toRunSpec(badAfter, oracle, b, "solve", () => requireAgent("codex"))).toThrow(
      /after\.passEnv/,
    );
    expect(() =>
      toRunSpec(
        { image: "x", command: ["true"], after: { command: ["true"], timeoutMin: 1 } },
        oracle,
        b,
        "verify",
        () => requireAgent("codex"),
      ),
    ).toThrow(/after phase/);
  });
});

describe("adapter protocol", () => {
  // An external adapter: answers each op from the request, or misbehaves on demand via config.
  const script = join(tmp, "adapter.mjs");
  write(
    script,
    `#!${process.execPath}
let input = "";
process.stdin.on("data", (c) => (input += c));
process.stdin.on("end", () => {
  const req = JSON.parse(input);
  const mode = req.benchmark.config.mode;
  if (mode === "storage") {
    const id = String(process.env.ORBIT_MANIFEST_DATA_ID);
    const title = process.env.ORBIT_MANIFEST_DATA ?? null;
    return console.log(JSON.stringify({ tasks: [{ id, title, supported: true, reason: null }] }));
  }
  if (mode === "fail") { console.error("no tasks here"); process.exit(3); }
  if (mode === "garbage") return console.log("not json");
  if (mode === "sleep") return setTimeout(() => {}, 10000);
  if (mode === "secret") return console.log(JSON.stringify({ tasks: [{ id: String(process.env.SECRET_KEY), title: null, supported: true, reason: null }] }));
  if (mode === "after-pass-env") return console.log(JSON.stringify({ spec: { image: "x", command: ["true"], after: { command: ["true"], timeoutMin: 1, passEnv: ["SECRET_KEY"] } } }));
  if (process.argv[2] !== req.op) process.exit(9);
  if (req.op === "tasks")
    return console.log(JSON.stringify({ tasks: [{ id: "a", title: req.benchmark.path, supported: true, reason: null }] }));
  if (req.op === "solve") return console.log(JSON.stringify({ spec: { image: "x", agentTask: { instruction: req.trial.task } } }));
  if (req.op === "verify") return console.log(JSON.stringify({ spec: { image: "x", command: ["true"] }, issues: ["w"] }));
  console.log(JSON.stringify({ score: req.verify.run.exitCode === 0 ? 1 : 0 }));
});
`,
  );
  chmodSync(script, 0o755);
  const bench = (config: Record<string, string> = {}) =>
    ({
      name: "x",
      adapter: script,
      path: tmp,
      config,
      env: {},
      passEnv: [],
    }) as unknown as Benchmark;
  const trial = {
    id: "j.1",
    task: "a",
    method: { name: "c", agent: "codex" as const, auth: "p" },
    seed: 1,
    options: {},
    staging: tmp,
    hostNetwork: false,
  };

  it("passes the daemon's disk binding only to its built-in manifest adapter", async () => {
    const paths = { data: tmp, openedData: { data: "1:2" } };
    const input = bench({ mode: "storage" });
    for (const adapter of [input.adapter, "harbor", "asi", "manifest"]) {
      const c = new AdapterClient({ ...input, adapter }, [script], undefined, paths);
      expect((await c.tasks()).tasks[0]).toMatchObject(
        adapter === "manifest" ? { id: "1:2", title: tmp } : { id: "undefined", title: null },
      );
    }
  });

  it("runs each op with the request on stdin and validates the reply", async () => {
    const c = new AdapterClient(bench(), undefined);
    expect(await c.tasks()).toEqual({
      tasks: [{ id: "a", title: tmp, supported: true, reason: null, tags: {} }],
      metrics: [],
    });
    expect((await c.solve(trial)).spec).toMatchObject({ agentTask: { instruction: "a" } });
    const ref = { run: run({ exitCode: 0 }), output: tmp };
    expect((await c.verify(trial, ref)).issues).toEqual(["w"]);
    expect(await c.score(trial, ref, ref)).toEqual({
      score: 1,
      maxScore: 1,
      invalid: false,
      issues: [],
    });
  });

  it("reports failures, bad replies and timeouts, and keeps daemon secrets away", async () => {
    await expect(new AdapterClient(bench({ mode: "fail" }), undefined).tasks()).rejects.toThrow(
      /adapter tasks: exit 3: no tasks here/,
    );
    await expect(new AdapterClient(bench({ mode: "garbage" }), undefined).tasks()).rejects.toThrow(
      /not one JSON value/,
    );
    const req = { protocol: 1 as const, op: "tasks" as const, benchmark: bench({ mode: "sleep" }) };
    await expect(callAdapter([script], tmp, req, 300)).rejects.toThrow(/timed out/);
    process.env.SECRET_KEY = "s3cret";
    try {
      const ts = await new AdapterClient(bench({ mode: "secret" }), undefined).tasks();
      expect(ts.tasks[0]?.id).toBe("undefined");
    } finally {
      delete process.env.SECRET_KEY;
    }
    expect(() => new AdapterClient({ ...bench(), adapter: "harbor" }, undefined)).toThrow(
      /built-in adapters are not available/,
    );
    await expect(
      new AdapterClient(bench({ mode: "after-pass-env" }), undefined).verify(trial, {
        run: run({ exitCode: 0 }),
        output: tmp,
      }),
    ).rejects.toThrow(/after\.passEnv/);
  });
});

describe("ASI adapter", () => {
  it("reads the task_meta fields it needs", () => {
    const m = parseTaskMeta(`id: math.sigma
name: "Sigma" # comment
status: final
domain: math
difficulty:
  level: 3
  requires_gpu: true
output:
  files:
    - name: analysis.py
      description: x
    - name: 'results/solutions.csv'
  notes: y
`);
    expect(m).toEqual({
      id: "math.sigma",
      name: "Sigma",
      status: "final",
      domain: "math",
      requiresGpu: true,
      outputs: ["analysis.py", "results/solutions.csv"],
    });
  });

  it("builds an oracle command that copies reference outputs", () => {
    const t = oracleTemplate("/i n", ["a.py", "r/s.csv"]);
    expect(t).toContain("'/i n'/{instance_id}/reference {workspace} 'a.py' 'r/s.csv'");
  });

  it("recognizes model errors from the Agent CLI event stream", () => {
    const ev = (e: unknown) => `noise\n${JSON.stringify(e)}\n`;
    expect(modelError(ev({ type: "error", message: "401 invalid_api_key" }))).toBe(
      "model_authentication_failed",
    );
    expect(
      modelError(ev({ type: "turn.failed", error: { message: "The model x does not exist" } })),
    ).toBe("model_unavailable");
    expect(modelError(ev({ type: "error", message: "rate limited" }))).toBeNull();
    expect(modelError(null)).toBeNull();
    // Quota; reconnect notices are not the outcome, the final turn.failed is.
    const quota = "You've hit your usage limit. Try again later.";
    expect(modelError(ev({ type: "turn.failed", error: { message: quota } }))).toBe(
      "model_quota_exhausted",
    );
    const retried = [
      { type: "error", message: "Reconnecting... 1/5 (401 Unauthorized: invalid_api_key)" },
      { type: "turn.failed", error: { message: "unexpected status 401 Unauthorized" } },
    ];
    expect(modelError(retried.map((e) => JSON.stringify(e)).join("\n"))).toBe(
      "model_authentication_failed",
    );
    expect(
      modelError(JSON.stringify({ type: "error", message: "Reconnecting... 2/5 (usage limit)" })),
    ).toBeNull();
  });

  it("names why an Agent CLI could not work, and nothing else", () => {
    expect(agentErrorKind("unexpected status 401 Unauthorized: Incorrect API key")).toBe(
      "model_authentication_failed",
    );
    expect(agentErrorKind("insufficient_quota")).toBe("model_quota_exhausted");
    expect(agentErrorKind("Credit balance is too low")).toBe("model_quota_exhausted");
    expect(agentErrorKind("The 'x' model is not supported when using Codex")).toBe(
      "model_unavailable",
    );
    expect(agentErrorKind("stream disconnected before completion: Connection reset")).toBe(
      "model_unreachable",
    );
    expect(agentErrorKind("python: No module named numpy")).toBeNull();
    expect(agentErrorKind("Model metadata for x not found")).toBeNull();
    // Final errors seen from Codex and Claude Code inside runs.
    for (const [text, kind] of [
      ["workspace routing discovery failed", "model_unreachable"],
      ["workspace routing discovery timed out", "model_unreachable"],
      ["Reconnecting... waiting for network", "model_unreachable"],
      ["API Error: Connection error.", "model_unreachable"],
      [
        "unexpected status 401: Missing bearer or basic authentication in header",
        "model_authentication_failed",
      ],
      ["OAuth token has expired. Please obtain a new token", "model_authentication_failed"],
      ["You've hit your limit · resets 3pm", "model_quota_exhausted"],
      ["exceeded retry limit, last status: 429 Too Many Requests", "model_quota_exhausted"],
      ["Selected model is at capacity. Please try a different model.", "model_unavailable"],
      ['API Error: 529 {"type":"error","error":{"type":"overloaded_error"}}', "model_unavailable"],
    ])
      expect(agentErrorKind(text as string), text).toBe(kind);
    // Structured codes decide before the text; codes that do not tell leave it to the text.
    expect(agentErrorKind("boom", { http_connection_failed: { http_status_code: 401 } })).toBe(
      "model_authentication_failed",
    );
    expect(
      agentErrorKind("boom", { response_stream_disconnected: { http_status_code: null } }),
    ).toBe("model_unreachable");
    expect(agentErrorKind("boom", "usage_limit_exceeded")).toBe("model_quota_exhausted");
    expect(agentErrorKind("boom", "server_overloaded")).toBe("model_unavailable");
    expect(agentErrorKind("boom", "authentication_failed")).toBe("model_authentication_failed");
    expect(
      agentErrorKind("boom", { http_connection_failed: { http_status_code: 400 } }),
    ).toBeNull();
    expect(agentErrorKind("boom", "context_window_exceeded")).toBeNull();
    expect(agentErrorKind("boom", "other")).toBeNull();
  });

  it("finds judge and file problems inside an ASI score item", () => {
    expect(
      scorerIssues({
        gate_results: [{ scorer_name: "g", details: { error: "FileNotFoundError: pred/a.npy" } }],
        score_results: [
          { scorer_name: "judge", details: { evaluator_unavailable: true, error: "400" } },
          { scorer_name: "ok", details: { error: null } },
          { scorer_name: "m", message: "open: No such file or directory", details: null },
        ],
      }),
    ).toEqual({ judgeUnavailable: ["judge"], missingFile: ["g", "m"] });
    expect(scorerIssues({})).toEqual({ judgeUnavailable: [], missingFile: [] });
  });

  it("scores the latest attempt and marks scorer or model failures invalid", () => {
    const ctx = {
      id: "j.00001",
      task: "math.sigma",
      method: { name: "c", agent: "codex" as const, auth: "p" },
      seed: 1,
      options: {},
      staging: tmp,
      hostNetwork: false,
    };
    const solve = join(tmp, "asi-solve");
    const verify = join(tmp, "asi-verify");
    const inst = "math.sigma__seed31415";
    const native = (status: string, error = "") =>
      write(
        join(solve, "native", "math.sigma", `${inst}__b1.json`),
        JSON.stringify({
          instance_id: inst,
          prompt_level: "b1",
          status,
          agent_output: { error_message: error },
        }),
      );
    const report = (items: object[]) =>
      write(join(verify, "score.json"), JSON.stringify({ results: items }));
    const item = { instance_id: inst, prompt_level: "b1", max_score: 50 };

    expect(asiScore(ctx, solve, verify).issues).toEqual([
      "runner wrote no result for the instance",
    ]);
    native("completed");
    expect(asiScore(ctx, solve, verify).issues).toEqual(["scorer wrote no report"]);
    report([{ ...item, attempt: 1, final_score: 0 }]);
    // Nothing produced: still a valid zero, with the reason recorded.
    expect(asiScore(ctx, solve, verify)).toEqual({
      score: 0,
      maxScore: 50,
      issues: ["no declared output files produced"],
      invalid: false,
      metrics: { fullMarks: 0 },
    });
    mkdirSync(join(solve, "native", "math.sigma", `${inst}__b1.outputs`), { recursive: true });
    report([
      { ...item, attempt: 1, final_score: 10 },
      { ...item, attempt: 2, final_score: 30 },
    ]);
    expect(asiScore(ctx, solve, verify)).toEqual({
      score: 30,
      maxScore: 50,
      issues: [],
      invalid: false,
      metrics: { fullMarks: 0 },
    });
    report([{ ...item, final_score: 0, scorer_internal_error: true }]);
    expect(asiScore(ctx, solve, verify)).toMatchObject({
      invalid: true,
      issues: ["scorer_internal_error"],
    });
    native("failed", JSON.stringify({ type: "error", message: "authentication_error" }));
    report([{ ...item, final_score: 0 }]);
    expect(asiScore(ctx, solve, verify)).toMatchObject({
      invalid: true,
      issues: ["model_authentication_failed", "runner status failed"],
    });
    native("completed");
    report([
      {
        ...item,
        final_score: 20,
        score_results: [{ scorer_name: "llm", details: { evaluator_unavailable: true } }],
        gate_results: [{ scorer_name: "files", details: { error: "No such file or directory" } }],
      },
    ]);
    // A judge that could not run makes the score untrustworthy; a missing file alone is a note.
    expect(asiScore(ctx, solve, verify)).toMatchObject({
      invalid: true,
      score: 20,
      issues: ["judge unavailable: llm", "scorer could not find a file: files"],
    });
  });
});

const run = (p: Partial<Run>): Run =>
  ({
    state: "succeeded",
    startedAt: "t",
    reason: null,
    cleanup: "done",
    services: [],
    after: null,
    spec: {},
    ...p,
  }) as Run;

describe("outcome classification", () => {
  const score = { score: 1, maxScore: 1, issues: [], invalid: false };

  it.each([
    "upstream request timeout",
    "image timeout while pulling",
    "timeout after 5 min\nbackground warning",
  ])("does not infer a run deadline from unrelated error text: %s", (reason) => {
    const failed = run({ state: "failed", reason });
    expect(classify(failed, run({}), score).issues).not.toContain("solve timed out");
    expect(classify(run({}), failed, score)).toMatchObject({ evaluation: "valid", score: 1 });
    expect(usageRow("task", {}, [failed]).timeouts).toBe(0);
  });

  it("verifies failed and timed-out solves but not cancelled, lost or unstarted ones", () => {
    expect(solveVerdict(run({ state: "failed", reason: "timeout after 5 min" })).verify).toBe(true);
    expect(solveVerdict(run({ state: "cancelled" }))).toMatchObject({
      verify: false,
      evaluation: "unknown",
    });
    expect(solveVerdict(run({ state: "lost" }))).toMatchObject({
      verify: false,
      evaluation: "unknown",
    });
    expect(
      solveVerdict(run({ state: "failed", startedAt: null, reason: "build failed" })),
    ).toMatchObject({
      verify: false,
      evaluation: "invalid",
      issue: "environment failed: build failed",
    });
  });

  it("keeps execution, evaluation and cleanup apart", () => {
    const timedOut = classify(run({ state: "failed", reason: "timeout after 5 min" }), run({}), {
      ...score,
      score: 0,
    });
    expect(timedOut).toMatchObject({
      execution: "failed",
      evaluation: "valid",
      score: 0,
      issues: ["solve timed out"],
    });
    expect(classify(run({}), run({ state: "cancelled" }), null).evaluation).toBe("unknown");
    expect(classify(run({}), run({ startedAt: null }), null).evaluation).toBe("invalid");
    expect(
      classify(run({}), run({ state: "failed", reason: "timeout after 10 min" }), score).evaluation,
    ).toBe("invalid");
    expect(classify(run({}), run({}), { ...score, invalid: true }).evaluation).toBe("invalid");
    expect(classify(run({}), run({ cleanup: "failed" }), score)).toMatchObject({
      evaluation: "valid",
      cleanup: "failed",
    });
    expect(classify(run({}), null, null).evaluation).toBe("unknown");
    // The Agent could not work (credentials, quota, ...): the score is kept but not trusted.
    const agent = { kind: "model_quota_exhausted", message: "usage limit" };
    expect(classify(run({}), run({}), { ...score, score: 0 }, [], agent)).toMatchObject({
      evaluation: "invalid",
      score: 0,
      issues: ["Agent stopped: model_quota_exhausted (usage limit)"],
    });
    expect(classify(run({}), run({}), score, [], null).evaluation).toBe("valid");
    // Not verified at all: invalid with why, not unknown.
    expect(classify(run({ state: "failed" }), null, null, [], agent)).toMatchObject({
      evaluation: "invalid",
      score: null,
      issues: ["Agent stopped: model_quota_exhausted (usage limit)", "verify skipped"],
    });
  });

  it("makes an out-of-memory solve invalid and notes memory kills of a surviving run", () => {
    const usage = {
      samples: 3,
      peakMemGB: 15.9,
      peakCpus: 2,
      meanCpus: 1,
      peakGpuMemGB: null,
      oomKills: 1,
      oomKilled: true,
    };
    const spec = { resources: { memGB: 16 } } as Run["spec"];
    const oom = classify(run({ state: "failed", spec, usage }), run({}), { ...score, score: 0 });
    expect(oom).toMatchObject({ evaluation: "invalid", score: 0 });
    expect(oom.issues).toEqual(["ran out of memory (limit 16 GB, peak 15.9 GB)"]);
    const survived = classify(run({ spec, usage: { ...usage, oomKilled: false } }), run({}), score);
    expect(survived).toMatchObject({ evaluation: "valid" });
    expect(survived.issues).toEqual(["1 process(es) in the solve run killed for memory"]);
    const skipped = classify(
      run({
        state: "failed",
        reason: "timeout after 5 min",
        spec,
        usage,
        services: [{ name: "sim", containerId: "c1", failure: "unhealthy" }],
      }),
      null,
      null,
      ["adapter issue"],
      { kind: "model_unreachable", message: "connection refused" },
    );
    expect(skipped).toMatchObject({ evaluation: "invalid", score: null });
    expect(skipped.issues).toEqual([
      "adapter issue",
      "solve timed out",
      "ran out of memory (limit 16 GB, peak 15.9 GB)",
      "Agent stopped: model_unreachable (connection refused)",
      "service sim failed during the run: unhealthy",
      "verify skipped",
    ]);
  });

  it("classifies a verification done in the solve run's after phase", () => {
    const after = (state: string, reason: string | null = null) =>
      ({
        state,
        exitCode: state === "succeeded" ? 0 : null,
        reason,
        startedAt: "t",
        endedAt: "t",
      }) as Run["after"];
    const spec = { after: { command: ["true"] } } as Run["spec"];
    const solve = (a: Run["after"]) => run({ id: "s", spec, after: a });
    const ok = solve(after("succeeded"));
    expect(classify(ok, ok, score)).toMatchObject({ evaluation: "valid", score: 1 });
    const timedOutAfter = solve(after("timeout"));
    expect(classify(timedOutAfter, timedOutAfter, null)).toMatchObject({
      evaluation: "invalid",
      issues: ["verify timed out"],
    });
    const skipped = solve(after("error", "copy to /tests: no space"));
    expect(classify(skipped, skipped, null).issues).toEqual([
      "verifier did not run: copy to /tests: no space",
    ]);
  });

  it("makes a solve invalid when a service of its environment broke during the run", () => {
    const services = [
      { name: "sim", containerId: "c1", failure: "exited with code 137 (out of memory)" },
      { name: "db", containerId: "c2", failure: null },
    ];
    const o = classify(run({ services }), run({}), score);
    expect(o).toMatchObject({ evaluation: "invalid", score: 1 });
    expect(o.issues).toEqual([
      "service sim failed during the run: exited with code 137 (out of memory)",
    ]);
  });
});

describe("resources file", () => {
  const file = join(tmp, "resources.json");
  const doc = {
    version: 1,
    default: { cpus: 4, memGB: 16, gpus: 0, timeoutMin: 240 },
    tasks: {
      big: { gpus: 1, gpuMemGB: 12, memGB: 32, evidence: "trains a GNN", confidence: "high" },
    },
  };

  it("validates, merges task over default and drops the human-only fields", () => {
    write(file, JSON.stringify(doc));
    const r = loadResources(file);
    expect(taskOverride(r, "big")).toEqual({
      cpus: 4,
      memGB: 32,
      gpus: 1,
      gpuMemGB: 12,
      timeoutMin: 240,
    });
    expect(taskOverride(r, "small")).toEqual({ cpus: 4, memGB: 16, gpus: 0, timeoutMin: 240 });
    expect(() => resolveResources(r, ["small"], ["small"])).toThrow(/unknown tasks: big/);
    write(file, JSON.stringify({ ...doc, tasks: { big: { memGb: 32 } } }));
    expect(() => loadResources(file)).toThrow(/tasks\.big: .*memGb/);
    write(file, "{");
    expect(() => loadResources(file)).toThrow(/resources file/);
  });

  it("overrides the adapter's solve resources; --timeout keeps the timeout", () => {
    const spec = {
      image: "x",
      command: ["true"],
      resources: { cpus: 8, memGB: 32 },
      timeoutMin: 60,
    };
    const o = { cpus: 4, memGB: 16, gpus: 1, timeoutMin: 240 };
    expect(applyOverride(spec, o)).toMatchObject({
      resources: { cpus: 4, memGB: 16, gpus: 1 },
      timeoutMin: 240,
    });
    expect(applyOverride(spec, o, 30).timeoutMin).toBe(30);
    expect(applyOverride(spec, undefined, 30).timeoutMin).toBe(30);
    expect(applyOverride(spec, undefined)).toEqual(spec);
  });

  it("suggests from measured peaks with headroom, after OOMs and timeouts, never GPUs", () => {
    const req = { cpus: 4, memGB: 16, gpus: 1, gpuMemGB: 8, timeoutMin: 60 };
    const gpuSpec = RunSpec.parse({
      image: "alpine:latest",
      command: ["true"],
      resources: { gpus: 1 },
    });
    const measured = (u: Partial<NonNullable<Run["usage"]>>, p: Partial<Run> = {}) =>
      run({
        spec: gpuSpec,
        startedAt: "2026-01-01T00:00:00Z",
        endedAt: "2026-01-01T01:00:00Z",
        usage: {
          samples: 5,
          peakMemGB: 14,
          peakCpus: 6.5,
          meanCpus: 1,
          peakGpuMemGB: 9,
          oomKills: 0,
          oomKilled: false,
          ...u,
        },
        ...p,
      });
    const row = usageRow("t", req, [measured({}), measured({ peakMemGB: 10 })]);
    expect(row).toMatchObject({ runs: 2, peakMemGB: 14, maxMinutes: 60 });
    expect(row.suggest).toEqual({ memGB: 24, gpuMemGB: 12, cpus: 8, timeoutMin: 120 });
    const oom = usageRow("t", { ...req, memGB: 48 }, [
      measured(
        { peakMemGB: 2, oomKilled: true },
        { spec: { ...gpuSpec, resources: { ...gpuSpec.resources, memGB: 48 } } },
      ),
    ]);
    expect(oom.suggest.memGB).toBe(64);
    expect(oom.notes[0]).toMatch(/killed for memory/);
    const quiet = measured({ peakMemGB: 3, peakGpuMemGB: 0.1 });
    expect(usageRow("t", { ...req, memGB: 64 }, [quiet]).suggest.memGB).toBeUndefined();
    const small = usageRow("t", { ...req, memGB: 64 }, [
      { ...quiet, id: "quiet-1" },
      { ...quiet, id: "quiet-2" },
    ]);
    expect(small.suggest.memGB).toBe(4);
    expect(small.notes.join()).toMatch(/hardly used/);
    expect(small.suggest).not.toHaveProperty("gpus");
    const timeout = usageRow("t", req, [
      measured({}, { state: "failed", reason: "timeout after 60 min" }),
    ]);
    expect(timeout.suggest.timeoutMin).toBe(120);
    const shared = measured(
      {},
      {
        state: "failed",
        reason: "timeout after 80 min",
        endedAt: "2026-01-01T01:20:00Z",
        spec: { ...gpuSpec, timeoutMin: 80, tags: { batch_size: "8" } },
      },
    );
    const batchOnly = usageRow("t", { ...req, timeoutMin: 80 }, [shared]);
    expect(batchOnly).toMatchObject({ maxMinutes: 80, timeouts: 1 });
    expect(batchOnly.suggest.timeoutMin).toBeUndefined();
    expect(batchOnly.notes.join()).toContain("per-episode timeout advice unavailable");
    const dedicated = measured(
      {},
      {
        id: "single",
        endedAt: "2026-01-01T00:10:00Z",
        spec: { ...gpuSpec, timeoutMin: 10 },
      },
    );
    const mixed = usageRow("t", { ...req, timeoutMin: 80 }, [dedicated, shared]);
    expect(mixed.suggest).toEqual({ memGB: 24, gpuMemGB: 12, cpus: 8 });
    const sharedByPlan = { ...shared, id: "shared", spec: { ...shared.spec, tags: {} } };
    expect(
      usageRow("t", req, [dedicated, sharedByPlan], new Set(["shared"])).suggest.timeoutMin,
    ).toBeUndefined();
    expect(usageRow("t", req, [run({})]).notes).toEqual(["no measured runs"]);
    const unsampledBatch = usageRow("t", req, [{ ...shared, usage: null }]);
    expect(unsampledBatch).toMatchObject({ runs: 0, maxMinutes: 80 });
    expect(unsampledBatch.notes).toEqual([
      "shared solve timings cover the entire batch; per-episode timeout advice unavailable",
      "timed out in 1 run(s); largest affected timeout 80 min",
      "no measured runs",
    ]);
  });
});

describe("aggregation", () => {
  const trial = (task: string, method: string, ev: "valid" | "invalid" | null, s = 0): Trial => ({
    id: `${task}.${method}`,
    jobId: "j",
    task,
    method,
    seed: 1,
    state: ev ? "done" : "solving",
    solveRunId: null,
    verifyRunId: null,
    issues: [],
    outcome: ev
      ? {
          execution: "succeeded",
          evaluation: ev,
          score: s,
          maxScore: 2,
          issues: [],
          cleanup: "done",
          review: null,
        }
      : null,
    history: [],
    createdAt: "t",
    endedAt: null,
  });
  const trials = [
    trial("a", "x", "valid", 2),
    trial("b", "x", "valid", 1),
    trial("a", "y", "valid", 0),
    trial("b", "y", "invalid", 2),
    trial("c", "y", null),
  ];

  it("averages only valid trials", () => {
    const [x, y] = summarize(["x", "y"], trials);
    expect(x).toMatchObject({ trials: 2, valid: 2 });
    expect(x?.metrics.score).toMatchObject({ mean: 75, tasks: 2, trials: 2 });
    expect(y).toMatchObject({ trials: 3, valid: 1, invalid: 1, pending: 1 });
    expect(y?.metrics.score).toMatchObject({ mean: 0, tasks: 1, se: null, ci: null });
  });

  it("compares methods on all valid tasks and on paired tasks", () => {
    const job = {
      id: "j",
      spec: { methods: [{ name: "x" }, { name: "y" }] },
      metrics: [],
    } as unknown as BenchJob;
    const c = compareJobs([{ job, trials }]);
    expect(c.columns.map((x) => x.key)).toEqual(["x", "y"]);
    expect(c.rows.find((r) => r.task === "b")?.counts).toEqual({ x: "1/1", y: "0/1" });
    const st = c.stats.score;
    expect(st?.pairedTasks).toBe(1);
    expect([st?.columns.x?.all?.mean, st?.columns.x?.paired?.mean]).toEqual([75, 100]);
    expect([st?.columns.y?.all?.mean, st?.columns.y?.paired?.mean]).toEqual([0, 0]);
    expect(st?.columns.y?.diff).toMatchObject({ mean: -100, tasks: 1, se: null });
    const two = compareJobs([
      { job, trials },
      { job: { ...job, id: "k", spec: { ...job.spec, name: "rerun" } } as BenchJob, trials },
    ]);
    expect(two.columns.map((x) => x.key)).toEqual(["j/x", "j/y", "rerun/x", "rerun/y"]);
    const prompt = { originalDigest: "digest" };
    const conditions = (id: string, selected: string) => ({
      job: {
        ...job,
        id,
        spec: {
          ...job.spec,
          methods: job.spec.methods.slice(0, 1),
          taskPrompts: { a: { ...prompt, selected }, b: prompt },
        },
      } as BenchJob,
      trials,
    });
    const changed = compareJobs([conditions("one", "original"), conditions("two", "changed")]);
    expect(changed.stats.score?.pairedTaskIds).toEqual(["b"]);
    expect(changed.stats.score?.columns["two/x"]?.diff?.tasks).toBe(1);
    const named = { ...job, spec: { ...job.spec, name: "same" } } as BenchJob;
    const dup = compareJobs([
      { job: named, trials },
      { job: { ...named, id: "k" }, trials },
    ]);
    expect(dup.columns.map((x) => x.key)).toEqual(["same/x", "same/y", "k/x", "k/y"]);
  });
});

describe("methods", () => {
  it("keeps external policies separate from CLI harnesses and baseline methods", () => {
    const method = Method.parse({
      name: "gui",
      agent: "external",
      entrypoint: "policy:make_agent",
      model: "vision",
      config: { temperature: "0" },
      passEnv: ["MODEL_KEY"],
    });
    expect(isAgentMethod(method)).toBe(true);
    expect(isCliMethod(method)).toBe(false);
    expect(parseMethod("gui=external,entrypoint=policy:make_agent,model=vision")).toEqual({
      name: "gui",
      agent: "external",
      entrypoint: "policy:make_agent",
      model: "vision",
    });
    for (const bad of [
      { ...method, entrypoint: undefined },
      { ...method, auth: "p" },
      { ...method, bundle: "/bundle" },
      { ...method, passEnv: ["INVALID=ENV"] },
      { ...method, agent: "codex", auth: "p" },
      { ...method, agent: "empty" },
    ])
      expect(Method.safeParse(bad).success).toBe(false);
    expect(Method.parse({ name: "old", agent: "empty" })).toEqual({ name: "old", agent: "empty" });
    const benchmark = { env: {}, passEnv: ["GRADER_KEY"] } as Benchmark;
    const spec = { image: "gui", command: ["python", "runtime.py"], network: false };
    const solve = toRunSpec(spec, method, benchmark, "solve", () => requireAgent("codex"));
    expect(solve).toMatchObject({ passEnv: ["MODEL_KEY"], network: false, snapshot: false });
    expect(solve.auth).toBeUndefined();
    expect(solve.agentBundle).toBeUndefined();
    expect(toRunSpec(spec, method, benchmark, "verify", () => requireAgent("codex"))).toMatchObject(
      { passEnv: ["GRADER_KEY"] },
    );
    expect(() =>
      toRunSpec(
        { image: "gui", agentTask: { instruction: "go" } },
        method,
        benchmark,
        "solve",
        () => requireAgent("codex"),
      ),
    ).toThrow(/asked for an Agent/);
  });

  it("parses --method and builds Agent CLI commands", () => {
    expect(parseMethod("oracle")).toEqual({ name: "oracle", agent: "oracle" });
    expect(parseMethod("gpt=codex,auth=p,model=m,effort=high")).toEqual({
      name: "gpt",
      agent: "codex",
      auth: "p",
      model: "m",
      effort: "high",
    });
    expect(() => parseMethod("codex")).toThrow();
    expect(() => parseMethod("a=codex,foo=1")).toThrow(/unknown --method key/);
    const claude = requireAgent("claude-code");
    expect(
      agentCommand(claude, { name: "c", agent: "claude-code", auth: "p", model: "opus" }, "do"),
    ).toEqual(["claude", "-p", "--dangerously-skip-permissions", "--model", "opus", "do"]);
    expect(
      agentCommand(claude, { name: "c", agent: "claude-code", auth: "p", effort: "max" }, "do"),
    ).toEqual(["claude", "-p", "--dangerously-skip-permissions", "--effort", "max", "do"]);
  });
});

describe("review", () => {
  it("validates declared files and items, keeps unknown fields and clips long text", async () => {
    const { ScoreResult } = await import("../src/contracts/index.ts");
    const r = ScoreResult.parse({
      score: 1,
      review: {
        files: [
          {
            label: "Report",
            phase: "solve",
            path: "a/report.md",
            kind: "notebook",
            fallback: "markdown",
            extra: 1,
          },
        ],
        items: [{ criterion: "c", score: 5, reasoning: "x".repeat(30_000) }],
        details: { model: "m", attempts: 3 },
        futureField: [1, 2],
      },
    });
    expect(r.review?.files[0]).toMatchObject({ kind: "notebook", fallback: "markdown", extra: 1 });
    expect(r.review?.items[0]?.reasoning?.length).toBe(20_001);
    expect((r.review as Record<string, unknown>).futureField).toEqual([1, 2]);
    for (const path of ["/etc/passwd", "../x", "a/../../b"])
      expect(
        ScoreResult.safeParse({
          score: 1,
          review: { files: [{ label: "x", phase: "solve", path }] },
        }).success,
      ).toBe(false);
    expect(
      ScoreResult.safeParse({
        score: 1,
        review: { files: [{ label: "x", phase: "solve", path: "a", fallback: "html" }] },
      }).success,
    ).toBe(false);
    expect(ScoreResult.parse({ score: 1 }).review).toBeUndefined();
  });

  it("keeps the review on the outcome, also when the score is not trusted", () => {
    const review = { files: [], items: [{ criterion: "c" }], details: {} };
    expect(
      classify(run({}), run({}), { score: 1, maxScore: 1, issues: [], invalid: false, review })
        .review,
    ).toEqual(review);
    expect(
      classify(run({}), run({}), { score: 0, maxScore: 1, issues: [], invalid: true, review })
        .review,
    ).toEqual(review);
    expect(classify(run({}), null, null).review).toBeNull();
  });
});
