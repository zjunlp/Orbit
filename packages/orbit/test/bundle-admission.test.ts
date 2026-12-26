// Real filesystem, HTTP, CLI and SQLite; explicit Agent-version and Run-execution fakes, no inference.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { afterEach, expect, it, vi } from "vitest";
import { AuthStore } from "../src/auth/index.ts";
import { BenchmarkRegistry } from "../src/bench/library/registry.ts";
import { toRunSpec } from "../src/bench/run-spec.ts";
import { BenchService } from "../src/bench/service.ts";
import { registerBench } from "../src/cli/bench.ts";
import { OrbitClient } from "../src/client/index.ts";
import { ensureHome, orbitPaths } from "../src/config/paths.ts";
import {
  AdapterRunSpec,
  type BenchJobSubmissionInput,
  type RunSpecInput,
} from "../src/contracts/index.ts";
import { type AppDeps, createApp } from "../src/daemon/app.ts";
import { agentHomeDir, installBundle } from "../src/harness/index.ts";
import { AgentRegistry } from "../src/harness/registry.ts";
import { inspectBundle } from "../src/lib/bundle.ts";
import { stagedDirectories } from "../src/lib/creation.ts";
import { RunService } from "../src/runs/service.ts";
import { Store } from "../src/store/index.ts";
import { requireAgent } from "../test-support/agents.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const clean of cleanups.splice(0).reverse()) clean();
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "orbit-bundle-admission-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = orbitPaths({ ORBIT_HOME: join(root, "home") });
  ensureHome(paths);
  const bundle = join(root, "bundle");
  mkdirSync(bundle);
  writeFileSync(join(bundle, "AGENTS.md"), "Captured candidate instructions\n");
  const digest = inspectBundle(bundle).digest;
  const adapter = join(root, "adapter.mjs");
  writeFileSync(
    adapter,
    `#!${process.execPath}\nimport { readFileSync } from 'node:fs';\nconst r=JSON.parse(readFileSync(0,'utf8'));console.log(JSON.stringify(r.op==='tasks'?{tasks:[{id:'task',title:null,supported:true,reason:null,tags:{}}]}:{spec:{image:'fixture',agentTask:{instruction:'Explicit execution fixture'}}}));\n`,
    { mode: 0o700 },
  );
  const registry = new BenchmarkRegistry(paths.benchmarks);
  const benchmark = registry.put({ name: "fixture", path: root, adapter });
  const auth = new AuthStore(paths.auth);
  auth.put({
    name: "fixture",
    harness: "codex",
    kind: "api-key",
    secret: "explicit-fake-key-for-tests",
  });
  const agents = new AgentRegistry(paths.agents);
  vi.spyOn(agents, "info").mockImplementation(async (definition) => ({
    definition,
    available: true,
    detail: "Explicit fixture version",
    version: "fixture-1",
  }));
  const store = new Store(paths.db);
  cleanups.push(() => store.close());
  const runs = new RunService({ store, paths, auth, agents, probe: vi.fn() });
  const bench = new BenchService({ store, paths, runs, registry, auth, agents });
  bench.stop();
  cleanups.push(() => bench.stop());
  const app = createApp({
    token: "fixture",
    paths,
    runs,
    bench,
    store,
    benchmarks: registry,
    auth,
    agents,
    webDir: null,
  } as AppDeps);
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => app.request(url, init));
  const client = new OrbitClient({ url: "http://orbit.test", token: "fixture", pid: 0 });
  const method = {
    name: "candidate",
    agent: "codex",
    auth: "fixture",
    model: "fixture-model",
    bundle,
  };
  const input: BenchJobSubmissionInput = {
    benchmark: "fixture",
    methods: [method],
    expectedBundleDigests: { candidate: digest },
  };
  return { root, paths, bundle, digest, benchmark, method, input, store, runs, bench, client };
}

