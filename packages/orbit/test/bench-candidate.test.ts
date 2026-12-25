// Candidate filesystem snapshots and real service admission; Run execution is not launched here.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuthStore } from "../src/auth/index.ts";
import { BenchmarkRegistry } from "../src/bench/library/registry.ts";
import { toRunSpec } from "../src/bench/run-spec.ts";
import { BenchService } from "../src/bench/service.ts";
import { planDigest } from "../src/bench/summary.ts";
import { ensureHome, orbitPaths } from "../src/config/paths.ts";
import {
  type AdapterRunSpec,
  BenchJobSpec,
  Benchmark,
  Candidate,
  CandidateRequest,
  Method,
  RunSpec,
} from "../src/contracts/index.ts";
import { methodBasis, revisionOf } from "../src/harness/revision.ts";
import { inspectCandidate } from "../src/lib/candidate.ts";
import { contentDigest } from "../src/lib/content-digest.ts";
import { RunService } from "../src/runs/service.ts";
import { Store } from "../src/store/index.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const clean of cleanups.splice(0).reverse()) clean();
  vi.restoreAllMocks();
});
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "orbit-candidate-"));
  cleanups.push(() => rmSync(root, { force: true, recursive: true }));
  const source = join(root, "source");
  mkdirSync(source);
  writeFileSync(join(source, "solve.py"), "print('fixture candidate')\n");
  const candidate = Candidate.parse({
    source,
    digest: inspectCandidate(source),
    command: ["python3", "/orbit-candidate/solve.py"],
    env: { MODEL: "fixture" },
    passEnv: ["FIXTURE_MODEL_KEY"],
    mounts: [{ source, target: "/orbit-candidate-runtime/python", mode: "ro" }],
  });
  const method = Method.parse({ name: "candidate", agent: "external", candidate });
  const benchmark = Benchmark.parse({
    name: "fixture",
    adapter: "/fixture",
    path: root,
    env: { BENCH_SETTING: "fixed" },
    passEnv: ["FIXTURE_GRADER_KEY"],
    createdAt: "2026-12-07T00:00:00Z",
    updatedAt: "2026-12-07T00:00:00Z",
  });
  const adapter: AdapterRunSpec = {
    image: "fixture",
    workdir: "/workspace",
    agentTask: {
      instruction: "Write benchmark answers to $ORBIT_OUTPUT/answers.json.",
      input: { kind: "text", questions: [{ id: "one", prompt: "Compute 2+2" }] },
      wrapper: ["fixture-setup"],
    },
  };
  const definition = vi.fn(() => {
    throw new Error("candidate must not resolve an Agent CLI");
  });
  const run = (spec = adapter, m = method) =>
    toRunSpec(spec, m, benchmark, "solve", definition, join(root, "staging"), undefined, {
      task: "one",
      seed: 3,
    });
  return { root, source, candidate, method, benchmark, adapter, definition, run };
}

