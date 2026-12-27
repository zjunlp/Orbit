// Real SQLite and HTTP routing with synthetic retained jobs; execution is never started.
import {
  linkSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { afterEach, expect, it, vi } from "vitest";
import { AdapterClient } from "../src/bench/library/adapter-client.ts";
import { BenchmarkRegistry } from "../src/bench/library/registry.ts";
import { BenchService } from "../src/bench/service.ts";
import { TrialMachine } from "../src/bench/trials.ts";
import { registerBench } from "../src/cli/bench.ts";
import { formatJob } from "../src/cli/bench-format.ts";
import { waitForBench } from "../src/cli/bench-submission.ts";
import { OrbitClient } from "../src/client/index.ts";
import { ensureHome, orbitPaths } from "../src/config/paths.ts";
import {
  AdapterTasksResponse,
  BenchJob,
  BenchJobDetail,
  BenchJobList,
  BenchJobMethodsList,
  BenchJobSummaryList,
  ExperimentConfig,
  Lease,
  Outcome,
  Run,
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

it("uses the same literal search on a read-only snapshot without retaining a writer's results", () => {
  const f = setup();
  const a = f.put("a", "done", "旧版 ÉVALUATION 50%_", "reference-v1");
  f.put("b", "done", "旧版 ÉVALUATION 50%_", "reference-v2");
  const reader = new Store(orbitPaths({ ORBIT_HOME: f.home }).db, { readOnly: true });
  cleanups.push(() => reader.close());
  const filter = { search: "évaluation 50%_", state: "done" as const };
  const rows = () => reader.listJobKeys(10, filter);
  reader.db.exec("BEGIN");
  const initial = rows();
  expect(initial).toEqual(f.store.listJobKeys(10, filter));
  expect(reader.listJobKeys(1, { ...filter, before: initial[0] })).toEqual([
    { id: "a", createdAt: at },
  ]);
  expect(reader.listJobs(10, { search: "REFERENCE-V2" }).map((job) => job.id)).toEqual(["b"]);
  f.put("b", "done", "changed");
  expect(rows()).toEqual(initial);
  reader.db.exec("ROLLBACK");
  expect(rows()).toEqual([{ id: "a", createdAt: at }]);
  expect(() => reader.putJob(a)).toThrow(/readonly/i);
});

it("keeps literal search stable when a job name contains an unpaired surrogate", () => {
  const f = setup();
  f.put("split", "done", "left\ud800middle\udc00right");
  f.put("plain", "done", "Été 🚀\0%_");
  const reader = new Store(orbitPaths({ ORBIT_HOME: f.home }).db, { readOnly: true });
  cleanups.push(() => reader.close());
  const terms = ["left\ufffdmiddle", "middle\ufffdright", "middle", "été 🚀\0%_"];
  const matches = (store: Store) =>
    terms.map((search) => store.listJobKeys(10, { search }).map((row) => row.id));
  const expected = matches(reader);
  expect(expected.slice(2)).toEqual([["split"], ["plain"]]);
  expect(matches(f.store)).toEqual(expected);
  f.bench.jobSummaries(2);
  expect(matches(f.store)).toEqual(expected);
});

it("keeps cached and uncached history search identical across edits and rollbacks", () => {
  const f = setup();
  const plain = f.put("plain");
  f.store.putJob({ ...plain, spec: { ...plain.spec, name: undefined } });
  const base = f.put("scored", "done", "Été 50%_", "one");
  const job = BenchJob.parse({
    ...base,
    spec: { ...base.spec, methods: [...base.spec.methods, { name: "two", agent: "oracle" }] },
  });
  f.store.putJob(job);
  const ids = (search: string) => f.store.listJobKeys(10, { search }).map((row) => row.id);
  const terms = ["plain PLAIN", "été 50%_ scored", "FIXTURE one TWO", "fixture one missing"];
  const expected = [["plain"], ["scored"], ["scored"], []];
  expect(terms.map(ids)).toEqual(expected);
  f.bench.jobSummaries(2);
  expect(terms.map(ids)).toEqual(expected);
  expect(() =>
    f.store.tx(() => {
      f.put("scored", "running", "temporary");
      expect(ids("temporary")).toEqual(["scored"]);
      expect(ids("one two")).toEqual([]);
      f.bench.jobSummaries(2);
      throw new Error("rollback");
    }),
  ).toThrow("rollback");
  expect(terms.map(ids)).toEqual(expected);
  f.bench.jobSummaries(2);
  f.put("scored", "running", "renamed");
  expect(ids("one two")).toEqual([]);
  expect(ids("RENAMED")).toEqual(["scored"]);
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
    for (const [view, schema] of [
      ["methods", BenchJobMethodsList],
      ["summary", BenchJobSummaryList],
    ] as const) {
      const raw = await (await f.request(`state=${state}&view=${view}`)).json();
      expect(raw).toEqual(schema.parse(result));
    }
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
    "view=typo",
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
  expect(await (await f.request("view=summary&limit=0")).json()).toEqual({ jobs: [], next: null });
  expect(await (await f.request("view=methods&limit=0")).json()).toEqual({ jobs: [], next: null });
});

it("returns only list fields and the same scores and cursors for large plans", async () => {
  const f = setup();
  f.put("a", "done", "旧版");
  const base = f.put("b", "done", "旧版 2", "model", "study");
  const digest = (n: number) => `sha256:${n.toString(16).padStart(64, "0")}`;
  const items = Array.from({ length: 5000 }, (_, i) => ({
    sampleId: digest(i),
    taskId: `task-${i}`,
    benchmarkProfile: "fixture",
    initialStateId: String(i),
    initialStateDigest: digest(i + 1),
    environmentSeed: i,
    policySeed: 0,
    repetition: 0,
  }));
  const job = BenchJob.parse({
    ...base,
    spec: {
      ...base.spec,
      seeds: undefined,
      samplePlan: { version: 1, items, digest: digest(1) },
      methods: [
        {
          name: "model",
          agent: "external",
          entrypoint: "custom",
          config: { prompt: "long private input" },
        },
      ],
      calibration: { noOracle: items.map((i) => i.taskId) },
    },
  });
  f.store.putJob(job);
  f.trial(job, false);
  const filter = `limit=1&search=${encodeURIComponent("旧版")}&state=done`;
  const full = await f.get(filter);
  expect(full.jobs[0]?.spec.samplePlan?.items).toHaveLength(5000);
  expect(full.jobs[0]?.spec.methods[0]?.config).toHaveProperty("prompt");
  const response = await f.request(`view=summary&${filter}`);
  expect(response.status).toBe(200);
  const text = await response.text();
  expect(text.length).toBeLessThan(1024);
  expect(JSON.parse(text)).toEqual(BenchJobSummaryList.parse(full));
  expect(JSON.parse(text).jobs[0].spec).toEqual({
    name: "旧版 2",
    benchmark: "fixture",
    methods: [{ name: "model", agent: "external" }],
    calibration: {},
  });
  const aggregate = vi.spyOn(f.store, "jobSummaries");
  const methods = await (await f.request(`view=methods&${filter}`)).text();
  expect(methods.length).toBeLessThan(1024);
  expect(JSON.parse(methods)).toEqual(BenchJobMethodsList.parse(full));
  expect(JSON.parse(methods).jobs[0].spec.methods).toEqual(job.spec.methods);
  expect(aggregate).not.toHaveBeenCalled();
  f.store.deleteJob("b");
  const next = await f.request(
    `view=summary&${filter}&before=${encodeURIComponent(JSON.stringify(full.next))}`,
  );
  expect(BenchJobSummaryList.parse(await next.json()).jobs.map((j) => j.id)).toEqual(["a"]);
});

it("revalidates stored history only for the same view, metric and page", async () => {
  const f = setup();
  const job = f.put("a", "done", "alpha");
  f.trial(job, true);
  const methods = vi.spyOn(f.store, "methodJobs");
  const summaries = vi.spyOn(f.store, "summarizedJobs");
  const read = (path: string, tag = "") =>
    f.app.request(`/api/v1/${path}`, {
      headers: { authorization: "Bearer fixture", "If-None-Match": tag },
    });
  const list = "bench/jobs?view=summary&limit=5&search=alpha";
  const metric = "methods?metric=score";
  const metricTag = (await read(metric)).headers.get("etag") ?? "";
  const listTag = (await read(list)).headers.get("etag") ?? "";
  methods.mockClear();
  summaries.mockClear();
  for (const [path, tag] of [
    [metric, metricTag],
    [list, listTag],
  ] as const) {
    const same = await read(path, tag);
    expect(same.status).toBe(304);
    expect(same.headers.get("etag")).toBe(tag);
    expect(same.headers.get("cache-control")).toBe("no-store");
    expect(await same.text()).toBe("");
  }
  expect(methods).not.toHaveBeenCalled();
  expect(summaries).not.toHaveBeenCalled();
  expect((await read("methods", metricTag)).status).toBe(200);
  expect((await read("methods?metric=time", metricTag)).status).toBe(200);
  expect((await read(list, metricTag)).status).toBe(200);
  const before = encodeURIComponent(JSON.stringify({ createdAt: at, id: "a" }));
  for (const path of [
    list.replace("alpha", "beta"),
    list.replace("limit=5", "limit=1"),
    `${list}&state=verifying`,
    `${list}&before=${before}`,
    "bench/jobs?view=methods",
    "bench/jobs",
  ])
    expect((await read(path, listTag)).status).toBe(200);
  expect((await read(`${list}&state=unknown`, listTag)).status).toBe(400);
  f.trial(job, false);
  const changed = await read(list, listTag);
  expect(changed.status).toBe(200);
  expect(BenchJobSummaryList.parse(await changed.json()).jobs[0]?.summary[0]?.valid).toBe(1);
  expect((await read(metric, metricTag)).status).toBe(200);
});

it("revalidates a full evaluation without reading the same unchanged Trials", async () => {
  const f = setup();
  const job = f.put("left", "running");
  f.trial(job, true);
  f.put("right");
  const read = (tag = "", id = "left", query = "") =>
    f.app.request(`/api/v1/bench/jobs/${id}${query}`, {
      headers: { authorization: "Bearer fixture", "If-None-Match": tag },
    });
  const trials = vi.spyOn(f.store, "trials");
  const response = await read();
  const tag = response.headers.get("etag") ?? "";
  expect(tag).toMatch(/^W\/"[^"]+"$/);
  expect(response.headers.get("cache-control")).toContain("no-store");
  expect(BenchJobDetail.parse(await response.json()).trials[0]?.state).toBe("verifying");
  for (const validator of [tag, `"old", ${tag.slice(2)}`]) {
    const same = await read(validator, job.id, "?view=full");
    expect(same.status).toBe(304);
    expect(same.headers.get("etag")).toBe(tag);
    expect(await same.text()).toBe("");
  }
  expect(trials).toHaveBeenCalledTimes(1);
  expect((await read(tag, job.id, "?display=table")).status).toBe(200);
  expect((await read(tag, "right")).status).toBe(200);
  expect((await read(tag, "missing")).status).toBe(404);
  expect((await read("*", "missing")).status).toBe(404);
  for (const view of ["job", "wait"])
    expect((await read(tag, job.id, `?view=${view}`)).status).toBe(200);
  f.trial(job, false);
  const changed = await read(tag);
  expect(changed.headers.get("etag")).not.toBe(tag);
  expect(BenchJobDetail.parse(await changed.json()).trials[0]?.state).toBe("done");
  const updated = changed.headers.get("etag") ?? "";
  f.put(job.id, "done");
  expect(BenchJobDetail.parse(await (await read(updated)).json()).job.state).toBe("done");
});

it("reads a complete frozen job without looking up its Trials or summarizing scores", async () => {
  const f = setup();
  const job = f.put("source", "done", "copy this", "custom", "study");
  f.trial(job, false);
  const client = f.client();
  const details = await client.benchJob(job.id);
  expect(details.trials).toHaveLength(1);
  const trials = vi.spyOn(f.store, "trials");
  const aggregate = vi.spyOn(f.store, "jobSummaries");
  const request = (view: string) =>
    f.app.request(`/api/v1/bench/jobs/${job.id}?view=${view}`, {
      headers: { authorization: "Bearer fixture" },
    });
  expect(await (await request("job")).json()).toEqual({ job: details.job });
  expect(await client.benchJobOnly(job.id)).toEqual(details.job);
  await expect(client.benchJobOnly("missing")).rejects.toMatchObject({ status: 404 });
  expect((await request("unknown")).status).toBe(400);
  expect(trials).not.toHaveBeenCalled();
  expect(aggregate).not.toHaveBeenCalled();
  expect(await (await request("full")).json()).toEqual(details);
});

it("keeps previous scores in the same text table without loading a large review", async () => {
  const f = setup();
  const job = f.put("rescored");
  f.trial(job, false);
  const [trial] = f.store.trials(job.id);
  if (!trial?.outcome) throw new Error("missing fixture");
  trial.history = [{ verifyRunId: null, outcome: { ...trial.outcome, score: 0 }, endedAt: at }];
  trial.outcome.review = { files: [], items: [], details: { text: "x".repeat(1500) } };
  f.store.putTrial(trial);
  const client = f.client();
  const full = await client.benchJob(job.id);
  const table = await client.benchJob(job.id, "table");
  expect(full.trials[0]?.outcome?.review).toEqual(trial.outcome.review);
  expect(table.trials[0]?.outcome?.review).toBeNull();
  expect(formatJob(table)).toBe(formatJob(full));
  expect(await client.benchJobPoll(job.id, "table")).toEqual({ status: "ready", detail: table });
});

it("accepts an old full Job response only when it matches the requested ID", async () => {
  const f = setup();
  const job = f.put("source");
  const client = f.client();
  const detail = await client.benchJob(job.id);
  vi.stubGlobal("fetch", async () => Response.json(detail));
  expect(await client.benchJobOnly(job.id)).toEqual(detail.job);
  await expect(client.benchJobOnly("other")).rejects.toThrow(/different evaluation/);
});

it("polls without reading a running Job's plan or fanning out to its Runs", async () => {
  const f = setup();
  const job = f.put("waiting", "running");
  const client = f.client();
  const jobs = vi.spyOn(f.store, "getJob");
  const trials = vi.spyOn(f.store, "trialRecords");
  const response = await f.app.request(`/api/v1/bench/jobs/${job.id}?view=wait`, {
    headers: { authorization: "Bearer fixture" },
  });
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.json()).toEqual({ jobId: job.id, status: "pending" });
  await expect(client.benchJobPoll("missing")).rejects.toMatchObject({ status: 404 });
  expect(jobs).not.toHaveBeenCalled();
  expect(trials).not.toHaveBeenCalled();
  const reads = vi.spyOn(client, "get");
  const poll = vi.spyOn(client, "benchJobPoll");
  const result = await waitForBench(client, job.id, async () => {
    expect(poll).toHaveBeenCalledOnce();
    const finished = f.put(job.id, "done");
    f.trial(finished, false);
  });
  expect(result).toEqual(await client.benchJob(job.id));
  expect(poll).toHaveBeenCalledTimes(2);
  expect(reads).not.toHaveBeenCalled();
});

it("reuses only a committed pending wait while the database is unchanged", () => {
  const f = setup();
  const job = f.put("waiting", "cancelled");
  f.trial(job, false);
  const done = f.store.getTrial(`${job.id}.empty`);
  if (!done) throw new Error("missing fixture");
  const poll = () => f.bench.pollJob(job.id).status;
  const trials = vi.spyOn(f.store, "trialRecords");
  f.trial(job, true);
  expect(poll()).toBe("pending");
  expect(poll()).toBe("pending");
  expect(trials).toHaveBeenCalledOnce();

  f.store.putTrial(done);
  expect(poll()).toBe("ready");
  expect(() =>
    f.store.tx(() => {
      f.trial(job, true);
      expect(poll()).toBe("pending");
      throw new Error("rollback");
    }),
  ).toThrow("rollback");
  expect(poll()).toBe("ready");

  f.trial(job, true);
  expect(poll()).toBe("pending");
  const other = new Store(orbitPaths({ ORBIT_HOME: f.home }).db);
  try {
    other.putTrial(done);
    expect(poll()).toBe("ready");
  } finally {
    other.close();
  }
  f.trial(job, true);
  expect(poll()).toBe("pending");
  f.store.db.exec("UPDATE trials SET doc = json_set(doc, '$.id', 'mismatch')");
  expect(poll).toThrow(/inconsistent trial/);
});

it("checks previous attempts, missing references and the active lease ledger before returning detail", async () => {
  const f = setup();
  const job = f.put("stopped", "cancelled");
  f.trial(job, false);
  const [trial] = f.store.trials(job.id);
  if (!trial?.outcome) throw new Error("missing fixture");
  const current = "solve";
  const earlier = "previous";
  const firstScore = "first-score";
  trial.solveRunId = current;
  trial.priorAttempts = [
    {
      solveRunId: earlier,
      verifyRunId: null,
      outcome: trial.outcome,
      history: [{ verifyRunId: firstScore, outcome: trial.outcome, endedAt: at }],
    },
  ];
  f.store.putTrial(trial);
  const run = Run.parse({
    id: current,
    spec: { backend: "process", command: ["true"] },
    state: "succeeded",
    reason: null,
    exitCode: 0,
    node: "fixture",
    image: null,
    containerId: null,
    lease: null,
    code: null,
    note: "",
    cleanup: "done",
    createdAt: at,
    startedAt: at,
    endedAt: at,
  });
  const client = f.client();
  const poll = () => client.benchJobPoll(job.id);
  f.store.putRun(run);
  f.store.putRun({ ...run, id: earlier });
  await expect(poll()).rejects.toMatchObject({
    status: 404,
    message: expect.stringContaining(firstScore),
  });
  const pending = { status: "pending", jobId: job.id };
  const lease = Lease.parse({
    id: "held",
    runId: firstScore,
    node: "fixture",
    gpuIds: [],
    cpus: 1,
    memGB: 1,
    state: "active",
    createdAt: at,
    releasedAt: null,
  });
  const score = { ...run, id: firstScore };
  f.store.putRun({ ...score, cleanup: "pending" });
  expect(await poll()).toEqual(pending);
  f.store.putRun({ ...score, lease });
  expect(await poll()).toEqual(pending);
  f.store.putRun(score);
  f.store.putLease(lease);
  expect(await poll()).toEqual(pending);
  f.store.putRun({ ...score, cleanup: "failed" });
  expect(await poll()).toEqual({ status: "cleanup_failed", jobId: job.id, runs: [firstScore] });
  await expect(waitForBench(client, job.id)).rejects.toThrow(/cleanup failed.*first-score/);
  f.store.putRun(score);
  f.store.putLease({ ...lease, state: "released", releasedAt: at });
  f.store.putRun({ ...run, id: earlier, state: "running" });
  expect(await poll()).toEqual(pending);
  f.store.putRun({ ...run, id: earlier });
  expect(await poll()).toEqual({ status: "ready", detail: await client.benchJob(job.id) });
  const reads = vi.spyOn(client, "get");
  expect(await waitForBench(client, job.id)).toEqual(await client.benchJob(job.id));
  expect(reads).not.toHaveBeenCalled();
});

it("pages complete method configurations in stable order even when a Job has no name", async () => {
  const f = setup();
  const base = f.put("z");
  f.store.putJob({ ...base, spec: { ...base.spec, name: undefined } });
  for (let i = 0; i < 15; i++) f.put(`entry-${i}`);
  const expected = BenchJobMethodsList.parse(await f.get("limit=13"));
  const { benchJobsPage } = f.client();
  const first = await benchJobsPage({ limit: 13 }, "methods");
  expect(first).toEqual(expected);
  expect(first.jobs[0]?.spec.name).toBeUndefined();
  f.store.deleteJob(first.next?.id as string);
  const last = await benchJobsPage({ before: first.next ?? undefined }, "methods");
  expect(last.next).toBeNull();
  expect(last.jobs.map(({ id }) => id)).toEqual(["entry-10", "entry-1", "entry-0"]);
});

it("refreshes a consolidated job and drops the consumed job from summary pages", () => {
  const f = setup();
  const target = f.put("target");
  const source = f.put("source");
  f.trial(target, true);
  f.trial(source, false);
  const page = () => f.bench.jobSummaries(2).jobs;
  expect(page().map((j) => j.summary[0]?.pending)).toEqual([1, 0]);
  const transferred = f.store.trials(source.id).map((t) => ({ ...t, jobId: target.id }));
  f.store.consolidateJob(target, transferred, [source.id], []);
  expect(page()).toMatchObject([{ id: target.id, summary: [{ pending: 0, valid: 1 }] }]);
  f.put(source.id, "running", "recreated");
  expect(page()[1]).toMatchObject({ spec: { name: "recreated" }, summary: [{ trials: 0 }] });
});

it("reuses only unchanged job summaries and never publishes rolled back or mutated results", () => {
  const f = setup();
  const first = f.put("first");
  const second = f.put("second");
  f.trial(first, false);
  f.trial(second, true);
  const aggregate = vi.spyOn(f.store, "jobSummaries");
  const page = () => f.bench.jobSummaries(2);
  const initial = page();
  expect(aggregate).toHaveBeenCalledOnce();
  const result = initial.jobs[0]?.summary[0];
  if (!result) throw new Error("expected a fixture summary");
  result.valid = 100;
  expect(page().jobs[0]?.summary[0]?.valid).toBe(0);
  expect(aggregate).toHaveBeenCalledOnce();
  f.trial(second, false);
  expect(page().jobs[0]?.summary[0]?.valid).toBe(1);
  expect(aggregate.mock.calls.at(-1)?.[0].map((j) => j.id)).toEqual(["second"]);
  expect(() =>
    f.store.tx(() => {
      f.trial(first, true);
      expect(page().jobs[1]?.summary[0]?.pending).toBe(1);
      throw new Error("rollback");
    }),
  ).toThrow("rollback");
  expect(page().jobs[1]?.summary[0]?.pending).toBe(0);
  f.store.putJob({ ...second, folder: "moved" });
  expect(page().jobs[0]?.folder).toBe("moved");
  f.store.deleteJob("second");
  f.put("second", "running", "replacement");
  expect(page().jobs[0]).toMatchObject({
    state: "running",
    spec: { name: "replacement" },
    summary: [{ trials: 0 }],
  });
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

it("overwrites an existing export but protects links and changes during export", async () => {
  const f = setup();
  f.put("job");
  const file = join(f.home, "study.json");
  const client = vi.fn(async () => f.client());
  const run = () => {
    const program = new Command().exitOverride();
    registerBench(program, client, vi.fn());
    return program.parseAsync(["bench", "export-config", "job", "-o", file], { from: "user" });
  };
  vi.spyOn(console, "error").mockImplementation(() => {});
  const target = join(f.home, "notes");
  writeFileSync(target, "notes");
  for (const link of [symlinkSync, linkSync]) {
    link(target, file);
    await expect(run()).rejects.toThrow(/regular file/);
    expect(client).not.toHaveBeenCalled();
    expect(readFileSync(target, "utf8")).toBe("notes");
    rmSync(file);
  }
  client.mockImplementationOnce(async () => {
    writeFileSync(file, "new notes");
    return f.client();
  });
  await expect(run()).rejects.toThrow(/EEXIST/);
  expect(readFileSync(file, "utf8")).toBe("new notes");
  client.mockImplementationOnce(async () => {
    rmSync(file);
    symlinkSync(target, file);
    return f.client();
  });
  await expect(run()).rejects.toThrow();
  expect(readFileSync(target, "utf8")).toBe("notes");
  rmSync(file);
  writeFileSync(file, "previous".repeat(1000));
  client.mockImplementationOnce(async () => {
    renameSync(target, file);
    return f.client();
  });
  await expect(run()).rejects.toThrow(/changed before publication/);
  expect(readFileSync(file, "utf8")).toBe("notes");

  rmSync(file);
  writeFileSync(file, "previous".repeat(1000), { mode: 0o600 });
  await run();
  expect(JSON.parse(readFileSync(file, "utf8")).jobs[0].id).toBe("job");
  expect(statSync(file).mode & 0o777).toBe(0o600);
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
  const progress = vi.spyOn(console, "error").mockImplementation(() => {});
  const file = join(f.home, "study plan.json");
  await program.parseAsync(
    ["bench", "export-config", "20261217-171908-1000", "--folder", "study", "-o", file],
    { from: "user" },
  );
  const result = ExperimentConfig.parse(JSON.parse(readFileSync(file, "utf8")));
  expect(result.jobs.map((job) => job.id)).toEqual(expected);
  expect(progress).toHaveBeenLastCalledWith(`orbit bench rerun '${file}' --check`);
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

it("rejects misspelled rerun fields before a task selection can expand to all tasks", async () => {
  const { client, config, file, run } = await rerunFixture();
  const health = vi.spyOn(client, "health");
  const jobs = config.jobs.map((job, index) =>
    index === 1 ? { ...job, rerun: { ...job.rerun, tasks: undefined, task: ["one"] } } : job,
  );
  writeFileSync(file, JSON.stringify({ ...config, jobs }));
  const error = /bench rerun job 2: unknown submission field/;
  await expect(run("--check")).rejects.toThrow(error);
  await expect(run()).rejects.toThrow(error);
  const [first] = config.jobs;
  if (!first) throw new Error("missing fixture job");
  const methods = first.rerun.methods.map((method) => ({ ...method, modal: "fixture" }));
  const job = { ...first, rerun: { ...first.rerun, methods } };
  writeFileSync(file, JSON.stringify({ ...config, jobs: [job] }));
  await expect(run("--check")).rejects.toThrow("bench rerun job 1: methods[0]: unknown field");
  expect(health).not.toHaveBeenCalled();
});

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