it("accepts an exact bundle through HTTP without persisting its submission-only guard", async () => {
  const f = fixture();
  const job = await f.client.benchSubmit(f.input);
  expect(job.revisions.candidate?.basis.bundleDigest).toBe(f.digest);
  expect(f.store.getJob(job.id)?.spec).not.toHaveProperty("expectedBundleDigests");
  expect(f.store.listRuns()).toHaveLength(0);
  const ordinary = await f.client.benchSubmit({ ...f.input, expectedBundleDigests: undefined });
  expect(ordinary.revisions.candidate?.basis.bundleDigest).toBe(f.digest);
});

it.each([
  [
    "unknown method",
    (f: ReturnType<typeof fixture>) => ({
      ...f.input,
      expectedBundleDigests: { missing: f.digest },
    }),
    "no matching method",
  ],
  [
    "non-CLI method",
    (f: ReturnType<typeof fixture>) => ({
      ...f.input,
      methods: [{ name: "candidate", agent: "empty" }],
    }),
    "requires a CLI",
  ],
  [
    "no bundle",
    (f: ReturnType<typeof fixture>) => ({
      ...f.input,
      methods: [{ ...f.method, bundle: undefined }],
    }),
    "requires a method bundle",
  ],
  [
    "digest mismatch",
    (f: ReturnType<typeof fixture>) => ({
      ...f.input,
      expectedBundleDigests: { candidate: "0".repeat(64) },
    }),
    "changed since capture",
  ],
  [
    "malformed digest",
    (f: ReturnType<typeof fixture>) => ({
      ...f.input,
      expectedBundleDigests: { candidate: "not-a-digest" },
    }),
    "pattern",
  ],
] as const)("rejects %s without creating a job, trial or Run", async (_label, input, reason) => {
  const f = fixture();
  await expect(f.client.benchSubmit(input(f))).rejects.toThrow(reason);
  expect(f.store.listJobs()).toHaveLength(0);
  expect(f.store.openTrials()).toHaveLength(0);
  expect(f.store.listRuns()).toHaveLength(0);
});

it("passes repeatable CLI digest guards to the existing submission API", async () => {
  const f = fixture();
  const command = new Command();
  const print = vi.fn();
  registerBench(command, async () => f.client, print);
  await command.parseAsync(
    [
      "bench",
      "run",
      "fixture",
      "-m",
      `candidate=codex,auth=fixture,model=fixture-model,bundle=${f.bundle}`,
      "-m",
      `second=codex,auth=fixture,model=fixture-model,bundle=${f.bundle}`,
      "--expect-bundle-digest",
      `candidate=${f.digest}`,
      "--expect-bundle-digest",
      `second=${f.digest}`,
      "--json",
    ],
    { from: "user" },
  );
  expect(f.store.listJobs()).toHaveLength(1);
  expect(f.store.listJobs()[0]?.revisions.second?.basis.bundleDigest).toBe(f.digest);
  writeFileSync(join(f.bundle, "AGENTS.md"), "Changed after capture\n");
  const retry = new Command();
  registerBench(retry, async () => f.client, vi.fn());
  await expect(
    retry.parseAsync(
      [
        "bench",
        "run",
        "fixture",
        "-m",
        `candidate=codex,auth=fixture,model=fixture-model,bundle=${f.bundle}`,
        "--expect-bundle-digest",
        `candidate=${f.digest}`,
      ],
      { from: "user" },
    ),
  ).rejects.toThrow("changed since capture");
  expect(f.store.listJobs()).toHaveLength(1);
});

it("rejects bundle drift after job admission before publishing a solve Run", async () => {
  const f = fixture();
  const job = await f.client.benchSubmit(f.input);
  const submit = vi.spyOn(f.runs, "submit");
  writeFileSync(join(f.bundle, "AGENTS.md"), "Queue-time drift\n");
  f.bench.start();
  await expect.poll(() => f.store.trials(job.id)[0]?.state).toBe("done");
  expect(f.store.trials(job.id)[0]?.outcome).toMatchObject({
    evaluation: "invalid",
    issues: expect.arrayContaining([expect.stringContaining("bundle digest changed")]),
  });
  expect(submit).not.toHaveBeenCalled();
  expect(f.store.listRuns()).toHaveLength(0);
});

