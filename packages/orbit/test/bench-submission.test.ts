// Real loopback HTTP, adapter task subprocesses and SQLite; Agent version/execution are explicit fixtures.
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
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
import { catalogEntry, catalogHistory } from "../src/bench/catalog.ts";
import { benchGroup, sameMethodSetup } from "../src/bench/consolidate.ts";
import { comparisonCondition } from "../src/bench/hub.ts";
import { reviewContent, trialInputs } from "../src/bench/library/content.ts";
import { BenchmarkRegistry } from "../src/bench/library/registry.ts";
import { BenchService } from "../src/bench/service.ts";
import { planDigest } from "../src/bench/summary.ts";
import { TrialMachine } from "../src/bench/trials.ts";
import { registerBench } from "../src/cli/bench.ts";
import { OrbitClient } from "../src/client/index.ts";
import { ensureHome, orbitPaths } from "../src/config/paths.ts";
import {
  type BenchJobSubmissionInput,
  BenchSubmissionLookup,
  Run,
  Trial,
} from "../src/contracts/index.ts";
import { type AppDeps, createApp } from "../src/daemon/app.ts";
import { AgentRegistry } from "../src/harness/registry.ts";
import { inspectBundle } from "../src/lib/bundle.ts";
import { contentDigest } from "../src/lib/content-digest.ts";
import * as ids from "../src/lib/ids.ts";
import { verifyInputs } from "../src/lib/input-pins.ts";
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

it("checks a concrete submission through the CLI and HTTP without reserving a request or creating jobs", async () => {
  const f = await fixture();
  const cli = join(f.root, "fixture-cli");
  writeFileSync(cli, "synthetic CLI content");
  vi.spyOn(f.agents, "host").mockResolvedValue({
    name: "codex",
    source: cli,
    hostBin: cli,
    target: "/fixture/cli",
    pathDirs: ["/fixture"],
    version: "fixture-1",
  });
  expect(await f.client.benchInfo("fixture", "codex")).toMatchObject({
    checkedMethod: "codex",
    tasks: [{ supported: true }, { supported: true }],
  });
  await expect(f.client.benchInfo("fixture", "missing-cli")).rejects.toThrow("unknown Agent");
  const file = join(f.root, "submission.json");
  writeFileSync(file, JSON.stringify(f.input));
  const program = new Command().exitOverride();
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  registerBench(program, async () => f.client, vi.fn());
  await program.parseAsync(["bench", "submit", "--check", "--json", file], { from: "user" });
  const check = JSON.parse(log.mock.calls[0]?.[0]);
  expect(check).toMatchObject({
    benchmark: "fixture",
    tasks: ["one", "two"],
    revisions: {
      candidate: { identity: { digest: expect.stringMatching(/^sha256:/), exact: true } },
    },
  });
  expect(check).not.toHaveProperty("id");
  const mismatch = { ...f.input, tasks: ["missing"] };
  await expect(f.client.benchCheck(mismatch)).rejects.toThrow("missing");
  await expect(f.client.benchSubmit(mismatch)).rejects.toThrow("missing");
  expect(f.store.listJobs()).toHaveLength(0);
  expect(f.store.listRuns()).toHaveLength(0);
  expect(f.advance).not.toHaveBeenCalled();
  vi.mocked(f.agents.info).mockImplementationOnce(async (definition) => ({
    definition,
    available: false,
    detail: "fixture host CLI missing",
    version: null,
  }));
  await expect(f.client.benchCheck(f.input)).rejects.toThrow("fixture host CLI missing");
  const job = await f.client.benchSubmit(f.input);
  expect(check.taskSet).toBe(job.taskSet);
  expect(check.revisions).toEqual(job.revisions);
});

