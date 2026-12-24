// Real SQLite and HTTP routing with synthetic retained jobs; execution is never started.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { afterEach, expect, it, vi } from "vitest";
import { AdapterClient } from "../src/bench/library/adapter-client.ts";
import { BenchmarkRegistry } from "../src/bench/library/registry.ts";
import { BenchService } from "../src/bench/service.ts";
import { TrialMachine } from "../src/bench/trials.ts";
import { registerBench } from "../src/cli/bench.ts";
import { OrbitClient } from "../src/client/index.ts";
import { ensureHome, orbitPaths } from "../src/config/paths.ts";
import {
  AdapterTasksResponse,
  BenchJob,
  BenchJobList,
  ExperimentConfig,
  Outcome,
  Trial,
} from "../src/contracts/index.ts";
import { type AppDeps, createApp } from "../src/daemon/app.ts";
import { RunService } from "../src/runs/service.ts";
import { Store } from "../src/store/index.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});
const at = "2026-12-02T00:00:00Z";
function setup() {
  const home = mkdtempSync(join(tmpdir(), "orbit-bench-history-"));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  const paths = orbitPaths({ ORBIT_HOME: home });
  ensureHome(paths);
  const store = new Store(paths.db);
  cleanups.push(() => store.close());
  const registry = new BenchmarkRegistry(paths.benchmarks);
  const runs = new RunService({ store, paths, probe: vi.fn() });
  const bench = new BenchService({ store, paths, runs, registry });
  bench.stop();
  const app = createApp({
    token: "fixture",
    startedAt: at,
    paths,
    runs,
    bench,
    store,
    benchmarks: registry,
    webDir: null,
  } as AppDeps);
  const request = (query = "") =>
    app.request(`/api/v1/bench/jobs${query ? `?${query}` : ""}`, {
      headers: { authorization: "Bearer fixture" },
    });
  const get = async (query = "") => {
    const response = await request(query);
    expect(response.status).toBe(200);
    return BenchJobList.parse(await response.json());
  };
  const client = () => {
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) => app.request(url, init));
    return new OrbitClient({ url: "http://orbit.test", token: "fixture", pid: 0 });
  };
  const put = (
    id: string,
    state: "running" | "done" | "cancelled" = "done",
    name = id,
    method = "empty",
    folder = "",
  ) => {
    const job = BenchJob.parse({
      id,
      folder,
      spec: { name, benchmark: "fixture", methods: [{ name: method, agent: "empty" }] },
      state,
      createdAt: at,
      endedAt: state === "running" ? null : at,
    });
    store.putJob(job);
    return job;
  };
  const trial = (job: BenchJob, pending: boolean, method = job.spec.methods[0]?.name) => {
    store.putTrial(
      Trial.parse({
        id: `${job.id}.${method}`,
        jobId: job.id,
        task: "one",
        method,
        seed: 1,
        state: pending ? "verifying" : "done",
        solveRunId: null,
        verifyRunId: null,
        outcome: pending
          ? null
          : Outcome.parse({
              execution: "succeeded",
              evaluation: "valid",
              score: 1,
              maxScore: 1,
              issues: [],
              cleanup: "done",
            }),
        createdAt: at,
        endedAt: pending ? null : at,
      }),
    );
  };
  return { home, registry, store, bench, app, request, get, put, trial, client };
}

it("continues tied timestamps after deleting a page boundary and inserting newer jobs", async () => {
  const f = setup();
  for (const id of ["a", "b", "c", "d", "e"]) f.put(id);
  const first = await f.get("limit=2");
  expect(first.jobs.map((job: BenchJob) => job.id)).toEqual(["e", "d"]);
  expect(first.next).toEqual({ createdAt: at, id: "d" });
  f.store.deleteJob("d");
  f.put("z");
  const second = await f.get(`limit=2&before=${encodeURIComponent(JSON.stringify(first.next))}`);
  expect(second.jobs.map((job: BenchJob) => job.id)).toEqual(["c", "b"]);
  const last = await f.get(`limit=2&before=${encodeURIComponent(JSON.stringify(second.next))}`);
  expect(last.jobs.map((job: BenchJob) => job.id)).toEqual(["a"]);
  expect(last.next).toBeNull();
});

