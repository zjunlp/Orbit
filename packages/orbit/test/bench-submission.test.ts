// Real loopback HTTP, adapter task subprocesses and SQLite; Agent version/execution are explicit fixtures.
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { type ServerType, serve } from "@hono/node-server";
import { Command } from "commander";
import { afterEach, expect, it, vi } from "vitest";
import { AuthStore } from "../src/auth/index.ts";
import { BenchmarkRegistry } from "../src/bench/registry.ts";
import { createScenario, previewScenario } from "../src/bench/scenarios.ts";
import { BenchService } from "../src/bench/service.ts";
import { TrialMachine } from "../src/bench/trials.ts";
import { registerBench } from "../src/cli/bench.ts";
import { OrbitClient } from "../src/client/index.ts";
import { ensureHome, orbitPaths } from "../src/config/paths.ts";
import { type BenchJobSubmissionInput, BenchSubmissionLookup } from "../src/contracts/index.ts";
import { type AppDeps, createApp } from "../src/daemon/app.ts";
import { AgentRegistry } from "../src/harness/registry.ts";
import { inspectBundle } from "../src/lib/bundle.ts";
import { RunService } from "../src/runs/service.ts";
import { Store } from "../src/store/index.ts";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean();
  vi.restoreAllMocks();
});
function deferred() {
  let resolve = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
async function fixture() {
  const advance = vi.spyOn(TrialMachine.prototype, "advanceAll").mockImplementation(() => {});
  const root = mkdtempSync(join(tmpdir(), "orbit-bench-submission-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = orbitPaths({ ORBIT_HOME: join(root, "home") });
  ensureHome(paths);
  const hold = join(root, "hold-admission");
  const calls = join(root, "adapter-calls");
  const adapter = join(root, "adapter.mjs");
  writeFileSync(
    adapter,
    `#!${process.execPath}\nimport {readFileSync,appendFileSync,existsSync} from 'node:fs';
const r=JSON.parse(readFileSync(0,'utf8'));
appendFileSync(${JSON.stringify(calls)}, r.op+'\\n');
while(existsSync(${JSON.stringify(hold)})) await new Promise(resolve=>setTimeout(resolve,10));
console.log(JSON.stringify({tasks:['one','two'].map(id=>({id,title:null,supported:true,reason:null,tags:{}}))}));\n`,
    { mode: 0o700 },
  );
  const registry = new BenchmarkRegistry(paths.benchmarks);
  registry.put({ name: "fixture", path: root, adapter });
  const auth = new AuthStore(paths.auth);
  auth.put({
    name: "fixture",
    harness: "codex",
    kind: "api-key",
    secret: "explicit-test-key-never-used",
  });
  const agents = new AgentRegistry(paths.agents);
  vi.spyOn(agents, "info").mockImplementation(async (definition) => ({
    definition,
    available: true,
    detail: "Explicit test version",
    version: "fixture-1",
  }));
  const bundle = join(root, "bundle");
  mkdirSync(bundle);
  writeFileSync(join(bundle, "AGENTS.md"), "Synthetic instructions\n");
  const input: BenchJobSubmissionInput = {
    requestId: randomUUID(),
    benchmark: "fixture",
    tasks: ["one", "two"],
    methods: [
      { name: "candidate", agent: "codex", auth: "fixture", model: "fixture-model", bundle },
    ],
    expectedBundleDigests: { candidate: inspectBundle(bundle).digest },
  };
  async function boot() {
    const store = new Store(paths.db);
    const runs = new RunService({ store, paths, auth, agents, probe: vi.fn() });
    const bench = new BenchService({
      store,
      paths,
      runs,
      registry,
      auth,
      agents,
      self: [process.execPath, fileURLToPath(new URL("../src/bin.ts", import.meta.url))],
    });
    bench.stop();
    const app = createApp({
      token: "fixture-token",
      paths,
      runs,
      bench,
      store,
      benchmarks: registry,
      auth,
      agents,
      webDir: null,
    } as AppDeps);
    const committed = deferred();
    const release = deferred();
    let withhold: string | null = null;
    const server = await new Promise<ServerType>((resolve) => {
      const listener = serve(
        {
          hostname: "127.0.0.1",
          port: 0,
          fetch: async (request, env) => {
            const response = await app.fetch(request, env);
            if (
              withhold &&
              request.method === "POST" &&
              new URL(request.url).pathname.endsWith(withhold)
            ) {
              withhold = null;
              committed.resolve();
              await release.promise;
            }
            return response;
          },
        },
        () => resolve(listener),
      );
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("missing fixture HTTP port");
    const url = `http://127.0.0.1:${address.port}`;
    const client = new OrbitClient({ url, token: "fixture-token", pid: 0 });
    let stopped = false;
    const stop = async () => {
      if (stopped) return;
      stopped = true;
      release.resolve();
      bench.stop();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        if ("closeAllConnections" in server) server.closeAllConnections();
      });
      store.close();
    };
    cleanups.push(stop);
    return {
      store,
      runs,
      bench,
      client,
      url,
      stop,
      committed,
      release,
      withholdResponse: (path = "/bench/jobs") => {
        withhold = path;
      },
    };
  }
  return {
    root,
    paths,
    advance,
    hold,
    calls,
    registry,
    auth,
    agents,
    bundle,
    input,
    boot,
    ...(await boot()),
  };
}
const post = (url: string, input: BenchJobSubmissionInput, folder = "", signal?: AbortSignal) =>
  fetch(`${url}/api/v1/bench/jobs?folder=${encodeURIComponent(folder)}`, {
    method: "POST",
    headers: { authorization: "Bearer fixture-token", "content-type": "application/json" },
    body: JSON.stringify(input),
    signal,
  });

it("merges concurrent requests, rejects a different in-flight body, and creates one trial matrix", async () => {
  const f = await fixture();
  writeFileSync(f.hold, "hold");
  const first = f.client.benchSubmit(f.input);
  await expect.poll(() => existsSync(f.calls)).toBe(true);
  const duplicates = Array.from({ length: 4 }, () => f.client.benchSubmit(f.input));
  const conflict = await post(f.url, { ...f.input, seeds: 2 });
  expect(conflict.status).toBe(409);
  expect((await f.client.benchSubmission(f.input.requestId as string)).job).toBeNull();
  rmSync(f.hold);
  const jobs = await Promise.all([first, ...duplicates]);
  expect(new Set(jobs.map((job) => job.id)).size).toBe(1);
  expect(f.store.listJobs()).toHaveLength(1);
  expect(f.store.trials(jobs[0]?.id as string)).toHaveLength(2);
  expect(f.store.listRuns()).toHaveLength(0);
  expect(readFileSync(f.calls, "utf8").trim().split("\n")).toEqual(["tasks"]);
});

it("recovers a committed request after its HTTP response is lost and SQLite is reopened", async () => {
  const f = await fixture();
  f.withholdResponse();
  const abort = new AbortController();
  const lost = post(f.url, f.input, "", abort.signal).catch((error: unknown) => error);
  await f.committed.promise;
  const accepted = f.store.listJobs()[0];
  expect(accepted).toBeDefined();
  abort.abort();
  expect(await lost).toBeInstanceOf(Error);
  f.release.resolve();
  await f.stop();
  writeFileSync(join(f.bundle, "AGENTS.md"), "Changed after acceptance\n");
  f.registry.remove("fixture");
  const restarted = await f.boot();
  expect((await restarted.client.benchSubmission(f.input.requestId as string)).job?.id).toBe(
    accepted?.id,
  );
  expect((await restarted.client.benchSubmit(f.input)).id).toBe(accepted?.id);
  expect(restarted.store.listJobs()).toHaveLength(1);
  expect(restarted.store.trials(accepted?.id as string)).toHaveLength(2);
  expect(restarted.store.listRuns()).toHaveLength(0);
});

it("rechecks identity in the Job transaction and removes a competing task-file directory", async () => {
  const f = await fixture();
  const second = new BenchService({
    store: f.store,
    paths: f.paths,
    runs: f.runs,
    registry: f.registry,
    auth: f.auth,
    agents: f.agents,
  });
  second.stop();
  cleanups.push(() => second.stop());
  const content = "one\ntwo\n";
  const input = {
    ...f.input,
    tasksFile: { content, sha256: createHash("sha256").update(content).digest("hex") },
  };
  writeFileSync(f.hold, "hold");
  const pending = [f.bench.submit(input), second.submit(input)];
  await expect
    .poll(() => (existsSync(f.calls) ? readFileSync(f.calls, "utf8").trim().split("\n").length : 0))
    .toBe(2);
  rmSync(f.hold);
  const [first, repeated] = await Promise.all(pending);
  expect(repeated?.id).toBe(first?.id);
  expect(f.store.listJobs()).toHaveLength(1);
  expect(f.store.openTrials()).toHaveLength(2);
  expect(readdirSync(f.paths.bench)).toEqual([first?.id]);
});

it("binds all submitted guards, task-file bytes and folder while allowing JSON key reordering", async () => {
  const f = await fixture();
  const content = "one\ntwo\n";
  const input = {
    ...f.input,
    tasksFile: { content, sha256: createHash("sha256").update(content).digest("hex") },
  };
  const job = await f.client.benchSubmit(input, "original");
  const reordered = Object.fromEntries(Object.entries(input).reverse()) as BenchJobSubmissionInput;
  expect((await f.client.benchSubmit(reordered, "original")).id).toBe(job.id);
  expect(
    (
      await f.client.benchSubmit(
        { ...input, requestId: input.requestId?.toUpperCase() },
        "original",
      )
    ).id,
  ).toBe(job.id);
  for (const body of [
    { ...input, name: "different" },
    { ...input, tasks: ["two", "one"] },
    { ...input, methods: [{ ...input.methods[0], effort: "high" }] },
    { ...input, expectedBundleDigests: { candidate: "b".repeat(64) } },
    { ...input, expectedRevisions: { candidate: "a".repeat(12) } },
    { ...input, expectedPolicyDigests: { candidate: `sha256:${"b".repeat(64)}` } },
    { ...input, expectedBenchmarkDigest: `sha256:${"b".repeat(64)}` },
    {
      ...input,
      tasksFile: {
        content: "one\r\ntwo\r\n",
        sha256: createHash("sha256").update("one\r\ntwo\r\n").digest("hex"),
      },
    },
  ] as BenchJobSubmissionInput[])
    expect((await post(f.url, body, "original")).status).toBe(409);
  expect((await post(f.url, input, "different-folder")).status).toBe(409);
  expect(f.store.listJobs()).toHaveLength(1);
  expect(f.store.openTrials()).toHaveLength(2);
  expect(readdirSync(f.paths.bench)).toEqual([job.id]);
  expect(job.spec).not.toHaveProperty("requestId");
  expect(job.submission).toMatchObject({
    requestId: input.requestId,
    payloadDigest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
  });
});

it("queries exact retained identity beyond the recent job window with auth and no-store", async () => {
  const f = await fixture();
  const job = await f.client.benchSubmit(f.input);
  for (let i = 0; i < 205; i++)
    f.store.putJob({
      ...job,
      id: `newer-${i}`,
      submission: undefined,
      createdAt: "2099-01-01T00:00:00.000Z",
    });
  expect(f.store.listJobs()).not.toContainEqual(job);
  const path = `${f.url}/api/v1/bench/submissions/${f.input.requestId}`;
  expect((await fetch(path)).status).toBe(401);
  const found = await fetch(path, { headers: { authorization: "Bearer fixture-token" } });
  expect(found.headers.get("cache-control")).toBe("no-store");
  expect(BenchSubmissionLookup.parse(await found.json()).job?.id).toBe(job.id);
  expect(await f.client.benchSubmission(randomUUID())).toEqual({ job: null });
  expect(
    (
      await fetch(`${f.url}/api/v1/bench/submissions/not-a-uuid`, {
        headers: { authorization: "Bearer fixture-token" },
      })
    ).status,
  ).toBe(400);
});

it("does not reserve rejected input and keeps submissions without request IDs independent", async () => {
  const f = await fixture();
  expect(
    (await post(f.url, { ...f.input, expectedBundleDigests: { candidate: "b".repeat(64) } }))
      .status,
  ).toBe(400);
  expect(f.store.listJobs()).toHaveLength(0);
  const accepted = await f.client.benchSubmit(f.input);
  const without = { ...f.input, requestId: undefined };
  const [first, second] = await Promise.all([
    f.client.benchSubmit(without),
    f.client.benchSubmit(without),
  ]);
  expect(new Set([accepted.id, first.id, second.id]).size).toBe(3);
  expect(first.submission).toBeUndefined();
  expect(second.submission).toBeUndefined();
});

it("ends recovery when an accepted job is explicitly deleted", async () => {
  const f = await fixture();
  const original = await f.client.benchSubmit(f.input);
  await f.bench.cancel(original.id);
  await expect
    .poll(async () => {
      try {
        await f.bench.deleteJob(original.id);
        return true;
      } catch (error) {
        if (error instanceof Error && error.message.includes("still being updated")) return false;
        throw error;
      }
    })
    .toBe(true);
  expect(await f.client.benchSubmission(f.input.requestId as string)).toEqual({ job: null });
  expect((await f.client.benchSubmit(f.input)).id).not.toBe(original.id);
});

it("retains the target request identity through consolidation but does not alias removed donors", async () => {
  const f = await fixture();
  const donor = await f.client.benchSubmit(f.input);
  const targetInput = { ...f.input, requestId: randomUUID() };
  const target = await f.client.benchSubmit(targetInput);
  f.store.consolidateJob(
    {
      ...target,
      state: "done",
      folder: "moved",
      spec: { ...target.spec, name: "renamed after acceptance" },
    },
    [],
    [donor.id],
    [],
  );
  expect(await f.client.benchSubmission(f.input.requestId as string)).toEqual({ job: null });
  const recovered = await f.client.benchSubmit(targetInput);
  expect(recovered.id).toBe(target.id);
  expect(recovered.folder).toBe("moved");
  expect(recovered.spec.name).toBe("renamed after acceptance");
  expect(recovered.submission).toEqual(target.submission);
});

it("enforces the persistent unique index after migrating an existing database", async () => {
  const f = await fixture();
  const accepted = await f.client.benchSubmit(f.input);
  const ordinary = await f.client.benchSubmit({ ...f.input, requestId: undefined });
  await f.stop();
  const old = new DatabaseSync(f.paths.db);
  old.exec(
    "DROP INDEX bench_jobs_created; DROP INDEX runs_submission; DROP INDEX bench_jobs_submission; PRAGMA user_version = 11;",
  );
  old.close();
  const restarted = await f.boot();
  expect(restarted.store.getJob(ordinary.id)).toEqual(ordinary);
  expect(restarted.store.jobBySubmission(f.input.requestId as string)).toEqual(accepted);
  expect(() => restarted.store.putJob({ ...accepted, id: "duplicate-identity" })).toThrow(/UNIQUE/);
  expect(restarted.store.migrationBackup).toBeTruthy();
  const backup = new DatabaseSync(restarted.store.migrationBackup as string, { readOnly: true });
  try {
    expect(backup.prepare("PRAGMA user_version").get()?.user_version).toBe(11);
  } finally {
    backup.close();
  }
});

it("passes request IDs through the CLI and exposes an exact recovery command", async () => {
  const f = await fixture();
  async function invoke(args: string[]) {
    const command = new Command();
    const print = vi.fn();
    registerBench(command, async () => f.client, print);
    await command.parseAsync(args, { from: "user" });
    return print;
  }
  const args = [
    "bench",
    "run",
    "fixture",
    "-m",
    "empty",
    "--request-id",
    f.input.requestId as string,
    "--json",
  ];
  await invoke(args);
  const repeated = await invoke(args);
  const render = repeated.mock.calls[0]?.[2];
  if (typeof render !== "function") throw new Error("missing CLI formatter");
  expect(render()).toContain("evaluation ");
  expect(render()).toContain(`request ${f.input.requestId}`);
  const found = await invoke(["bench", "submission", f.input.requestId as string, "--json"]);
  expect(f.store.listJobs()).toHaveLength(1);
  expect(found.mock.calls[0]?.[1].job.id).toBe(f.store.listJobs()[0]?.id);
  await expect(
    invoke(["bench", "run", "fixture", "-m", "empty", "--request-id", "invalid"]),
  ).rejects.toThrow();
  await expect(
    invoke(["bench", "run", "fixture", "-m", "empty", "--request-id", ""]),
  ).rejects.toThrow();
  expect(f.store.listJobs()).toHaveLength(1);
});

async function scenarioFixture() {
  const f = await fixture();
  const preview = previewScenario({
    template: { kind: "data-processing", tasks: 2, rows: 5 },
  });
  const created = await createScenario(
    f.paths,
    {
      name: "scenario-fixture",
      directory: join(f.root, "scenario"),
      draft: preview.draft,
      expectedDigest: preview.digest,
    },
    async () => `sha256:${"a".repeat(64)}`,
  );
  f.registry.put(created.definition);
  const request = { requestId: randomUUID(), sample: 3, expectedDigest: created.digest };
  const path = `/bench/scenarios/${created.name}/calibrate`;
  const calibrate = (body: unknown, name = created.name, signal?: AbortSignal) =>
    fetch(`${f.url}/api/v1/bench/scenarios/${name}/calibrate`, {
      method: "POST",
      headers: { authorization: "Bearer fixture-token", "content-type": "application/json" },
      body: JSON.stringify(body),
      signal,
    });
  return { ...f, created, request, path, calibrate };
}

async function replaceScenario(f: Awaited<ReturnType<typeof scenarioFixture>>) {
  const preview = previewScenario({
    template: { kind: "data-processing", tasks: 2, rows: 5, seed: 2 },
  });
  const replacement = await createScenario(
    f.paths,
    {
      name: f.created.name,
      directory: join(f.root, "scenario-replacement"),
      draft: preview.draft,
      expectedDigest: preview.digest,
    },
    async () => `sha256:${"b".repeat(64)}`, // Explicit image-resolution fixture; no Docker is used.
  );
  await f.client.benchmarkPut(replacement.definition);
  return replacement;
}

// Real adapter subprocesses need the same deadline as the daemon lifecycle tests.
it("binds ordinary scenario evaluation to the reviewed benchmark digest before writing Jobs or Runs", async () => {
  const f = await scenarioFixture();
  const reviewed = await f.client.benchInfo(f.created.name);
  expect(reviewed.capabilities?.conditions.scenarioDigest).toBe(f.created.digest);
  expect(reviewed.benchmarkDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
  expect(reviewed.benchmarkDigest).not.toBe(`sha256:${f.created.digest}`);
  const submission: BenchJobSubmissionInput = {
    requestId: randomUUID(),
    benchmark: f.created.name,
    methods: [{ name: "practice", agent: "empty" }],
    expectedBenchmarkDigest: reviewed.benchmarkDigest,
  };
  for (const wrongKind of [f.created.digest, `sha256:${f.created.digest}`]) {
    expect((await post(f.url, { ...submission, expectedBenchmarkDigest: wrongKind })).status).toBe(
      400,
    );
    expect(f.store.listJobs()).toHaveLength(0);
    expect(f.store.listRuns()).toHaveLength(0);
  }
  const replacement = await replaceScenario(f);
  const current = await f.client.benchInfo(f.created.name);
  expect(current.capabilities?.conditions.scenarioDigest).toBe(replacement.digest);
  expect(current.benchmarkDigest).not.toBe(reviewed.benchmarkDigest);
  const rejected = await post(f.url, submission);
  expect(rejected.status).toBe(400);
  expect(await rejected.json()).toMatchObject({
    error: expect.stringMatching(/environment changed since review/),
  });
  expect(f.store.listJobs()).toHaveLength(0);
  expect(f.store.openTrials()).toHaveLength(0);
  expect(f.store.listRuns()).toHaveLength(0);
  expect(await f.client.benchSubmission(submission.requestId as string)).toEqual({ job: null });
  const accepted = await f.client.benchSubmit({
    ...submission,
    expectedBenchmarkDigest: current.benchmarkDigest,
  });
  expect(accepted.benchmarkSnapshot?.config.digest).toBe(replacement.digest);
  expect(accepted.spec).not.toHaveProperty("expectedBenchmarkDigest");
  expect(accepted.spec.options.scenarioControl).toBeUndefined();
  expect(f.store.trials(accepted.id)).toHaveLength(2);
  expect(f.store.listRuns()).toHaveLength(0);
}, 30_000);

it("keeps an accepted ordinary scenario snapshot through queueing, replacement and request recovery", async () => {
  const f = await scenarioFixture();
  const reviewed = await f.client.benchInfo(f.created.name);
  const requestId = randomUUID();
  const submission: BenchJobSubmissionInput = {
    requestId,
    benchmark: f.created.name,
    methods: [{ name: "practice", agent: "empty" }],
    expectedBenchmarkDigest: reviewed.benchmarkDigest,
  };
  const accepted = await f.client.benchSubmit(submission);
  expect(accepted.benchmarkSnapshot).toEqual(reviewed.registration);
  expect(f.store.trials(accepted.id).every((trial) => trial.state === "pending")).toBe(true);
  const replacement = await replaceScenario(f);
  expect(replacement.digest).not.toBe(f.created.digest);
  expect((await f.client.benchSubmit(submission)).id).toBe(accepted.id);
  expect((await post(f.url, { ...submission, requestId: randomUUID() })).status).toBe(400);
  expect(f.store.listJobs()).toHaveLength(1);

  // Real adapter staging and Run admission, with a stopped scheduler and explicit capacity fixture.
  await f.runs.stop();
  vi.spyOn(f.runs, "resources").mockResolvedValue({
    node: f.runs.nodeName,
    probedAt: new Date().toISOString(),
    gpus: [],
    gpuError: null,
    devices: [],
    cpu: { count: 4, load1: 0, busy: 0 },
    memory: { totalGB: 8, availableGB: 8 },
    disk: { path: f.root, totalGB: 20, freeGB: 20 },
  });
  f.advance.mockRestore();
  // Both adapters run in real child processes, sequentially; wait for their persisted results.
  const pending = new Set(f.store.trials(accepted.id).map((trial) => trial.id));
  const staged = deferred();
  const putTrial = f.store.putTrial.bind(f.store);
  const observer = vi.spyOn(f.store, "putTrial").mockImplementation((trial) => {
    putTrial(trial);
    if (trial.jobId === accepted.id && trial.state !== "pending") {
      pending.delete(trial.id);
      if (!pending.size) staged.resolve();
    }
  });
  try {
    f.bench.start();
    await staged.promise;
  } finally {
    observer.mockRestore();
  }
  const stagedTrials = f.store.trials(accepted.id);
  expect(stagedTrials).toHaveLength(2);
  for (const trial of stagedTrials)
    expect(
      trial,
      JSON.stringify({ id: trial.id, issues: trial.issues, outcome: trial.outcome }),
    ).toMatchObject({ state: "solving", solveRunId: expect.any(String) });
  const queued = f.store.listRuns();
  expect(queued).toHaveLength(2);
  for (const run of queued) {
    expect(run).toMatchObject({ state: "queued", containerId: null, lease: null });
    expect(run.spec.image).toBe(f.created.image);
    const payload = run.spec.mounts.find(
      (mount) => mount.target === "/scenario/private.json",
    )?.source;
    if (!payload) throw new Error("missing frozen scenario staging payload");
    expect(JSON.parse(readFileSync(payload, "utf8")).scenarioDigest).toBe(f.created.digest);
  }
  expect(f.store.getJob(accepted.id)?.benchmarkSnapshot).toEqual(reviewed.registration);
  await f.stop();
  const restarted = await f.boot();
  const recovered = await restarted.client.benchSubmit(submission);
  expect(recovered.id).toBe(accepted.id);
  expect(recovered.benchmarkSnapshot).toEqual(reviewed.registration);
  expect((await restarted.client.benchSubmission(requestId)).job?.id).toBe(accepted.id);
  expect(restarted.store.listJobs()).toHaveLength(1);
  expect(restarted.store.listRuns()).toEqual(queued);
  expect((await post(restarted.url, { ...submission, requestId: randomUUID() })).status).toBe(400);
  expect(
    (
      await post(restarted.url, {
        ...submission,
        expectedBenchmarkDigest: `sha256:${"c".repeat(64)}`,
      })
    ).status,
  ).toBe(409);
  expect(restarted.store.listJobs()).toHaveLength(1);
  expect(restarted.store.listRuns()).toEqual(queued);
}, 30_000);

it("rejects unreviewed scenario versions before admission and keeps legacy calibration requests compatible", async () => {
  const f = await scenarioFixture();
  expect((await fetch(`${f.url}/api/v1${f.path}`, { method: "POST", body: "{}" })).status).toBe(
    401,
  );
  for (const request of [
    { ...f.request, expectedDigest: "b".repeat(64) },
    { expectedDigest: "b".repeat(64) },
    { requestId: f.request.requestId },
    { ...f.request, requestId: "" },
    { ...f.request, expectedDigest: "invalid" },
  ])
    expect((await f.calibrate(request)).status).toBe(400);
  expect(f.store.listJobs()).toHaveLength(0);
  expect(f.store.listRuns()).toHaveLength(0);
  expect(await f.client.benchSubmission(f.request.requestId)).toEqual({ job: null });
  const first = await f.calibrate(f.request);
  expect(first.status).toBe(201);
  expect(first.headers.get("cache-control")).toBe("no-store");
  const [legacy, repeated] = await Promise.all([
    f.client.scenarioCalibrate(f.created.name),
    f.client.scenarioCalibrate(f.created.name),
  ]);
  expect(legacy.id).not.toBe(repeated.id);
  expect(legacy.submission).toBeUndefined();
  expect(repeated.submission).toBeUndefined();
}, 30_000);

it("coalesces scenario requests before reading mutable inputs and binds the complete calibration request", async () => {
  const f = await scenarioFixture();
  const entered = deferred();
  const release = deferred();
  cleanups.push(release.resolve);
  const info = f.bench.infoOf.bind(f.bench);
  const listing = vi.spyOn(f.bench, "infoOf").mockImplementation(async (benchmark) => {
    entered.resolve();
    await release.promise;
    return info(benchmark);
  });
  const first = f.client.scenarioCalibrate(f.created.name, f.request);
  await entered.promise;
  const duplicates = Array.from({ length: 4 }, () =>
    f.client.scenarioCalibrate(f.created.name, f.request),
  );
  for (const request of [
    { ...f.request, sample: 4 },
    { ...f.request, expectedDigest: "b".repeat(64) },
  ])
    expect((await f.calibrate(request)).status).toBe(409);
  expect((await f.calibrate(f.request, "different-name")).status).toBe(409);
  expect(await f.client.benchSubmission(f.request.requestId)).toEqual({ job: null });
  f.registry.remove(f.created.name);
  release.resolve();
  const jobs = await Promise.all([first, ...duplicates]);
  expect(new Set(jobs.map((job) => job.id)).size).toBe(1);
  expect(listing).toHaveBeenCalledTimes(1);
  const job = jobs[0];
  if (!job) throw new Error("missing accepted scenario job");
  expect(job.spec.tasks).toHaveLength(2);
  expect(job.benchmarkSnapshot?.config.digest).toBe(f.created.digest);
  expect(f.store.trials(job.id)).toHaveLength(12);
  expect(f.store.listJobs()).toHaveLength(1);
  expect(f.store.listRuns()).toHaveLength(0);
  expect((await f.client.scenarioCalibrate(f.created.name, f.request)).id).toBe(job.id);
  expect(
    (
      await f.client.scenarioCalibrate(f.created.name, {
        expectedDigest: f.request.expectedDigest,
        requestId: f.request.requestId.toUpperCase(),
      })
    ).id,
  ).toBe(job.id);
}, 30_000);

it("recovers a lost scenario response across restart without revalidating its changed registration or source", async () => {
  const f = await scenarioFixture();
  f.withholdResponse(f.path);
  const abort = new AbortController();
  const lost = f
    .calibrate(f.request, f.created.name, abort.signal)
    .catch((error: unknown) => error);
  await f.committed.promise;
  const accepted = f.store.listJobs()[0];
  if (!accepted) throw new Error("missing committed scenario job");
  abort.abort();
  expect(await lost).toBeInstanceOf(Error);
  f.release.resolve();
  await f.stop();
  writeFileSync(join(f.created.directory, "scenario.json"), "{}");
  f.registry.put({ ...f.created.definition, adapter: "manifest", config: {} });
  const restarted = await f.boot();
  expect((await restarted.client.benchSubmission(f.request.requestId)).job?.id).toBe(accepted.id);
  expect((await restarted.client.scenarioCalibrate(f.created.name, f.request)).id).toBe(
    accepted.id,
  );
  const calibration = await restarted.client.scenarioCalibration(accepted.id);
  expect(calibration).toMatchObject({ digest: f.created.digest, phase: "running", passed: false });
  const response = await fetch(
    `${restarted.url}/api/v1/bench/scenarios/calibrations/${accepted.id}`,
    { headers: { authorization: "Bearer fixture-token" } },
  );
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(
    (await fetch(`${restarted.url}/api/v1/bench/scenarios/calibrations/${accepted.id}`)).status,
  ).toBe(401);
  expect(restarted.store.listJobs()).toHaveLength(1);
  expect(restarted.store.trials(accepted.id)).toHaveLength(12);
  expect(restarted.store.listRuns()).toHaveLength(0);
}, 30_000);

it("does not accept a generic evaluation request as the same scenario calibration or the reverse", async () => {
  const f = await scenarioFixture();
  const scenario = await f.client.scenarioCalibrate(f.created.name, f.request);
  expect((await post(f.url, { ...scenario.spec, requestId: f.request.requestId })).status).toBe(
    409,
  );
  const genericId = randomUUID();
  const generic = await f.client.benchSubmit({ ...scenario.spec, requestId: genericId });
  expect((await f.calibrate({ ...f.request, requestId: genericId })).status).toBe(409);
  expect(f.store.listJobs()).toHaveLength(2);
  expect((await f.client.benchSubmission(genericId)).job?.id).toBe(generic.id);
}, 30_000);

it("sends reviewed scenario versions and retry IDs through the CLI without silently dropping invalid guards", async () => {
  const f = await scenarioFixture();
  async function invoke(args: string[]) {
    const command = new Command();
    const print = vi.fn();
    registerBench(command, async () => f.client, print);
    await command.parseAsync(["bench", "scenario", ...args], { from: "user" });
    return print;
  }
  const args = [
    "calibrate",
    f.created.name,
    "--expected-digest",
    f.created.digest,
    "--request-id",
    f.request.requestId,
    "--json",
  ];
  await invoke(args);
  const repeated = await invoke(args);
  expect(f.store.listJobs()).toHaveLength(1);
  const render = repeated.mock.calls[0]?.[2];
  if (typeof render !== "function") throw new Error("missing CLI formatter");
  expect(render()).toContain(`Request: ${f.request.requestId}`);
  for (const invalid of [
    ["--request-id", f.request.requestId],
    ["--expected-digest", f.created.digest, "--request-id", ""],
    ["--expected-digest", ""],
  ])
    await expect(invoke(["calibrate", f.created.name, ...invalid])).rejects.toThrow();
  const status = await invoke(["status", f.store.listJobs()[0]?.id as string]);
  const renderStatus = status.mock.calls[0]?.[2];
  if (typeof renderStatus !== "function") throw new Error("missing CLI formatter");
  expect(renderStatus()).toContain(`Version: ${f.created.digest}`);
  expect(f.store.listJobs()).toHaveLength(1);
}, 30_000);

it("calibration request retries return one retained Job with normalized defaults", async () => {
  const f = await fixture();
  const requestId = randomUUID();
  const input = { benchmark: "fixture", requestId, sample: 1 };
  const job = await f.client.benchCalibrate(input);
  expect(
    (
      await f.client.benchCalibrate({
        ...input,
        requestId: requestId.toUpperCase(),
        tasks: [],
        seeds: 2,
        oracle: true,
        rescore: true,
      })
    ).id,
  ).toBe(job.id);
  expect((await f.client.benchSubmission(requestId)).job?.id).toBe(job.id);
  expect(job.submission?.requestId).toBe(requestId);
  expect(job.spec).not.toHaveProperty("requestId");
  expect(f.store.listJobs()).toHaveLength(1);
  expect(f.store.trials(job.id)).toHaveLength(4);
  expect(f.store.listRuns()).toHaveLength(0);
  await expect(f.client.benchCalibrate({ ...input, seeds: 3 })).rejects.toThrow(
    "different evaluation request",
  );
});

it("joins calibration preparation before task enumeration and rejects a concurrent changed body", async () => {
  const f = await fixture();
  const input = { benchmark: "fixture", requestId: randomUUID(), sample: 1 };
  writeFileSync(f.hold, "hold");
  const first = f.client.benchCalibrate(input);
  await expect.poll(() => existsSync(f.calls)).toBe(true);
  const duplicates = Array.from({ length: 3 }, () => f.client.benchCalibrate(input));
  await expect(f.client.benchCalibrate({ ...input, oracle: false })).rejects.toThrow(
    "different evaluation request",
  );
  expect(readFileSync(f.calls, "utf8").trim().split("\n")).toEqual(["tasks"]);
  rmSync(f.hold);
  const jobs = await Promise.all([first, ...duplicates]);
  expect(new Set(jobs.map((job) => job.id)).size).toBe(1);
  expect(f.store.listJobs()).toHaveLength(1);
  expect(readFileSync(f.calls, "utf8").trim().split("\n")).toEqual(["tasks", "tasks"]);
});

it("recovers a lost calibration response after restart without re-reading changed registration", async () => {
  const f = await fixture();
  const input = { benchmark: "fixture", requestId: randomUUID(), sample: 1, rescore: false };
  f.withholdResponse("/bench/calibrations");
  const abort = new AbortController();
  const lost = fetch(`${f.url}/api/v1/bench/calibrations`, {
    method: "POST",
    headers: { authorization: "Bearer fixture-token", "content-type": "application/json" },
    body: JSON.stringify(input),
    signal: abort.signal,
  }).catch((error: unknown) => error);
  await f.committed.promise;
  const accepted = f.store.listJobs()[0];
  expect(accepted).toBeDefined();
  abort.abort();
  expect(await lost).toBeInstanceOf(Error);
  f.release.resolve();
  await f.stop();
  f.registry.remove("fixture");
  const restarted = await f.boot();
  expect((await restarted.client.benchCalibrate(input)).id).toBe(accepted?.id);
  expect((await restarted.client.benchSubmission(input.requestId)).job?.id).toBe(accepted?.id);
  expect(restarted.store.listJobs()).toHaveLength(1);
  expect(restarted.store.listRuns()).toHaveLength(0);
});

it("does not reserve rejected calibration requests and preserves independent legacy submissions", async () => {
  const f = await fixture();
  const registered = f.registry.get("fixture");
  expect(registered).toBeDefined();
  const input = { benchmark: "fixture", requestId: randomUUID(), sample: 1 };
  f.registry.remove("fixture");
  await expect(f.client.benchCalibrate(input)).rejects.toThrow();
  expect((await f.client.benchSubmission(input.requestId)).job).toBeNull();
  if (!registered) throw new Error("Missing fixture registration");
  f.registry.put(registered);
  await f.client.benchCalibrate(input);
  const first = await f.client.benchCalibrate({ benchmark: "fixture", sample: 1 });
  const second = await f.client.benchCalibrate({ benchmark: "fixture", sample: 1 });
  expect(second.id).not.toBe(first.id);
  expect(f.store.listJobs()).toHaveLength(3);
});

it("rejects changed calibration settings between preparation and Job admission", async () => {
  const f = await fixture();
  const submit = f.bench.submitPrepared.bind(f.bench);
  vi.spyOn(f.bench, "submitPrepared").mockImplementation((identity, prepare, options) =>
    submit(
      identity,
      async () => {
        const prepared = await prepare();
        const registered = f.registry.get("fixture");
        if (!registered) throw new Error("Missing fixture registration");
        f.registry.put({ ...registered, config: { changed: "during admission" } });
        return prepared;
      },
      options,
    ),
  );
  await expect(
    f.client.benchCalibrate({ benchmark: "fixture", requestId: randomUUID(), sample: 1 }),
  ).rejects.toThrow("environment changed since review");
  expect(f.store.listJobs()).toHaveLength(0);
});
