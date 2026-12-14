// Real SQLite and HTTP routing with synthetic retained jobs; execution is never started.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { afterEach, expect, it, vi } from "vitest";
import { BenchmarkRegistry } from "../src/bench/library/registry.ts";
import { BenchService } from "../src/bench/service.ts";
import { registerBench } from "../src/cli/bench.ts";
import { OrbitClient } from "../src/client/index.ts";
import { ensureHome, orbitPaths } from "../src/config/paths.ts";
import { BenchJob, BenchJobList, Outcome, Trial } from "../src/contracts/index.ts";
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
  ) => {
    const job = BenchJob.parse({
      id,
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
  return { store, bench, app, request, get, put, trial, client };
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