it("propagates the revision digest to Run installation and refuses later directory drift", async () => {
  const f = fixture();
  const job = await f.client.benchSubmit(f.input);
  let submitted: RunSpecInput | undefined;
  vi.spyOn(f.runs, "submit").mockImplementation(async (spec) => {
    if ("requestId" in spec) throw new Error("Internal trial unexpectedly keyed");
    submitted = spec;
    throw new Error("Explicit fixture stops before Run execution");
  });
  f.bench.start();
  await expect.poll(() => f.store.trials(job.id)[0]?.state).toBe("done");
  expect(submitted).toMatchObject({ agentBundle: f.bundle, agentBundleDigest: f.digest });
  const agent = join(f.root, "agent");
  installBundle(f.bundle, agent, requireAgent("codex"), submitted?.agentBundleDigest);
  const home = agentHomeDir(requireAgent("codex"), agent);
  expect(readFileSync(join(home, "AGENTS.md"), "utf8")).toContain("Captured candidate");
  writeFileSync(join(f.bundle, "AGENTS.md"), "After Run submission\n");
  expect(() =>
    installBundle(f.bundle, agent, requireAgent("codex"), submitted?.agentBundleDigest),
  ).toThrow("bundle digest changed");
  expect(readFileSync(join(home, "AGENTS.md"), "utf8")).toContain("Captured candidate");
});

it("discards generated MCP inputs on rollback without enrolling the original bundle", () => {
  const f = fixture();
  const staging = join(f.root, "trial");
  const plan = (tools: boolean) => {
    using scope = new DisposableStack();
    const { reserve } = stagedDirectories(scope);
    return toRunSpec(
      {
        image: "fixture",
        agentTask: {
          instruction: "Fixture",
          tools: tools ? [{ name: "fixture-tool", command: ["fixture-mcp"] }] : undefined,
        },
      },
      f.method,
      f.benchmark,
      "solve",
      () => requireAgent("codex"),
      { staging, expectedBundleDigest: f.digest, onStaged: reserve },
    ).agentBundle;
  };
  expect(plan(false)).toBe(f.bundle);
  const generated = plan(true);
  if (!generated || generated === f.bundle) throw new Error("missing generated tool bundle");
  expect(existsSync(generated)).toBe(false);
  expect(inspectBundle(f.bundle).digest).toBe(f.digest);
});

it("validates the original candidate before adding MCP tools and pins the combined installation", () => {
  const f = fixture();
  const staging = join(f.root, "trial");
  const plan = () =>
    toRunSpec(
      {
        image: "fixture",
        agentTask: {
          instruction: "Fixture",
          tools: [{ name: "fixture-tool", command: ["fixture-mcp"] }],
        },
      },
      f.method,
      f.benchmark,
      "solve",
      () => requireAgent("codex"),
      { staging, expectedBundleDigest: f.digest },
    );
  const spec = plan();
  expect(spec.agentBundle).not.toBe(f.bundle);
  expect(spec.agentBundleDigest).toBe(inspectBundle(spec.agentBundle as string).digest);
  expect(spec.agentBundleDigest).not.toBe(f.digest);
  const agent = join(f.root, "agent");
  installBundle(spec.agentBundle as string, agent, requireAgent("codex"), spec.agentBundleDigest);
  const home = agentHomeDir(requireAgent("codex"), agent);
  expect(readFileSync(join(home, "config.toml"), "utf8")).toContain("fixture-mcp");
  writeFileSync(join(f.bundle, "AGENTS.md"), "MCP source drift\n");
  expect(plan).toThrow("bundle digest changed");
  writeFileSync(join(spec.agentBundle as string, "AGENTS.md"), "Combined bundle drift\n");
  expect(() =>
    installBundle(
      spec.agentBundle as string,
      join(f.root, "refused-agent"),
      requireAgent("codex"),
      spec.agentBundleDigest,
    ),
  ).toThrow("bundle digest changed");
  expect(existsSync(join(f.root, "refused-agent", "codex", "AGENTS.md"))).toBe(false);
});

it("does not let an adapter supply Orbit's installation digest", () => {
  expect(
    AdapterRunSpec.safeParse({
      image: "fixture",
      command: ["true"],
      agentBundleDigest: "a".repeat(64),
    }).success,
  ).toBe(false);
});
