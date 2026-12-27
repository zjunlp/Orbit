// The Web's Benchmarks / Agents / Methods data (design §5): identity and domains of registrations,
// method revisions, Agent capability states and evidence, the compatibility matrix and method lines.
// Explicit fixtures over the pure builders; no runs are executed.
import {
  chmodSync,
  closeSync,
  ftruncateSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { benchIdentity } from "../src/bench/catalog.ts";
import {
  agentBlocker,
  agentCatalog,
  authTests,
  compatibility,
  type JobWithSummary,
  jobRevision,
  methodLines,
  wired,
} from "../src/bench/hub.ts";
import { buildReport, summarize } from "../src/bench/summary.ts";
import {
  AdapterTasksResponse,
  type AuthProfile,
  BenchJob,
  type Benchmark,
  MethodSummary,
  type Run,
  type Trial,
} from "../src/contracts/index.ts";
import { builtinRegistry } from "../src/harness/registry.ts";
import { bundleDigest, methodBasis, revisionOf } from "../src/harness/revision.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const reg = builtinRegistry();
const def = (name: string) => {
  const d = reg.get(name);
  if (!d) throw new Error(name);
  return d;
};
const bench = (name: string, labels?: object) =>
  ({
    name,
    adapter: "/a",
    path: "/p",
    config: {},
    env: {},
    passEnv: [],
    createdAt: "",
    updatedAt: "",
    ...(labels ? { labels } : {}),
  }) as unknown as Benchmark;

it("resolves identity from labels, then the adapter, then the registration", () => {
  const caps = { identity: { id: "asi-bench", name: "ASI-Bench" } } as never;
  expect(benchIdentity(bench("asi-b2"), caps)).toEqual({
    identity: { id: "asi-bench", name: "ASI-Bench" },
    source: "adapter",
  });
  expect(
    benchIdentity(bench("asi-b2", { identity: { id: "asi", name: "ASI" } }), caps).source,
  ).toBe("label");
  const fallback = benchIdentity(bench("TB-Sci"), null);
  expect(fallback).toMatchObject({ identity: { name: "TB-Sci" }, source: "derived" });
  expect(fallback.identity.id).toMatch(/^derived-[a-f0-9]{12}$/);
  expect(benchIdentity(bench("another-name"), null).identity.id).toBe(fallback.identity.id);
  expect(benchIdentity({ ...bench("tb-sci"), path: "/other" }, null).identity.id).not.toBe(
    fallback.identity.id,
  );
});

it("hashes what a method is made of, not its name or credentials", () => {
  const d = mkdtempSync(join(tmpdir(), "orbit-bundle-"));
  dirs.push(d);
  mkdirSync(join(d, "skills"));
  writeFileSync(join(d, "AGENTS.md"), "be careful");
  writeFileSync(join(d, "skills", "a.md"), "x");
  symlinkSync("AGENTS.md", join(d, "link"));
  const first = bundleDigest(d);
  expect(bundleDigest(d)).toBe(first);
  writeFileSync(join(d, "skills", "a.md"), "y");
  expect(bundleDigest(d)).not.toBe(first);
  const m = { name: "a", agent: "codex", auth: "secret-profile", model: "m" } as never;
  const base = { authKind: "login", cliVersion: "1", bundleDigest: null };
  const r1 = revisionOf(methodBasis(m, base));
  expect(r1.revision).toMatch(/^[0-9a-f]{12}$/);
  expect(
    revisionOf(methodBasis({ ...(m as object), name: "b", auth: "other" } as never, base)),
  ).toEqual(r1);
  expect(revisionOf(methodBasis(m, { ...base, cliVersion: "2" })).revision).not.toBe(r1.revision);
  // CLI bases have no policy field, so their digests are unchanged; policies differ by snapshot.
  expect(methodBasis(m, base)).not.toHaveProperty("policyDigest");
  const policy = (checkpoint: string) =>
    ({ name: "p", agent: "policy", policyRef: "p", policySnapshot: { checkpoint } }) as never;
  const none = { authKind: null, cliVersion: null, bundleDigest: null };
  expect(revisionOf(methodBasis(policy("a"), none)).revision).not.toBe(
    revisionOf(methodBasis(policy("b"), none)).revision,
  );
  // An older job without a recorded revision gets an approximate one.
  const old = { spec: { methods: [m] }, revisions: {} } as never;
  expect(jobRevision(old, "a")).toMatchObject({ approximate: true });
  expect(
    jobRevision(
      { spec: { methods: [{ name: "e", agent: "empty" }] }, revisions: {} } as never,
      "e",
    ),
  ).toBeNull();
});

it("shows declared, wired and evidenced capabilities separately", () => {
  expect(wired(def("codex"), "mcp")).toBe(true);
  expect(wired(def("opencode"), "mcp")).toBe(false);
  expect(agentBlocker(def("opencode"), ["cli"], ["mcp"])).toMatch(/no MCP wiring/);
  expect(agentBlocker(def("opencode"), ["cli"], ["gui"])).toMatch(/needs Agent capabilities gui/);
  expect(agentBlocker(def("codex"), ["cli"], ["gui"])).toBeNull();
  expect(wired(def("codex"), "gui")).toBe(true);
  expect(agentBlocker(def("codex"), ["oracle", "empty"], [])).toMatch(/does not admit/);
  expect(agentBlocker(def("codex"), ["cli"], ["mcp"])).toBeNull();
});

const summary = (method: string, valid: number, trials = valid) =>
  ({
    method,
    trials,
    valid,
    invalid: trials - valid,
    unknown: 0,
    pending: 0,
    metrics: {},
  }) as never;
const job = (id: string, at: string, methods: object[], sums: unknown[], extra: object = {}) =>
  ({
    id,
    createdAt: at,
    state: "done",
    benchmarkSnapshot: bench("bfcl"),
    spec: {
      benchmark: "bfcl",
      tasks: ["t1", "t2"],
      methods: structuredClone(methods),
      seeds: 1,
      lineage: {},
      options: {},
    },
    revisions: {},
    capabilities: { requires: ["mcp"], methods: ["cli", "oracle", "empty"] },
    metrics: [],
    summary: sums,
    ...extra,
  }) as unknown as JobWithSummary;

it("builds the Agents page from jobs, profiles and auth tests", () => {
  const jobs = [
    job(
      "j1",
      "2026-11-06T01:00:00Z",
      [{ name: "c", agent: "codex", auth: "p" }],
      [summary("c", 3, 4)],
    ),
    job("j2", "2026-11-06T02:00:00Z", [{ name: "o", agent: "oracle" }], [summary("o", 2)], {
      spec: {
        benchmark: "bfcl",
        tasks: [],
        methods: [{ name: "o", agent: "oracle" }],
        calibration: {},
        lineage: {},
      },
    }),
    job(
      "j3",
      "2026-11-06T03:00:00Z",
      [{ name: "x", agent: "external", entrypoint: "pol:make" }],
      [summary("x", 1)],
    ),
  ];
  const profiles = [
    { name: "p", harness: "codex", kind: "login", updatedAt: "2026-11-06T02:00:00Z" },
    { name: "q", harness: "claude-code", kind: "api-key", updatedAt: "2026-11-05T00:00:00Z" },
  ] as AuthProfile[];
  const runs = [
    {
      id: "r1",
      state: "succeeded",
      createdAt: "2026-11-05T23:59:00Z",
      endedAt: "2026-11-06T00:00:00Z",
      spec: { tags: { auth: "q" } },
    },
    {
      id: "r2",
      state: "failed",
      createdAt: "2026-11-06T03:59:00Z",
      endedAt: "2026-11-06T04:00:00Z",
      spec: { tags: { auth: "q" } },
    },
    {
      id: "replaced",
      state: "succeeded",
      createdAt: "2026-11-06T01:59:00Z",
      endedAt: "2026-11-06T02:01:00Z",
      spec: { tags: { auth: "p" } },
    },
  ] as unknown as Run[];
  const tests = authTests(runs, profiles, (r) => r.state === "succeeded");
  expect(tests.get("q")).toMatchObject({ ok: false, run: "r2" });
  expect(tests.has("p")).toBe(false);
  const infos = ["codex", "claude-code", "opencode"].map((n) => ({
    definition: def(n),
    available: true,
    detail: "",
    version: null,
  }));
  const trial = { id: "j1.00002", endedAt: "2026-11-06T01:30:00Z" } as Trial;
  const c = agentCatalog(infos, jobs, profiles, tests, (j) => (j === "j1" ? trial : null));
  const codex = c.agents.find((a) => a.definition.name === "codex");
  expect(codex?.usage).toMatchObject({ jobs: 1, trials: 4, valid: 3, benchmarks: ["bfcl"] });
  expect(codex?.evidence).toMatchObject({ kind: "trial", ref: "j1.00002", benchmark: "bfcl" });
  expect(codex?.capabilities.mcp).toEqual({ declared: true, wired: true, evidence: true });
  expect(codex?.capabilities.gui).toEqual({ declared: true, wired: true, evidence: false });
  // The latest test of claude-code's profile failed and it never ran: no evidence.
  const claude = c.agents.find((a) => a.definition.name === "claude-code");
  expect(claude?.evidence).toBeNull();
  expect(claude?.profiles[0]?.test).toMatchObject({ ok: false });
  expect(c.agents.find((a) => a.definition.name === "opencode")?.capabilities.mcp).toEqual({
    declared: true,
    wired: false,
    evidence: false,
  });
  expect(c.external).toEqual([
    { entrypoint: "pol:make", benchmarks: ["bfcl"], jobs: 1, lastAt: "2026-11-06T03:00:00Z" },
  ]);
});

it("counts each Agent or external entrypoint once per job and excludes calibration usage", () => {
  const methods = [
    { name: "cli-a", agent: "codex", auth: "fixture" },
    { name: "cli-b", agent: "codex", auth: "fixture" },
    { name: "external-a", agent: "external", entrypoint: "fixture:run" },
    { name: "external-b", agent: "external", entrypoint: "fixture:run" },
  ];
  const saved = BenchJob.parse({
    id: "first",
    spec: { benchmark: "fixture", methods },
    state: "done",
    createdAt: "2026-12-01T00:00:00Z",
    endedAt: "2026-12-01T00:00:01Z",
  });
  const records = [
    BenchJob.parse({
      ...saved,
      id: "calibration",
      spec: { ...saved.spec, calibration: { rescore: false } },
      createdAt: "2026-12-03T00:00:00Z",
    }),
    BenchJob.parse({
      ...saved,
      id: "second",
      spec: { ...saved.spec, methods: [methods[0], methods[2]] },
      createdAt: "2026-12-02T00:00:00Z",
    }),
    saved,
  ].map((job) => ({
    ...job,
    summary: job.spec.methods.map((method) =>
      MethodSummary.parse({
        method: method.name,
        trials: 1,
        valid: 1,
        invalid: 0,
        unknown: 0,
        pending: 0,
        metrics: {},
      }),
    ),
  }));
  const catalog = agentCatalog(
    [{ definition: def("codex"), available: true, detail: "fixture", version: null }],
    records,
    [],
    new Map(),
    () => null,
  );
  expect(catalog.agents[0]?.usage).toEqual({
    jobs: 2,
    trials: 3,
    valid: 3,
    benchmarks: ["fixture"],
    lastAt: "2026-12-02T00:00:00Z",
  });
  expect(catalog.external).toEqual([
    { entrypoint: "fixture:run", benchmarks: ["fixture"], jobs: 2, lastAt: "2026-12-02T00:00:00Z" },
  ]);
});

function setup(name: string, caps: object | null) {
  return {
    benchmark: bench(name),
    listing: {
      at: "2026-11-06T00:00:00Z",
      data: caps
        ? AdapterTasksResponse.parse({
            capabilities: { scoreKind: "binary", rescore: "score", conditions: {}, ...caps },
            tasks: [{ id: "a", title: null, supported: true, reason: null }],
          })
        : null,
      error: null,
      refreshing: false,
    },
  };
}

it("answers which Agent can take which benchmark by the submission checks", () => {
  const entries = [
    setup("bfcl", { methods: ["cli", "oracle"], requires: ["mcp"] }),
    setup("miniwob", { methods: ["cli", "empty"], requires: ["gui"] }),
    setup("humaneval", { methods: ["oracle", "empty", "external"], requires: [] }),
    setup("asi", { methods: ["oracle", "empty", "codex", "claude-code"], requires: [] }),
    setup("new", null),
  ];
  const jobs = [
    job(
      "j1",
      "2026-11-06T01:00:00Z",
      [{ name: "c", agent: "codex", auth: "p" }],
      [summary("c", 3, 4)],
    ),
  ];
  const m = compatibility([def("codex"), def("opencode"), def("claude-code")], entries, jobs, [
    { name: "p", harness: "codex", kind: "login" },
  ] as AuthProfile[]);
  const cell = (b: string, a: string) => m.rows.find((r) => r.benchmark === b)?.cells[a];
  expect(cell("bfcl", "codex")).toMatchObject({ state: "ran", valid: 3, trials: 4, job: "j1" });
  expect(cell("bfcl", "opencode")).toMatchObject({ state: "blocked" });
  expect(cell("bfcl", "claude-code")).toMatchObject({ state: "needs-auth" });
  expect(cell("miniwob", "codex")).toEqual({ state: "allowed", eligibleTasks: 1, totalTasks: 1 });
  expect(cell("miniwob", "opencode")).toMatchObject({
    state: "blocked",
    reason: expect.stringMatching(/gui/),
  });
  expect(cell("humaneval", "codex")?.reason).toMatch(/does not admit/);
  // A native runner that names its Agents admits only those.
  expect(cell("asi", "codex")?.state).toBe("allowed");
  expect(cell("asi", "opencode")).toMatchObject({
    state: "blocked",
    reason: "the benchmark does not admit opencode",
  });
  expect(cell("new", "codex")?.state).toBe("unknown");
});

it("lines up revisions of a method and compares each with its parent on the same benchmark", () => {
  const rev = (r: string) => ({
    revision: r,
    basis: {
      agent: "codex",
      model: null,
      effort: null,
      authKind: null,
      cliVersion: null,
      bundleDigest: null,
      entrypoint: null,
      config: null,
    },
    approximate: false,
  });
  const m = [{ name: "sol", agent: "codex", auth: "p" }];
  const a = job("a", "2026-11-06T01:00:00Z", m, [summary("sol", 2)], {
    revisions: { sol: rev("aaaaaaaaaaaa") },
  });
  const b = job("b", "2026-11-06T02:00:00Z", m, [summary("sol", 2)], {
    revisions: { sol: rev("bbbbbbbbbbbb") },
    spec: {
      benchmark: "bfcl",
      tasks: ["t1"],
      methods: m,
      seeds: 1,
      options: {},
      lineage: { sol: { parent: "aaaaaaaaaaaa", note: "retry tools", informedBy: ["a.00002"] } },
    },
  });
  const trial = (job: string, task: string, score: number) =>
    ({
      id: `${job}.${task}`,
      jobId: job,
      task,
      method: "sol",
      seed: 1,
      state: "done",
      outcome: {
        evaluation: "valid",
        score,
        maxScore: 1,
        execution: "succeeded",
        issues: [],
        cleanup: "done",
        review: null,
      },
      history: [],
    }) as unknown as Trial;
  const trials: Record<string, Trial[]> = {
    a: [trial("a", "t1", 0), trial("a", "t2", 1)],
    b: [trial("b", "t1", 1)],
  };
  const [line] = methodLines([b, a], (id) => trials[id] ?? []);
  expect(line?.name).toBe("sol");
  expect(line?.revisions.map((r) => r.revision)).toEqual(["bbbbbbbbbbbb", "aaaaaaaaaaaa"]);
  const newer = line?.revisions[0];
  expect(newer?.lineage).toMatchObject({ parent: "aaaaaaaaaaaa", informedBy: ["a.00002"] });
  expect(newer?.results[0]?.versus).toMatchObject({
    revision: "aaaaaaaaaaaa",
    job: "a",
    pairedTasks: 1,
    subset: true,
  });
  expect(newer?.results[0]?.versus?.diff?.mean).toBe(100);
  expect(line?.revisions[1]?.results[0]?.versus).toBeNull();
});

it("hashes dereferenced bundle content and refuses cycles and oversized files before reading", () => {
  const root = mkdtempSync(join(tmpdir(), "orbit-bundle-links-"));
  dirs.push(root);
  const bundle = join(root, "bundle");
  const skills = join(root, "skills");
  mkdirSync(bundle);
  mkdirSync(skills);
  writeFileSync(join(skills, "instruction.md"), "first");
  symlinkSync(skills, join(bundle, "skills"));
  const first = bundleDigest(bundle);
  writeFileSync(join(skills, "instruction.md"), "second");
  expect(bundleDigest(bundle)).not.toBe(first);
  const content = bundleDigest(bundle);
  chmodSync(join(skills, "instruction.md"), 0o755);
  expect(bundleDigest(bundle)).not.toBe(content);
  symlinkSync(bundle, join(skills, "cycle"));
  expect(() => bundleDigest(bundle)).toThrow("symlink cycle");
  rmSync(join(skills, "cycle"));
  const fd = openSync(join(skills, "huge"), "w");
  ftruncateSync(fd, 65 * 1024 * 1024);
  closeSync(fd);
  expect(() => bundleDigest(bundle)).toThrow("over 64 MiB");
});

it("keeps historical evidence separate from current compatibility and links a valid job", () => {
  const d = def("codex");
  const entries = [setup("bfcl", { methods: ["cli"], requires: [] })];
  const m = [{ name: "c", agent: "codex", auth: "p" }];
  const jobs = [
    job("bad", "2026-11-06T02:00:00Z", m, [summary("c", 0, 1)]),
    job("good", "2026-11-06T01:00:00Z", m, [summary("c", 1)]),
  ];
  const profile = { name: "p", harness: "codex", kind: "api-key" } as AuthProfile;
  const cell = (definitions = [d], profiles = [profile]) =>
    compatibility(definitions, entries, jobs, profiles).rows[0]?.cells.codex;
  expect(cell()).toMatchObject({ state: "ran", job: "good", valid: 1 });
  expect(cell([d], [])).toMatchObject({ state: "needs-auth", job: "good", valid: 1 });
  expect(cell([{ ...d, auth: { ...d.auth, kinds: ["login"] } }])).toMatchObject({
    state: "needs-auth",
    job: "good",
  });
  const caps = entries[0]?.listing.data?.capabilities;
  if (!caps) throw new Error("fixture missing capabilities");
  caps.methods = ["oracle"];
  expect(cell()).toMatchObject({ state: "blocked", job: "good", valid: 1 });
});

function comparisonFixture() {
  const method = { name: "sol", agent: "codex", auth: "p", model: "m" };
  const methods = [method];
  const revision = (bundle: string) =>
    revisionOf(methodBasis(method, { authKind: "api-key", cliVersion: "1", bundleDigest: bundle }));
  const a = job("a", "2026-11-06T01:00:00Z", methods, [summary("sol", 2)], {
    revisions: { sol: revision("a") },
  });
  const b = job("b", "2026-11-06T02:00:00Z", methods, [summary("sol", 2)], {
    revisions: { sol: revision("b") },
  });
  const trial = (id: string, task: string, score: number) =>
    ({
      id: `${id}.${task}`,
      jobId: id,
      task,
      method: "sol",
      seed: 1,
      state: "done",
      solveRunId: null,
      verifyRunId: null,
      history: [],
      outcome: {
        evaluation: "valid",
        score,
        maxScore: 1,
        metrics: { latency: score * 10 },
        execution: "succeeded",
        issues: [],
        cleanup: "done",
        review: null,
      },
    }) as unknown as Trial;
  const trials = {
    a: [trial("a", "t1", 0), trial("a", "t2", 1)],
    b: [trial("b", "t1", 1), trial("b", "t2", 1)],
  };
  const read = (id: string) => trials[id as keyof typeof trials] ?? [];
  const newer = () => methodLines([a, b], read)[0]?.revisions[0]?.results[0];
  return { a, b, trials, read, newer };
}

it("skips trial reads for one Agent revision with unversioned baselines", () => {
  const f = comparisonFixture();
  f.b.revisions = { ...f.a.revisions };
  for (const j of [f.a, f.b]) {
    j.spec.methods.push({ name: "blank", agent: "empty" }, { name: "gold", agent: "oracle" });
    j.summary.push(summary("blank", 2), summary("gold", 2));
  }
  const read = vi.fn(f.read);
  const lines = methodLines([f.a, f.b], read);
  expect(read).not.toHaveBeenCalled();
  expect(lines.map((line) => line.name)).toEqual(["sol"]);
  expect(lines[0]?.revisions[0]?.results.map((r) => r.versus)).toEqual([null, null]);

  f.b.spec.lineage.sol = { parent: f.a.revisions.sol?.revision, informedBy: [] };
  const results = methodLines([f.a, f.b], read)[0]?.revisions[0]?.results;
  expect(results?.[1]?.versus?.job).toBe("a");
  delete f.b.spec.lineage.sol;
  delete f.b.revisions.sol;
  expect(f.newer()?.versus?.job).toBe("a");
});

it("compares only matching source and scoring conditions and identifies actual subsets", () => {
  const f = comparisonFixture();
  expect(f.newer()?.versus?.diff?.mean).toBe(50);
  expect(f.newer()?.metric.name).toBe("score");
  f.b.spec.options = { judge: "other" };
  expect(f.newer()?.versus).toBeNull();
  f.b.spec.options = {};
  f.a.source = { commit: "a", describe: null, dirty: false };
  f.b.source = { commit: "b", describe: null, dirty: false };
  expect(f.newer()?.versus).toBeNull();
  f.b.source = { ...f.a.source };
  expect(f.newer()?.versus).not.toBeNull();
  f.a.source.dirty = true;
  f.b.source.dirty = true;
  expect(f.newer()?.versus).toBeNull();
  f.a.source = f.b.source = null;
  f.b.spec.tasks = ["t1", "other"];
  expect(f.newer()?.versus?.subset).toBe(false);
  f.b.spec.tasks = ["t1"];
  expect(f.newer()?.versus?.subset).toBe(true);
  expect(f.newer()?.taskSet).not.toBe(
    methodLines([f.a], f.read)[0]?.revisions[0]?.results[0]?.taskSet,
  );
});

it("uses a named parent across method names without silently substituting another revision", () => {
  const f = comparisonFixture();
  const m = f.b.spec.methods[0];
  const revision = f.b.revisions.sol;
  const methodSummary = f.b.summary[0];
  if (!m || !revision || !methodSummary) throw new Error("missing fixture method");
  m.name = "derived";
  f.b.revisions.derived = revision;
  delete f.b.revisions.sol;
  methodSummary.method = "derived";
  for (const t of f.trials.b) t.method = "derived";
  f.b.spec.lineage.derived = { parent: f.a.revisions.sol?.revision, informedBy: [] };
  const result = () =>
    methodLines([f.a, f.b], f.read).find((l) => l.name === "derived")?.revisions[0]?.results[0];
  expect(result()?.versus).toMatchObject({ job: "a", method: "sol" });
  f.b.spec.lineage.derived.parent = "0123456789ab";
  expect(result()?.versus).toBeNull();
});

it("uses the selected metric and immutable report values for the report metric", () => {
  const f = comparisonFixture();
  f.a.metrics = f.b.metrics = [
    { name: "latency", label: "Latency", unit: "s", primary: true, higherIsBetter: false },
  ];
  const report = buildReport(f.b, f.trials.b, "finished", 3, f.b.createdAt);
  for (const j of [f.a, f.b]) j.summary = summarize(["sol"], f.read(j.id), j.metrics);
  const outcome = f.trials.b[0]?.outcome;
  if (!outcome) throw new Error("missing fixture outcome");
  outcome.metrics = { ...outcome.metrics, latency: 100 };
  f.b.summary = summarize(["sol"], f.trials.b, f.b.metrics);
  const reports = ({ id }: BenchJob) => (id === "b" ? [report] : []);
  const primary = methodLines([f.a, f.b], f.read, reports)[0]?.revisions[0]?.results[0];
  expect(primary).toMatchObject({ metric: { name: "latency" }, reportRevision: 3 });
  expect(primary?.summary.metrics.latency?.mean).toBe(10);
  expect(primary?.versus?.diff?.mean).toBe(5);
  const score = methodLines([f.a, f.b], f.read, reports, "score")[0]?.revisions[0]?.results[0];
  expect(score).toMatchObject({ metric: { name: "score" }, reportRevision: null });
  expect(score?.versus?.diff?.mean).toBe(50);
  expect(score?.condition).toBe(primary?.condition);
  expect(score?.taskSet).toBe(primary?.taskSet);
});

it("requires equal resource overrides on shared tasks without rejecting compatible subsets", () => {
  const f = comparisonFixture();
  f.a.resources = { t1: { memGB: 2, timeoutMin: 10 }, t2: { memGB: 4 } };
  f.b.resources = { t1: { memGB: 2, timeoutMin: 10 } };
  f.b.spec.tasks = ["t1"];
  f.trials.b = f.trials.b.filter((t) => t.task === "t1");
  expect(f.newer()?.versus).toMatchObject({ subset: true, pairedTasks: 1 });
  f.b.resources.t1 = { memGB: 3, timeoutMin: 10 };
  expect(f.newer()?.versus).toBeNull();
  f.b.resources.t1 = { memGB: 2, timeoutMin: 20 };
  expect(f.newer()?.versus).toBeNull();
  f.b.resources.t1 = { timeoutMin: 10, memGB: 2 };
  expect(f.newer()?.versus).toMatchObject({ subset: true, pairedTasks: 1 });
});

it("keeps exact versions distinct under the same legacy revision and follows an explicit parent", () => {
  const f = comparisonFixture();
  const id = (c: string) => ({
    digest: `sha256:${c.repeat(64)}`,
    parts: {},
    inexact: [],
    exact: true,
  });
  const a = f.a.revisions.sol;
  const b = f.b.revisions.sol;
  if (!a || !b) throw new Error("missing revision");
  b.revision = a.revision;
  a.identity = id("a");
  b.identity = id("b");
  f.b.spec.lineage.sol = {
    parentRef: { job: f.a.id, method: "sol", identity: id("a").digest },
    informedBy: [],
  };
  const entries = methodLines([f.a, f.b], f.read)[0]?.revisions;
  expect(entries).toHaveLength(2);
  expect(entries?.[0]?.results[0]?.versus?.job).toBe(f.a.id);
  f.b.spec.taskPrompts = { t1: { originalDigest: id("a").digest, selected: "other" } };
  expect(f.newer()?.versus).toBeNull();
  f.b.spec.taskPrompts = undefined;
  const ref = f.b.spec.lineage.sol.parentRef;
  if (!ref) throw new Error("missing parent");
  ref.job = "missing";
  expect(f.newer()?.versus).toBeNull();
});