describe("candidate protocol", () => {
  it("requires credential references while accepting non-secret model settings", () => {
    const { candidate } = fixture();
    for (const name of [
      "OPENAI_API_KEY",
      "ANTHROPIC_AUTH_TOKEN",
      "PASSWORD",
      "AWS_SECRET_ACCESS_KEY",
    ])
      expect(Candidate.safeParse({ ...candidate, env: { [name]: "secret" } }).success).toBe(false);
    expect(
      Candidate.safeParse({
        ...candidate,
        env: { HG_AGENT_MAX_TOKENS: "2048" },
        passEnv: ["OPENAI_API_KEY"],
      }).success,
    ).toBe(true);
  });
  it("uses portable path/content hashes and excludes caches", () => {
    const { source } = fixture();
    mkdirSync(join(source, "__pycache__"));
    writeFileSync(join(source, "__pycache__", "ignored"), "cache");
    mkdirSync(join(source, ".git"));
    writeFileSync(join(source, ".git", "config"), "private config");
    writeFileSync(join(source, "extra.pyc"), "cache");
    const entry = [
      "solve.py",
      createHash("sha256")
        .update(readFileSync(join(source, "solve.py")))
        .digest("hex"),
    ];
    const legacy = contentDigest([entry]);
    expect(inspectCandidate(source)).toBe(
      contentDigest(["orbit.candidate-source/2", [[...entry, 0]]]),
    );
    expect(() => inspectCandidate(source, undefined, legacy)).toThrow(/legacy candidate digest/);
    symlinkSync(join(source, "solve.py"), join(source, "link.py"));
    expect(() => inspectCandidate(source)).toThrow(/symlink/);
  });
  it("pins each executable bit before staging and rejects a mode-only change", () => {
    const { root, source, candidate } = fixture();
    const entry = join(source, "solve.py");
    const staged = join(root, "staged");
    chmodSync(entry, 0o755);
    const executable = inspectCandidate(source);
    expect(executable).not.toBe(candidate.digest);
    expect(() => inspectCandidate(source, staged, candidate.digest)).toThrow(/digest changed/);
    chmodSync(entry, 0o744);
    expect(inspectCandidate(source)).not.toBe(executable);
    chmodSync(entry, 0o644);
    expect(() => inspectCandidate(source, staged, executable)).toThrow(/digest changed/);
    expect(existsSync(staged)).toBe(false);
    chmodSync(entry, 0o755);
    expect(inspectCandidate(source, staged, executable)).toBe(executable);
    expect(statSync(join(staged, "solve.py")).mode & 0o111).toBe(0o111);
  });
  it("freezes source, request and solve-only settings without changing the benchmark cwd", () => {
    const f = fixture();
    const run = RunSpec.parse(f.run());
    expect(run.command).toEqual(["fixture-setup", "python3", "/orbit-candidate/solve.py"]);
    expect(run.workdir).toBe("/workspace");
    expect(run.env).toEqual({
      BENCH_SETTING: "fixed",
      MODEL: "fixture",
      ORBIT_CANDIDATE_TASK: "/orbit-candidate-task.json",
    });
    expect(run.passEnv).toEqual(["FIXTURE_MODEL_KEY"]);
    const snapshot = run.mounts.find((mount) => mount.target === "/orbit-candidate");
    const task = run.mounts.find((mount) => mount.target === "/orbit-candidate-task.json");
    assert(snapshot?.source && task?.source);
    expect(snapshot.source).not.toBe(f.source);
    const request = CandidateRequest.parse(JSON.parse(readFileSync(task.source, "utf8")));
    expect(request).toEqual({
      schema: "orbit.candidate/1",
      task_id: "one",
      seed: 3,
      instruction: f.adapter.agentTask?.instruction,
      input: f.adapter.agentTask?.input,
      workdir: "/workspace",
    });
    writeFileSync(join(f.source, "solve.py"), "changed after queueing");
    expect(readFileSync(join(snapshot.source, "solve.py"), "utf8")).toBe(
      "print('fixture candidate')\n",
    );
    expect(run.mounts.every((mount) => mount.mode === "ro")).toBe(true);
    expect(f.definition).not.toHaveBeenCalled();
    const verify = RunSpec.parse(
      toRunSpec(
        { image: "fixture", command: ["official-verifier"] },
        f.method,
        f.benchmark,
        "verify",
        f.definition,
      ),
    );
    expect(verify.mounts).toEqual([]);
    expect(verify.env).toEqual({ BENCH_SETTING: "fixed" });
    expect(verify.passEnv).toEqual(["FIXTURE_GRADER_KEY"]);
  });
  it("rejects mutation between submission and freezing", () => {
    const f = fixture();
    writeFileSync(join(f.source, "solve.py"), "changed before queueing");
    expect(() => f.run()).toThrow(/source digest changed/);
  });
  it("rejects unsupported execution shapes instead of silently invoking native evaluation", () => {
    const f = fixture();
    for (const extra of [{ backend: "process" }, { after: { command: ["grade"] } }])
      expect(() => f.run({ ...f.adapter, ...extra })).toThrow(/Docker and separate verification/);
    expect(() => f.run({ image: "fixture", command: ["native-evaluate"] })).toThrow(
      /agentTask.input/,
    );
    expect(() =>
      f.run({ ...f.adapter, mounts: [{ source: f.root, target: "/orbit-candidate", mode: "ro" }] }),
    ).toThrow(/overlap/);
    expect(() => f.run({ ...f.adapter, env: { MODEL: "benchmark-model" } })).toThrow(/conflicts/);
  });
  it("validates namespace, readonly dependencies and method separation", () => {
    const { candidate } = fixture();
    for (const target of [
      "/orbit/output",
      "/workspace",
      "/orbit-candidate",
      "/orbit-candidate-runtime/../elsewhere",
      "/orbit-candidate-runtime/x/../y",
    ])
      expect(
        Candidate.safeParse({
          ...candidate,
          mounts: [{ source: candidate.source, target, mode: "ro" }],
        }).success,
      ).toBe(false);
    expect(
      Candidate.safeParse({
        ...candidate,
        mounts: [{ source: candidate.source, target: "/orbit-candidate-runtime/x", mode: "rw" }],
      }).success,
    ).toBe(false);
    expect(Candidate.safeParse({ ...candidate, env: { ORBIT_OUTPUT: "/tmp" } }).success).toBe(
      false,
    );
    expect(Candidate.safeParse({ ...candidate, passEnv: ["ORBIT_CANDIDATE_TASK"] }).success).toBe(
      false,
    );
    expect(Method.safeParse({ name: "candidate", agent: "empty", candidate }).success).toBe(false);
    expect(
      Method.safeParse({ name: "candidate", agent: "external", candidate, entrypoint: "native" })
        .success,
    ).toBe(false);
  });
  it("includes code, argv, env and dependency references in revisions but excludes source location", () => {
    const { method } = fixture();
    assert(method.candidate);
    const revision = (m: Method) =>
      revisionOf(methodBasis(m, { authKind: null, cliVersion: null, bundleDigest: null })).revision;
    const original = revision(method);
    expect(
      revision({ ...method, candidate: { ...method.candidate, source: "/different/snapshot" } }),
    ).toBe(original);
    for (const change of [
      { digest: `sha256:${"a".repeat(64)}` },
      { command: ["different"] },
      { env: { MODEL: "different" } },
      { passEnv: ["OTHER_KEY"] },
      { mounts: [] },
    ])
      expect(revision({ ...method, candidate: { ...method.candidate, ...change } })).not.toBe(
        original,
      );
  });
});