it("keeps structural coverage, preflight and submission consistent on incompatible tasks", async () => {
  const f = await fixture();
  const cases = [
    { agent: "dsh", caps: { solveBackend: "process" }, reason: "process Runs" },
    { agent: "dsh", caps: { requires: ["mcp"] }, reason: "no MCP wiring" },
    {
      agent: "codex",
      caps: {},
      limit: { methods: ["oracle"], reason: "oracle only" },
      reason: "oracle only",
    },
  ];
  for (const { agent, caps, limit, reason } of cases) {
    const listing = {
      tasks: [{ id: "one", title: null, supported: true, reason: null, methodLimit: limit }],
      capabilities: {
        methods: ["cli", "oracle"],
        conditions: {},
        scoreKind: "binary",
        rescore: "score",
        ...caps,
      },
    };
    writeFileSync(
      join(f.root, "adapter.mjs"),
      `#!${process.execPath}\nconsole.log(JSON.stringify(${JSON.stringify(listing)}));\n`,
    );
    const input = {
      benchmark: "fixture",
      tasks: ["one"],
      methods: [{ name: "candidate", agent, auth: "fixture" }],
    };
    const coverage = await f.client.benchInfo("fixture", agent);
    expect(coverage.tasks[0]).toMatchObject({
      supported: false,
      reason: expect.stringContaining(reason),
    });
    const rejection = await f.client.benchCheck(input).catch((error: Error) => error);
    expect(rejection).toMatchObject({ status: 400, message: expect.stringContaining(reason) });
    await expect(f.client.benchSubmit(input)).rejects.toMatchObject({
      status: 400,
      message: (rejection as Error).message,
    });
  }
  expect(f.store.listJobs()).toHaveLength(0);
  expect(f.store.listRuns()).toHaveLength(0);
});

it("checks the real CUA-Lite task list with fixture resources before creating a job", {
  timeout: 20000,
}, async () => {
  const f = await fixture();
  const directory = fileURLToPath(
    new URL("../../../examples/bench-adapters/cua-lite", import.meta.url),
  );
  const adapter = join(f.root, "listing.py");
  writeFileSync(
    adapter,
    `#!/usr/bin/env -S python3 -B
import json, sys, tempfile
from pathlib import Path
sys.path.insert(0, ${JSON.stringify(directory)})
from test_cli import fixture_listing
assert json.load(sys.stdin)["op"] == "tasks"
with tempfile.TemporaryDirectory() as root:
    print(json.dumps(fixture_listing(Path(root))[0]))
`,
    { mode: 0o700 },
  );
  f.registry.put({ name: "fixture", path: f.root, adapter });
  const cli = await f.client.benchInfo("fixture", "codex");
  const external = await f.client.benchInfo("fixture", "external");
  expect(cli.tasks.filter((t) => t.supported)).toHaveLength(6);
  expect(external.tasks.filter((t) => t.supported)).toHaveLength(9);
  const tasks = external.tasks.filter((t) => t.supported && t.methodLimit);
  expect(tasks).toHaveLength(3);
  for (const { id } of tasks) {
    expect(cli.tasks.find((t) => t.id === id)).toMatchObject({
      supported: false,
      reason: expect.stringContaining("CLI unsupported"),
    });
    const input = {
      benchmark: "fixture",
      tasks: [id],
      methods: [{ name: "candidate", agent: "codex", auth: "fixture" }],
    };
    const rejection = await f.client.benchCheck(input).catch((error: Error) => error);
    expect(rejection).toMatchObject({
      status: 400,
      message: expect.stringContaining("CLI unsupported"),
    });
    await expect(f.client.benchSubmit(input)).rejects.toMatchObject({
      status: 400,
      message: (rejection as Error).message,
    });
  }
  expect(f.store.listJobs()).toHaveLength(0);
  expect(f.store.listRuns()).toHaveLength(0);
});