it("searches all retained jobs before limiting, with Unicode case and literal punctuation", async () => {
  const f = setup();
  f.put("old", "done", "旧版 ÉVALUATION 50%_", "reference-v1");
  for (let i = 0; i < 205; i++) f.put(`recent-${String(i).padStart(3, "0")}`);
  for (const search of ["旧版 évaluation", "50%_", "REFERENCE-V1"]) {
    const result = await f.get(`limit=2&search=${encodeURIComponent(search)}`);
    expect(
      result.jobs.map((job: BenchJob) => job.id),
      search,
    ).toEqual(["old"]);
    expect(result.next).toBeNull();
  }
  expect((await f.get("search=absent")).jobs).toEqual([]);
});

it("filters verification progress using the same current outcomes as method summaries", async () => {
  const f = setup();
  const running = f.put("running", "running"),
    verifying = f.put("verifying"),
    done = f.put("done"),
    cancelled = f.put("cancelled", "cancelled");
  f.trial(running, true);
  f.trial(verifying, true);
  f.trial(done, false);
  f.trial(cancelled, false);
  f.trial(done, true, "unreferenced-method");
  for (const state of ["running", "verifying", "done", "cancelled"]) {
    const result = await f.get(`state=${state}`);
    expect(
      result.jobs.map((job: BenchJob) => job.id),
      state,
    ).toEqual([state]);
  }
  f.trial(verifying, false);
  expect((await f.get("state=verifying")).jobs).toEqual([]);
});

it("rejects malformed page links and filters while preserving zero-limit reads", async () => {
  const f = setup();
  f.put("a");
  for (const query of [
    "before=not-json",
    "before=%7B%7D",
    "before=null",
    "state=unknown",
    "limit=1001",
    `search=${"x".repeat(501)}`,
  ]) {
    expect((await f.request(query)).status, query.slice(0, 60)).toBe(400);
  }
  expect(await f.get("limit=0")).toEqual({ jobs: [], next: null });
});

it("keeps the array client compatible and exposes filtered pages with exact cursors", async () => {
  const f = setup();
  for (const id of ["a", "b", "c"]) f.put(id, "done", `evaluation ${id}`);
  const client = f.client();
  const first = await client.benchJobsPage({ limit: 2, search: "evaluation", state: "done" });
  expect(first.jobs.map((job) => job.id)).toEqual(["c", "b"]);
  expect(first.next).toEqual({ createdAt: at, id: "b" });
  expect(
    (
      await client.benchJobsPage({
        limit: 2,
        before: first.next ?? undefined,
        search: "evaluation",
        state: "done",
      })
    ).jobs.map((job) => job.id),
  ).toEqual(["a"]);
  expect((await client.benchJobs(2)).map((job) => job.id)).toEqual(["c", "b"]);
});

it("supports CLI history search, full traversal and JSON page envelopes", async () => {
  const f = setup();
  for (let i = 0; i < 205; i++)
    f.put(`job-${String(i).padStart(3, "0")}`, "done", `历史 evaluation ${i}`);
  const client = f.client();
  const print = vi.fn();
  const command = () => {
    const program = new Command().exitOverride();
    registerBench(program, async () => client, print);
    return program;
  };
  await command().parseAsync(
    ["bench", "jobs", "--search", "历史", "--state", "done", "--limit", "31", "--all", "--json"],
    { from: "user" },
  );
  const all = print.mock.calls[0]?.[1] as BenchJob[];
  expect(all).toHaveLength(205);
  expect(new Set(all.map((job) => job.id)).size).toBe(205);
  expect(all.at(-1)?.id).toBe("job-000");
  print.mockClear();
  await command().parseAsync(["bench", "jobs", "--limit", "2", "--page"], { from: "user" });
  const page = BenchJobList.parse(print.mock.calls[0]?.[1]);
  expect(print.mock.calls[0]?.[0]).toBe(true);
  expect(page.next).toEqual({ createdAt: at, id: "job-203" });
  print.mockClear();
  await command().parseAsync(
    ["bench", "jobs", "--limit", "2", "--before", JSON.stringify(page.next)],
    { from: "user" },
  );
  expect((print.mock.calls[0]?.[1] as BenchJob[] | undefined)?.[0]?.id).toBe("job-202");
  expect(print.mock.calls[0]?.[2]()).toContain("More evaluations are available");
  for (const args of [
    ["--limit", "1.5"],
    ["--state", "unknown"],
    ["--all", "--limit", "0"],
    ["--all", "--page"],
  ]) {
    await expect(
      command().parseAsync(["bench", "jobs", ...args], { from: "user" }),
    ).rejects.toThrow();
  }
});