it("admits only explicitly capable benchmarks and checks source identity before creating a job", async () => {
  const f = fixture();
  const paths = orbitPaths({ ORBIT_HOME: join(f.root, "home") });
  ensureHome(paths);
  const store = new Store(paths.db);
  const auth = new AuthStore(paths.auth);
  const runs = new RunService({ store, paths, auth, probe: vi.fn() });
  const registry = new BenchmarkRegistry(paths.benchmarks);
  const adapter = join(f.root, "adapter.mjs");
  const script = (support: boolean, kind?: string, candidateRequired?: true) => {
    const result = {
      tasks: [
        {
          id: "one",
          title: null,
          supported: true,
          reason: null,
          tags: {},
          public: { prompt: "Compute 2+2" },
        },
      ],
      capabilities: {
        methods: ["external"],
        conditions: {},
        scoreKind: "binary",
        rescore: "score",
        candidateProtocol: support ? "orbit.candidate/1" : undefined,
        candidateInputKind: kind,
        candidateRequired,
      },
    };
    return `#!${process.execPath}\nconsole.log(JSON.stringify(${JSON.stringify(result)}));\n`;
  };
  writeFileSync(adapter, script(false), { mode: 0o700 });
  registry.put({ name: "fixture", path: f.root, adapter });
  const bench = new BenchService({ store, paths, runs, registry, auth });
  bench.stop();
  cleanups.push(() => {
    bench.stop();
    store.close();
  });
  const input = { benchmark: "fixture", tasks: ["one"], methods: [f.method] };
  await expect(bench.submit(input)).rejects.toThrow(/does not support the orbit.candidate/);
  writeFileSync(adapter, script(true));
  const changed = {
    ...f.method,
    candidate: { ...f.candidate, digest: `sha256:${"a".repeat(64)}` },
  };
  await expect(bench.submit({ ...input, methods: [changed] })).rejects.toThrow(
    /source digest changed/,
  );
  const constrained = {
    ...input,
    methods: [{ ...f.method, candidate: { ...f.candidate, inputKind: "workspace" as const } }],
  };
  for (const kind of [undefined, "text"]) {
    writeFileSync(adapter, script(true, kind));
    await expect(bench.check(constrained)).rejects.toThrow(/workspace/);
    await expect(bench.submit(constrained)).rejects.toThrow(/workspace/);
  }
  const text = {
    ...input,
    methods: [{ ...f.method, candidate: { ...f.candidate, inputKind: "text" as const } }],
    taskPrompts: { one: { originalDigest: contentDigest("Compute 2+2"), selected: "Try again" } },
  };
  writeFileSync(adapter, script(true, "text", true));
  const plain = { ...input, methods: [{ name: "plain", agent: "external", entrypoint: "model" }] };
  await expect(bench.check(plain)).rejects.toThrow(/requires an orbit.candidate/);
  await expect(bench.submit(plain)).rejects.toThrow(/requires an orbit.candidate/);
  await expect(bench.check(text)).resolves.toMatchObject({ tasks: ["one"] });
  const invalid: NonNullable<BenchJobSpec["taskPrompts"]>[] = [
    {},
    { one: { originalDigest: contentDigest("stale") } },
  ];
  for (const taskPrompts of invalid) {
    await expect(bench.check({ ...text, taskPrompts })).rejects.toThrow(/prompt/i);
    await expect(bench.submit({ ...text, taskPrompts })).rejects.toThrow(/prompt/i);
  }
  writeFileSync(adapter, script(true, "workspace"));
  await expect(bench.check(constrained)).resolves.toMatchObject({ tasks: ["one"] });
  expect(store.listJobs()).toHaveLength(0);
  expect(store.listRuns()).toHaveLength(0);
  const job = await bench.submit(input);
  expect(job.revisions.candidate?.basis.candidateDigest).toMatch(/^sha256:/);
  expect(bench.job(job.id).trials).toHaveLength(1);
});

