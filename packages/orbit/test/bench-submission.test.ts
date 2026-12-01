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
import { type ServerType, serve } from "@hono/node-server";
import { Command } from "commander";
import { afterEach, expect, it, vi } from "vitest";
import { AuthStore } from "../src/auth/index.ts";
import { BenchmarkRegistry } from "../src/bench/registry.ts";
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
  vi.spyOn(TrialMachine.prototype, "advanceAll").mockImplementation(() => {});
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
    const bench = new BenchService({ store, paths, runs, registry, auth, agents });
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
    let withhold = false;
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
              new URL(request.url).pathname.endsWith("/bench/jobs")
            ) {
              withhold = false;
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
      withholdResponse: () => {
        withhold = true;
      },
    };
  }
  return {
    root,
    paths,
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
  old.exec("DROP INDEX bench_jobs_submission; PRAGMA user_version = 11;");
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