it("exports the entire folder across pages, deduplicating IDs and batching large URLs", async () => {
  const f = setup();
  const expected: string[] = [];
  for (let i = 0; i <= 1000; i++) {
    const id = `20261217-171908-${String(i).padStart(4, "0")}`;
    const folder = i === 0 ? "study/old" : i > 750 ? "study" : "study-other";
    f.put(id, "done", id, "empty", folder);
    if (folder !== "study-other") expected.unshift(id);
  }
  const client = f.client();
  const batches = vi.spyOn(client, "benchExperimentConfig");
  const program = new Command().exitOverride();
  registerBench(program, async () => client, vi.fn());
  vi.spyOn(console, "error").mockImplementation(() => {});
  const file = join(f.home, "study.json");
  await program.parseAsync(
    ["bench", "export-config", "20261217-171908-1000", "--folder", "study", "-o", file],
    { from: "user" },
  );
  const result = ExperimentConfig.parse(JSON.parse(readFileSync(file, "utf8")));
  expect(result.jobs.map((job) => job.id)).toEqual(expected);
  expect(batches.mock.calls.length).toBeGreaterThan(1);
  expect(result.setup.filter((line) => line.startsWith("orbit bench rerun"))).toHaveLength(1);
});

async function rerunFixture() {
  const f = setup();
  vi.spyOn(TrialMachine.prototype, "advanceAll").mockImplementation(() => {});
  vi.spyOn(AdapterClient.prototype, "tasks").mockResolvedValue(
    AdapterTasksResponse.parse({
      tasks: [{ id: "one", title: null, supported: true, reason: null, tags: {} }],
    }),
  );
  f.registry.put({ name: "fixture", path: f.home, adapter: process.execPath });
  const client = f.client();
  const ids = ["a", "b", "c"];
  for (const id of ids) f.put(id);
  const config = await client.benchExperimentConfig(ids);
  const file = join(f.home, "experiment.json");
  writeFileSync(file, JSON.stringify(config));
  const print = vi.fn();
  const progress = vi.spyOn(console, "error").mockImplementation(() => {});
  const run = (...args: string[]) => {
    const program = new Command().exitOverride();
    registerBench(program, async () => client, print);
    return program.parseAsync(["bench", "rerun", file, "--json", ...args], { from: "user" });
  };
  return { f, client, config, file, print, progress, run };
}

it("rejects incomplete job selection and missing lookup support before submitting", async () => {
  const { client, run } = await rerunFixture();
  const submit = vi.spyOn(client, "benchSubmit");
  const lookup = vi
    .spyOn(client, "benchSubmission")
    .mockRejectedValue(new Error("unsupported lookup"));
  await expect(run("--job", "a", "--job", "unknown")).rejects.toThrow("unknown");
  expect(lookup).not.toHaveBeenCalled();
  await expect(run("--job", "a")).rejects.toThrow("unsupported lookup");
  expect(submit).not.toHaveBeenCalled();
});

it.each(["missing", "incomplete", "wrong request", "wrong digest"])(
  "stops reruns on %s acknowledgement and retains the observed Job ID",
  async (problem) => {
    const { client, print, run, progress } = await rerunFixture();
    const submit = vi.spyOn(client, "benchSubmit");
    try {
      let args: string[] = [];
      if (problem === "wrong digest") {
        submit.mockRejectedValueOnce(new Error("interrupted before delivery"));
        await run();
        args = ["--resume", print.mock.calls.at(-1)?.[1].resume];
        submit.mockClear();
      }
      const original = globalThis.fetch;
      vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
        const response = await original(url, init);
        if (!url.endsWith("/bench/jobs") || init?.method !== "POST") return response;
        const job = BenchJob.parse(await response.json());
        const submission = { ...job.submission };
        if (problem === "incomplete") delete submission.payloadDigest;
        if (problem === "wrong request")
          submission.requestId = "6fdcbf8a-4101-49aa-ae88-56bf00295e92";
        if (problem === "wrong digest") submission.payloadDigest = `sha256:${"a".repeat(64)}`;
        return Response.json({
          ...job,
          submission: problem === "missing" ? undefined : submission,
        });
      });
      await run(...args);
      expect(process.exitCode).toBe(1);
      const receipt = print.mock.calls.at(-1)?.[1];
      expect(receipt).toMatchObject({
        resume: null,
        accepted: [],
        error: { source: "a", jobId: expect.any(String) },
        remaining: [{ source: "b" }, { source: "c" }],
      });
      expect(receipt.error.message).toContain(receipt.error.jobId);
      expect(progress).toHaveBeenLastCalledWith(expect.stringContaining("Do not resume"));
      expect(submit).toHaveBeenCalledTimes(1);
    } finally {
      process.exitCode = 0;
    }
  },
);