it("pins each public question and applies only that trial's prompt outside the candidate", () => {
  const f = fixture();
  const prompt = { originalDigest: contentDigest("Compute 2+2"), selected: "Retry: compute 2+2" };
  const method = { ...f.method, candidate: { ...f.candidate, inputKind: "text" as const } };
  const spec = BenchJobSpec.parse({
    benchmark: "fixture",
    methods: [method],
    tasks: ["one"],
    taskPrompts: { one: prompt },
  });
  const original = { ...spec, taskPrompts: undefined };
  expect(planDigest({ spec })).not.toEqual(planDigest({ spec: original }));
  const make = () =>
    RunSpec.parse(
      toRunSpec(
        f.adapter,
        method,
        f.benchmark,
        "solve",
        f.definition,
        join(f.root, "staging"),
        undefined,
        { task: "one", seed: 1 },
        prompt,
      ),
    );
  const task = make().mounts.find((m) => m.target === "/orbit-candidate-task.json");
  assert(task?.source);
  const request = CandidateRequest.parse(JSON.parse(readFileSync(task.source, "utf8")));
  expect(request.input).toEqual({
    kind: "text",
    questions: [{ id: "one", prompt: prompt.selected }],
  });
  expect(inspectCandidate(f.source)).toBe(f.candidate.digest);
  prompt.originalDigest = contentDigest("other");
  expect(make).toThrow(/prompt/);
});