it("rejects unknown submission and method fields before listing tasks or reserving a request", async () => {
  const f = await fixture();
  const method = { name: "pinned", agent: "codex", auth: "fixture", agentVerison: "1.0.0" };
  const reject = async (fields: Record<string, unknown>, message: string) => {
    const body = { ...f.input, ...fields };
    const error = { status: 400, message };
    await expect(f.client.benchCheck(body)).rejects.toMatchObject(error);
    await expect(f.client.benchSubmit(body)).rejects.toMatchObject(error);
  };
  await reject({ tasks: undefined, task: ["one"] }, "unknown submission field");
  await reject({ expectedBenchmarkContentDigset: "private" }, "unknown submission field");
  await reject({ methods: [...f.input.methods, method] }, "methods[1]: unknown field");
  expect(existsSync(f.calls)).toBe(false);
  expect(f.store.listJobs()).toHaveLength(0);
  expect(f.store.listRuns()).toHaveLength(0);
  const accepted = await f.client.benchSubmit({ ...f.input, tasks: undefined });
  expect(accepted.spec.tasks).toEqual(["one", "two"]);
});

it("returns a previously accepted receipt even if the original body used a legacy field", async () => {
  const f = await fixture();
  const { requestId, ...input } = f.input;
  const job = await f.client.benchSubmit(input);
  const body = { ...input, legacy: true };
  const submission = {
    requestId: requestId as string,
    payloadDigest: contentDigest({ body, folder: "" }),
  };
  f.store.putJob({ ...job, submission });
  const retry = await f.client.benchSubmit({ ...body, requestId });
  expect(retry).toMatchObject({ id: job.id, submission });
  expect(f.store.listJobs()).toHaveLength(1);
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

it.each(["empty", "replacement", "retained file", "task file"])(
  "releases only owned empty Job staging after cancellation (%s)",
  async (kind) => {
    const f = await fixture();
    f.bench.start();
    const content = "one\ntwo\n";
    const tasksFile = { content, sha256: createHash("sha256").update(content).digest("hex") };
    const job = await f.bench.submit({
      ...f.input,
      ...(kind === "task file" ? { tasksFile } : {}),
    });
    const dir = join(f.paths.bench, job.id);
    expect(existsSync(dir)).toBe(true);
    const retained = join(dir, "retained.txt");
    if (kind === "retained file") writeFileSync(retained, "retained");
    if (kind === "replacement") {
      renameSync(dir, join(f.root, "original"));
      mkdirSync(dir);
    }
    f.advance.mockRestore();
    await f.bench.cancel(job.id);
    await expect.poll(() => f.store.hasOpenTrials(job.id)).toBe(false);
    expect(existsSync(dir)).toBe(kind !== "empty");
    if (kind === "retained file") expect(readFileSync(retained, "utf8")).toBe("retained");
    if (kind === "task file") expect(f.bench.taskFile(job.id).content).toBe(content);
  },
);

it("keeps task files, receipts and Trial owners across Job and Trial ID collisions", async () => {
  const f = await fixture();
  const tasksFile = (content: string) => ({
    content,
    sha256: createHash("sha256").update(content).digest("hex"),
  });
  const first = await f.bench.submit({ ...f.input, tasksFile: tasksFile("one\ntwo\n") });
  const trials = f.store.trials(first.id);
  f.store.putJob({ ...first, id: "db-only", submission: undefined });
  const retained = { ...Trial.parse(trials[0]), id: "retained.00001", jobId: "db-only" };
  f.store.putTrial(retained);
  const generate = vi
    .spyOn(ids, "newId")
    .mockReturnValueOnce(first.id)
    .mockReturnValueOnce("db-only")
    .mockReturnValueOnce("retained");
  const input = {
    ...f.input,
    requestId: randomUUID(),
    tasks: ["one"],
    tasksFile: tasksFile("one\n"),
  };
  const second = await f.bench.submit(input);
  expect(generate).toHaveBeenCalledTimes(4);
  expect((await f.bench.submit(input)).id).toBe(second.id);
  expect(f.bench.submission(f.input.requestId as string).job?.id).toBe(first.id);
  expect(f.bench.taskFile(first.id).content).toBe("one\ntwo\n");
  expect(f.bench.taskFile(second.id).content).toBe("one\n");
  expect(f.store.trials(first.id)).toEqual(trials);
  expect(f.store.trials(second.id).map((t) => t.task)).toEqual(["one"]);
  expect(f.store.getTrial(retained.id)).toEqual(retained);
  expect(f.store.getJob("db-only")?.submission).toBeUndefined();
  expect(f.store.getJob("retained")).toBeNull();
  expect(readdirSync(f.paths.bench).sort()).toEqual([first.id, second.id].sort());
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
    "DROP TABLE storage_root; DROP INDEX runs_pending_cleanup; DROP INDEX bench_jobs_created; DROP INDEX runs_submission; DROP INDEX bench_jobs_submission; PRAGMA user_version = 11;",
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

it("binds scheduling hints to the request without changing the plan or method identities", async () => {
  const f = await fixture();
  const workload = { chain: "a", batch: "b", solveMs: 3000, next: { gapMs: 0, workMs: 5500 } };
  const hinted = { ...f.input, workload };
  const check = await f.client.benchCheck(hinted);
  expect(check.workload?.next?.probability).toBe(1);
  const job = await f.client.benchSubmit(hinted);
  expect(job.spec.workload).toEqual(check.workload);
  expect((await f.client.benchSubmit(hinted)).id).toBe(job.id);
  await expect(f.client.benchSubmit(f.input)).rejects.toMatchObject({ status: 409 });
  const ordinary = await f.client.benchSubmit({ ...f.input, requestId: randomUUID() });
  expect(planDigest(ordinary)).toBe(planDigest(job));
  expect(ordinary.revisions).toEqual(job.revisions);

  const progress = { rounds: 2, sumMs: 2700, releasedAtMs: 100 };
  const cold = {
    ...f.input,
    requestId: randomUUID(),
    workload: { chain: "a", batch: "c", progress },
  };
  expect((await f.client.benchCheck(cold)).workload).toEqual(cold.workload);
  const submitted = await f.client.benchSubmit(cold);
  expect(submitted.spec.workload).toEqual(cold.workload);
  expect(planDigest(submitted)).toBe(planDigest(job));
  await expect(
    f.client.benchSubmit({
      ...cold,
      workload: { ...cold.workload, progress: { ...progress, rounds: 3 } },
    }),
  ).rejects.toMatchObject({ status: 409 });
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
  const workload = {
    chain: "demo",
    batch: "r2",
    progress: { rounds: 0, sumMs: 0, releasedAtMs: 100 },
    online: { stage: "step", previous: "r1", continued: true, gapMs: 0 },
  };
  const args = [
    "bench",
    "run",
    "fixture",
    "-m",
    "empty",
    "--workload",
    JSON.stringify(workload),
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
  expect(found.mock.calls[0]?.[1].job.spec.workload).toEqual(workload);
  await expect(
    invoke(["bench", "run", "fixture", "-m", "empty", "--request-id", "invalid"]),
  ).rejects.toThrow();
  await expect(
    invoke(["bench", "run", "fixture", "-m", "empty", "--request-id", ""]),
  ).rejects.toThrow();
  expect(f.store.listJobs()).toHaveLength(1);
});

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
  await expect(f.client.benchCalibrate({ ...input, seeds: 3 })).rejects.toMatchObject({
    status: 409,
    message: expect.stringContaining("different evaluation request"),
  });
});

it("joins calibration preparation before task enumeration and rejects a concurrent changed body", async () => {
  const f = await fixture();
  const input = { benchmark: "fixture", requestId: randomUUID(), sample: 1 };
  writeFileSync(f.hold, "hold");
  const first = f.client.benchCalibrate(input);
  await expect.poll(() => existsSync(f.calls)).toBe(true);
  const duplicates = Array.from({ length: 3 }, () => f.client.benchCalibrate(input));
  await expect(f.client.benchCalibrate({ ...input, oracle: false })).rejects.toMatchObject({
    status: 409,
    message: expect.stringContaining("different evaluation request"),
  });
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

it("enforces configuration revisions through HTTP and CLI before creating jobs", async () => {
  const f = await fixture();
  const first = await f.client.benchSubmit(f.input);
  const revision = first.revisions.candidate?.revision;
  if (!revision) throw new Error("missing configuration revision");
  const guarded = {
    ...f.input,
    requestId: randomUUID(),
    expectedRevisions: { candidate: revision },
  };
  const repeated = await f.client.benchSubmit(guarded);
  expect(repeated.revisions.candidate?.revision).toBe(revision);
  expect(repeated.spec).not.toHaveProperty("expectedRevisions");
  const methods = await f.client.methods();
  expect(methods.methods[0]?.revisions[0]?.revision).toBe(revision);
  writeFileSync(join(f.bundle, "AGENTS.md"), "Changed after review\n");
  const before = f.store.listJobs().length;
  const response = await post(f.url, {
    ...guarded,
    requestId: randomUUID(),
    expectedBundleDigests: undefined,
  });
  expect(response.status).toBe(400);
  expect(await response.text()).toContain("expected configuration revision");
  const methodsFile = join(f.root, "methods.json");
  writeFileSync(methodsFile, JSON.stringify(f.input.methods));
  const command = new Command();
  registerBench(command, async () => f.client, vi.fn());
  await expect(
    command.parseAsync(
      [
        "bench",
        "run",
        "fixture",
        "--methods-file",
        methodsFile,
        "--expect-revision",
        revision,
        "--json",
      ],
      { from: "user" },
    ),
  ).rejects.toThrow("expected configuration revision");
  expect(f.store.listJobs()).toHaveLength(before);
  expect(f.store.listRuns()).toHaveLength(0);
});

it.each(["running", "cancelled"] as const)(
  "cleans up %s retired Scenario jobs before recovery",
  async (state) => {
    const f = await fixture();
    const ordinary = await f.client.benchSubmit(f.input);
    const registration = f.registry.get("fixture");
    if (!registration) throw new Error("missing fixture registration");
    const scenario = { ...registration, name: "retired-scenario", adapter: "scenario" };
    writeFileSync(
      f.paths.benchmarks,
      JSON.stringify({ version: 1, benchmarks: [registration, scenario] }),
    );
    expect(f.registry.list()).toHaveLength(2);
    const historical = {
      ...ordinary,
      id: "historical-scenario",
      state,
      submission: undefined,
      spec: { ...ordinary.spec, benchmark: scenario.name },
      benchmarkSnapshot: scenario,
    };
    f.store.putJob(historical);
    const trial = f.store.trials(ordinary.id)[0];
    if (!trial) throw new Error("missing fixture trial");
    f.store.putTrial({ ...trial, id: `${historical.id}.00001`, jobId: historical.id });
    const unlinked = Run.parse({
      id: "unlinked-scenario-solve",
      spec: {
        backend: "process",
        command: ["true"],
        group: benchGroup(historical.id),
        tags: { job: historical.id, phase: "solve" },
      },
      state: "running",
      reason: null,
      exitCode: null,
      node: "fixture",
      image: null,
      containerId: null,
      lease: null,
      code: null,
      cleanup: "pending",
      note: "",
      folder: "",
      createdAt: historical.createdAt,
      startedAt: null,
      endedAt: null,
    });
    f.store.putRun(unlinked);
    // The submission fixture stops its service. Recovery runs on a fresh one before start().
    const recovery = new BenchService(f);
    cleanups.push(() => recovery.stop());
    const cancel = vi.spyOn(recovery, "cancel");
    await recovery.enforceCalibrationBudgets();
    expect(cancel).toHaveBeenCalledWith(historical.id);
    expect(f.store.getJob(historical.id)?.state).toBe("cancelled");
    expect(f.runs.get(unlinked.id)).toMatchObject({
      state: "running",
      stopRequested: "cancel",
      cleanup: "pending",
    });
    expect(f.store.getJob(historical.id)?.benchmarkSnapshot).toEqual(scenario);
    expect(f.store.getJob(ordinary.id)?.state).toBe("running");
    await expect(f.bench.library.register(scenario)).rejects.toThrow(/adapter/);
    await expect(
      f.client.benchSubmit({ ...f.input, requestId: randomUUID(), benchmark: scenario.name }),
    ).rejects.toThrow(/retired/);
    expect(() => f.bench.rescore(historical.id)).toThrow(/retired/);
    expect(f.registry.get("fixture")).toEqual(registration);
  },
);

it("checks content at review, submission and launch and separates old evidence", async () => {
  const f = await fixture();
  const files = ["questions", "image-map", "grader.py"].map((name) => join(f.root, name));
  const adapter = join(f.root, "adapter.mjs");
  for (const file of files) writeFileSync(file, "1");
  const dirs = { one: join(f.root, "one"), two: join(f.root, "two") };
  for (const dir of Object.values(dirs)) mkdirSync(dir);
  const contentFiles = { shared: [adapter, ...files], tasks: dirs };
  writeFileSync(
    adapter,
    readFileSync(adapter, "utf8").replace(
      "{tasks:",
      `{contentFiles:${JSON.stringify(contentFiles)},tasks:`,
    ),
  );
  const info = await f.client.benchInfo("fixture");
  expect(info.benchmarkContentDigest).toMatch(/^sha256:/);
  const request = {
    benchmark: "fixture",
    tasks: ["one"],
    methods: [{ agent: "empty", name: "control" }],
    expectedBenchmarkContentDigest: info.benchmarkContentDigest,
    requestId: randomUUID(),
  };
  expect((await f.client.benchCheck(request)).benchmarkContentDigest).toBe(
    info.benchmarkContentDigest,
  );
  const job = await f.client.benchSubmit(request);
  const pins = trialInputs(job, "one");
  expect(pins).toHaveLength(5);
  for (const path of files) {
    writeFileSync(path, "2");
    const newRequest = { ...request, requestId: randomUUID() };
    await expect(f.client.benchCheck(newRequest)).rejects.toThrow(/content changed/);
    await expect(f.client.benchSubmit(newRequest)).rejects.toThrow(/content changed/);
    await expect(verifyInputs(pins)).rejects.toThrow(/changed/);
    expect((await f.client.benchSubmit(request)).id).toBe(job.id);
    writeFileSync(path, "1");
  }
  expect(f.store.listJobs()).toHaveLength(1);
  writeFileSync(join(dirs.two, "instruction"), "different");
  await verifyInputs(pins);
  const batch = trialInputs(job, "one", "two", "one");
  expect(batch).toHaveLength(6);
  await expect(verifyInputs(batch)).rejects.toThrow(/changed/);
  await expect(verifyInputs(trialInputs(job, "two"))).rejects.toThrow(/changed/);
  const current = await reviewContent({ contentFiles, tasks: info.tasks, metrics: [] });
  expect(current.benchmarkContent?.digest).not.toEqual(info.benchmarkContentDigest);
  const next = { ...job, id: "new", benchmarkContent: current.benchmarkContent, summary: [] };
  expect(sameMethodSetup(job, next)).toBe(false);
  expect(comparisonCondition(job)).not.toEqual(comparisonCondition(next));
  const history = catalogHistory(
    f.registry.get("fixture") as NonNullable<typeof info.registration>,
    { at: "now", data: current, error: null, refreshing: false },
    [job, next],
  );
  const entry = catalogEntry(history, new Map(), []);
  expect(entry.setupEvidence?.matchingJobs).toBe(1);
  rmSync(files[0] as string);
  const missing = await f.client.benchInfo("fixture");
  expect(missing.benchmarkContentIssue).toBeTruthy();
  expect(missing.benchmarkContentDigest).toBeUndefined();
});