it("prechecks a batch, recovers a lost second receipt, and keeps intentional reruns independent", async () => {
  const { f, client, config, file, print, progress, run } = await rerunFixture();
  const original = client.benchSubmit;
  const submit = vi
    .spyOn(client, "benchSubmit")
    .mockImplementationOnce(original)
    .mockImplementationOnce(async (...args) => {
      await original(...args);
      throw new Error("response lost");
    });
  const second = config.jobs[1];
  if (!second) throw new Error("Missing second job");
  second.rerun.tasks = ["missing"];
  writeFileSync(file, JSON.stringify(config));
  await expect(run()).rejects.toThrow(/b: .*missing.*No job submitted/s);
  expect(submit).not.toHaveBeenCalled();
  second.rerun.tasks = ["one"];
  writeFileSync(file, JSON.stringify(config));
  await run("--check");
  expect(submit).not.toHaveBeenCalled();
  try {
    await run();
    expect(process.exitCode).toBe(1);
  } finally {
    process.exitCode = 0;
  }
  const receipt = print.mock.calls.at(-1)?.[1];
  expect(receipt).toMatchObject({
    accepted: [
      { source: "a", jobId: expect.any(String), requestId: submit.mock.calls[0]?.[0].requestId },
    ],
    error: {
      source: "b",
      message: "response lost",
      requestId: submit.mock.calls[1]?.[0].requestId,
    },
    remaining: [{ source: "c", requestId: expect.any(String) }],
  });
  expect(progress).toHaveBeenCalledWith(expect.stringContaining(`--resume ${receipt.resume}`));
  const recover = ["--resume", receipt.resume];
  await expect(run(...recover, "--folder", "changed")).rejects.toThrow("original selected jobs");
  await expect(run(...recover, "--strict")).rejects.toThrow("original selected jobs");
  await expect(run(...recover, "--job", "a")).rejects.toThrow("original selected jobs");
  expect(submit).toHaveBeenCalledTimes(2);
  await run(...recover);
  expect(submit).toHaveBeenCalledTimes(3);
  expect(submit.mock.calls[2]?.[0].requestId).toBe(receipt.remaining[0].requestId);
  expect(f.store.listJobs()).toHaveLength(6);
  const recovered = print.mock.calls.at(-1)?.[1] as BenchJob[];
  expect(recovered[0]?.id).toBe(receipt.accepted[0].jobId);
  expect(recovered[1]?.submission?.requestId).toBe(receipt.error.requestId);
  await run();
  expect(f.store.listJobs()).toHaveLength(9);
  expect(new Set(submit.mock.calls.map(([body]) => body.requestId)).size).toBe(6);
});

it("does not label old-server or repeated-cursor results as complete history", async () => {
  const f = setup();
  const client = f.client();
  vi.stubGlobal("fetch", async () => Response.json({ jobs: [] }));
  expect(await client.benchJobs()).toEqual([]);
  await expect(client.benchJobsPage({ search: "older" })).rejects.toThrow(
    "cannot query evaluation history",
  );
  const pages = vi.spyOn(client, "benchJobsPage").mockResolvedValue({ jobs: [] });
  const print = vi.fn();
  const program = new Command().exitOverride();
  registerBench(program, async () => client, print);
  await expect(program.parseAsync(["bench", "jobs", "--all"], { from: "user" })).rejects.toThrow(
    "cannot query evaluation history",
  );
  expect(print).not.toHaveBeenCalled();
  pages
    .mockResolvedValueOnce({ jobs: [], next: { createdAt: at, id: "same" } })
    .mockResolvedValueOnce({ jobs: [] });
  await expect(program.parseAsync(["bench", "jobs", "--all"], { from: "user" })).rejects.toThrow(
    "stopped returning evaluation page cursors",
  );
  expect(print).not.toHaveBeenCalled();
  pages.mockResolvedValue({ jobs: [], next: { createdAt: at, id: "same" } });
  await expect(program.parseAsync(["bench", "jobs", "--all"], { from: "user" })).rejects.toThrow(
    "repeated evaluation page cursor",
  );
  expect(print).not.toHaveBeenCalled();
});
