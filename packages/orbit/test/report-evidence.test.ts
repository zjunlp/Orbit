// Evidence pinned to report revisions: a rescored trial keeps the solve and verdict each revision
// adopted, and a report that failed to publish is written again instead of leaving the older one.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { selectTrajectories } from "../src/bench/evidence/trajectories.ts";
import { BenchmarkRegistry } from "../src/bench/library/registry.ts";
import { ReportPublisher } from "../src/bench/publication.ts";
import { BenchService } from "../src/bench/service.ts";
import { buildReport } from "../src/bench/summary.ts";
import { ensureHome, orbitPaths } from "../src/config/paths.ts";
import {
  BenchJob,
  BenchReportVersion,
  type Outcome,
  Run,
  TrajectoryExportRequest,
  Trial,
} from "../src/contracts/index.ts";
import { adoptedScoring } from "../src/contracts/metrics.ts";
import { UserError } from "../src/lib/errors.ts";
import { RunService } from "../src/runs/service.ts";
import { Store } from "../src/store/index.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const c of cleanups.splice(0).reverse()) c();
  vi.useRealTimers();
});
const at = "2026-12-13T00:00:00.000Z";
const outcome = (evaluation: Outcome["evaluation"], score: number | null): Outcome => ({
  execution: "succeeded",
  evaluation,
  score,
  maxScore: 1,
  issues: [],
  cleanup: "done",
  review: null,
});
const run = (id: string) =>
  Run.parse({
    id,
    spec: { image: "x", command: ["true"] },
    state: "succeeded",
    reason: null,
    exitCode: 0,
    node: "n",
    image: null,
    containerId: null,
    lease: null,
    code: null,
    cleanup: "done",
    note: "",
    createdAt: at,
    startedAt: at,
    endedAt: at,
  });

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "orbit-report-evidence-"));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  const paths = orbitPaths({ ORBIT_HOME: home });
  ensureHome(paths);
  const store = new Store(paths.db);
  cleanups.push(() => store.close());
  for (const id of ["solve", "verify-1", "verify-2"]) store.putRun(run(id));
  const job = BenchJob.parse({
    id: "job",
    spec: { benchmark: "b", tasks: ["t"], methods: [{ name: "m", agent: "empty" }] },
    official: { name: "accuracy", errors: "fail", unit: "sample" },
    state: "done",
    createdAt: at,
    endedAt: at,
  });
  store.putJob(job);
  // R1 adopts solve + verify-1 (invalid: the verifier's infrastructure failed).
  const trial = Trial.parse({
    id: "job.00001",
    jobId: "job",
    task: "t",
    method: "m",
    seed: 1,
    state: "done",
    solveRunId: "solve",
    verifyRunId: "verify-1",
    outcome: outcome("invalid", null),
    createdAt: at,
    endedAt: at,
  });
  store.putTrial(trial);
  store.addReport(buildReport(job, [trial], "finished", 1, at, (id) => store.getRun(id)));
  // A rescore keeps the solve, moves verify-1 to history and adopts verify-2 (valid 1).
  const rescored = {
    ...trial,
    verifyRunId: "verify-2",
    outcome: outcome("valid", 1),
    history: [{ verifyRunId: "verify-1", outcome: outcome("invalid", null), endedAt: at }],
  };
  store.putTrial(rescored);
  return { home, paths, store, job, trial: rescored };
}

it("selects the solve and verdict each report revision adopted", () => {
  const f = fixture();
  f.store.addReport(buildReport(f.job, [f.trial], "rescore", 2, at, (id) => f.store.getRun(id)));
  const adopted = (verifyRunId: string) =>
    adoptedScoring(f.trial, { solveRunId: "solve", verifyRunId })?.outcome;
  expect(adopted("verify-1")?.evaluation).toBe("invalid");
  expect(adopted("verify-2")?.evaluation).toBe("valid");
  expect(adopted("gone")).toBeUndefined();
  const pick = (reportRevision: number) =>
    selectTrajectories(
      f.store,
      TrajectoryExportRequest.parse({ jobs: ["job"], reportRevision, out: "/tmp/x" }),
    )[0]?.contexts[0]?.outcome?.evaluation;
  expect(pick(1)).toBe("invalid");
  expect(pick(2)).toBe("valid");
  expect(() => pick(3)).toThrow(/no report revision 3/);
  expect(() =>
    TrajectoryExportRequest.parse({ trials: ["job.00001"], reportRevision: 1, out: "/tmp/x" }),
  ).toThrow(/one job/);
});

it("keeps the verdict a revision published after the same Runs are judged again in place", () => {
  const f = fixture();
  f.store.addReport(buildReport(f.job, [f.trial], "rescore", 2, at, (id) => f.store.getRun(id)));
  const pick = (reportRevision: number) =>
    selectTrajectories(
      f.store,
      TrajectoryExportRequest.parse({ jobs: ["job"], reportRevision, out: "/tmp/x" }),
    )[0]?.contexts[0]?.outcome;
  expect(pick(2)).toMatchObject({ evaluation: "valid", score: 1 });
  // Same Runs, new verdict (as a consolidation reclassifying in place would write).
  f.store.putTrial({ ...f.trial, outcome: outcome("valid", 0) });
  expect(pick(2)).toMatchObject({ evaluation: "valid", score: 1, maxScore: 1 });
  expect(pick(1)).toMatchObject({ evaluation: "invalid", score: null });
});

it("refuses an older revision without a frozen verdict once it was judged again in place", () => {
  const f = fixture();
  const legacy = buildReport(f.job, [f.trial], "rescore", 2, at, (id) => f.store.getRun(id));
  for (const m of legacy.methods) for (const e of m.entries) delete e.verdict;
  f.store.addReport(legacy);
  const pick = (reportRevision: number) =>
    selectTrajectories(
      f.store,
      TrajectoryExportRequest.parse({ jobs: ["job"], reportRevision, out: "/tmp/x" }),
    )[0]?.contexts[0]?.outcome;
  expect(pick(2)).toMatchObject({ evaluation: "valid", score: 1 });
  f.store.putTrial({ ...f.trial, outcome: outcome("valid", 0) });
  expect(() => pick(2)).toThrow(/judged again after report 2/);
  f.store.putTrial({ ...f.trial, outcome: outcome("invalid", null) });
  expect(() => pick(2)).toThrow(/judged again after report 2/);
});

it("omits the outcome when a legacy report pinned latency but not the score", () => {
  const f = fixture();
  f.job.metrics = [{ name: "latency", label: "Latency", primary: true, higherIsBetter: false }];
  f.trial.outcome.metrics = { latency: 7 };
  f.store.putTrial(f.trial);
  const legacy = buildReport(f.job, [f.trial], "rescore", 2, at, (id) => f.store.getRun(id));
  for (const m of legacy.methods) for (const e of m.entries) delete e.verdict;
  f.store.addReport(legacy);
  const request = TrajectoryExportRequest.parse({
    jobs: ["job"],
    reportRevision: 2,
    out: "/tmp/x",
  });
  const pick = () => selectTrajectories(f.store, request)[0]?.contexts[0]?.outcome;
  expect(pick()).toBeNull();
  f.store.putTrial({ ...f.trial, outcome: { ...f.trial.outcome, score: 0 } });
  expect(pick()).toBeNull();
  f.store.putTrial({ ...f.trial, outcome: { ...f.trial.outcome, metrics: { latency: 9 } } });
  expect(() => pick()).toThrow(/judged again after report 2/);
});

function service(f: ReturnType<typeof fixture>, store = f.store) {
  const runs = new RunService({ store, paths: f.paths, probe: vi.fn() });
  const log = vi.fn();
  const bench = new BenchService({
    store,
    paths: f.paths,
    runs,
    log,
    registry: new BenchmarkRegistry(f.paths.benchmarks),
  });
  cleanups.push(() => bench.stop());
  return { bench, runs, log };
}

const original = (s: Store) =>
  s.db.prepare("SELECT doc FROM bench_reports WHERE job_id = 'job' AND revision = 1").get()?.doc;

it("projects only committed report metadata across gaps, rollbacks and replacement jobs", () => {
  const f = fixture();
  const { store, job, trial } = f;
  const { bench } = service(f);
  const first = store.report(job.id, 1);
  const third = buildReport(job, [trial], "rescore", 3, at);
  delete third.deliverable;
  store.addReport(third);
  const expected = [first, third].map((r) => BenchReportVersion.parse(r));
  const full = vi.spyOn(store, "reports");
  const consume = vi.spyOn(BenchReportVersion, "parse");
  const versions = bench.reportVersions(job.id);
  expect(versions).toEqual(expected);
  expect(versions[0]?.methods[0]).not.toHaveProperty("entries");
  expect(versions[1]).not.toHaveProperty("deliverable");
  versions[0]?.methods.splice(0);
  expect(bench.reportVersions(job.id)).toEqual(expected);
  expect(consume).toHaveBeenCalledTimes(2);
  expect(full).not.toHaveBeenCalled();
  expect(() =>
    store.tx(() => {
      store.addReport({ ...third, revision: 4, reason: "finished" });
      expect(bench.reportVersions(job.id).at(-1)?.reason).toBe("finished");
      throw new Error("rollback");
    }),
  ).toThrow("rollback");
  expect(bench.reportVersions(job.id)).toEqual(expected);
  store.addReport({ ...third, revision: 4 });
  expect(bench.reportVersions(job.id).at(-1)?.reason).toBe("rescore");
  store.deleteJob(job.id);
  expect(() => bench.reportVersions(job.id)).toThrow(/not found/);
  store.putJob(job);
  expect(bench.reportVersions(job.id)).toEqual([]);
  store.addReport({ ...third, revision: 1 });
  expect(bench.reportVersions(job.id)[0]?.reason).toBe("rescore");
});

it("does not evict later cache hits while scanning a history larger than the summary cache", () => {
  const { store, job, trial } = fixture();
  const report = buildReport(job, [trial], "rescore", 2, at);
  store.tx(() => {
    for (let revision = 2; revision <= 260; revision++) store.addReport({ ...report, revision });
  });
  const versions = store.reportVersions(job.id);
  expect(versions).toHaveLength(260);
  const parse = vi.spyOn(BenchReportVersion, "parse");
  expect(store.reportVersions(job.id)).toEqual(versions);
  expect(parse).toHaveBeenCalledTimes(4);
  parse.mockClear();
  store.putJob({ ...job, id: "unrelated" });
  store.deleteJob("unrelated");
  store.addReport({ ...report, revision: 261 });
  expect(store.reportVersions(job.id).at(-1)?.revision).toBe(261);
  expect(parse).toHaveBeenCalledTimes(5);
});

it("rolls back R2, keeps GET read-only and recovers once without a reader or a new Run", () => {
  const f = fixture();
  const { store } = f;
  const bytes = original(store);
  store.putJob({ ...f.job, reportDue: { reason: "rescore" } });
  const { bench } = service(f);
  const insert = store.addReport.bind(store);
  const write = vi.spyOn(store, "addReport").mockImplementation((r) => {
    insert(r);
    throw new Error("interrupted before clearing the publication marker");
  });
  bench.start();
  expect(write).toHaveBeenCalledOnce();
  const changes = () => store.db.prepare("SELECT total_changes() AS n").get()?.n;
  const before = changes();
  expect(bench.report("job")).toBeNull();
  expect(bench.report("job", 1)?.revision).toBe(1);
  expect(bench.reports("job").map((r) => r.revision)).toEqual([1]);
  expect(bench.reportVersions("job").map((r) => r.revision)).toEqual([1]);
  expect(changes()).toBe(before);
  expect(write).toHaveBeenCalledOnce();
  expect(() => bench.rescore("job", {})).toThrow(/publication pending/);
  expect(store.getTrial(f.trial.id)?.history).toHaveLength(1);
  expect(store.getJob("job")?.reportDue?.reason).toBe("rescore");
  bench.stop();

  const reopened = new Store(f.paths.db);
  cleanups.push(() => reopened.close());
  const recovered = service(f, reopened);
  const submit = vi.spyOn(recovered.runs, "submit");
  const publish = vi.spyOn(reopened, "addReport");
  recovered.bench.start();
  recovered.bench.start();
  expect(publish).toHaveBeenCalledOnce();
  expect(submit).not.toHaveBeenCalled();
  expect(reopened.dueReportIds("", 16)).toEqual([]);
  expect(reopened.latestReport("job")).toMatchObject({
    revision: 2,
    reason: "rescore",
    deliverable: true,
    methods: [{ entries: [{ attempt: 1, scoring: 2, verifyRunId: "verify-2" }] }],
  });
  expect(original(reopened)).toBe(bytes);
});

it.each(["missing", "failed"] as const)(
  "publishes a single non-deliverable revision for %s cleanup",
  (cleanup) => {
    const f = fixture();
    const { store } = f;
    const bytes = original(store);
    if (cleanup === "missing") store.db.prepare("DELETE FROM runs WHERE id = ?").run("solve");
    else store.putRun({ ...run("solve"), cleanup });
    store.putJob({ ...f.job, reportDue: { reason: "rescore" } });
    const { bench } = service(f);
    bench.start();
    bench.start();
    expect(bench.report("job")).toMatchObject({
      revision: 2,
      deliverable: false,
      methods: [{ entries: [{ cleanup, evaluation: "valid", verdict: { score: 1 } }] }],
    });
    expect(original(store)).toBe(bytes);
    expect(store.dueReportIds("", 16)).toEqual([]);
  },
);

it("backs off a failed publication while publishing newer jobs on the normal cadence", async () => {
  vi.useFakeTimers();
  const f = fixture();
  const { store, job } = f;
  const { bench, log } = service(f);
  const first = original(store);
  store.putJob({ ...job, reportDue: { reason: "rescore" } });
  store.db.exec(`CREATE TRIGGER block_job BEFORE UPDATE ON bench_jobs WHEN NEW.id = 'job'
    BEGIN SELECT RAISE(ABORT, 'fixture publication failure'); END`);
  const write = vi.spyOn(store, "addReport");
  bench.start();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(log).toHaveBeenCalledTimes(1);
  expect(write.mock.calls.length).toBeLessThan(5);
  expect(store.reports(job.id)).toHaveLength(1);
  expect(store.getJob(job.id)?.reportDue).toBeDefined();
  store.putJob({ ...job, id: "later", reportDue: { reason: "finished" } });
  store.putTrial({ ...f.trial, id: "later.1", jobId: "later" });
  await vi.advanceTimersByTimeAsync(2_000);
  expect(store.latestReport("later")?.revision).toBe(1);
  store.db.exec("DROP TRIGGER block_job");
  await vi.advanceTimersByTimeAsync(32_000);
  expect(store.reports(job.id).map((r) => r.revision)).toEqual([1, 2]);
  expect(store.dueReportIds("", 16)).toEqual([]);
  expect(original(store)).toBe(first);
});

it("resumes at the failed report page without restarting the scan or logging on every poll", async () => {
  vi.useFakeTimers();
  const f = fixture();
  const { store, job } = f;
  const { bench, log } = service(f);
  for (let i = 0; i < 16; i++)
    store.putJob({ ...job, id: `early-${i}`, reportDue: { reason: "finished" } });
  store.putJob({ ...job, reportDue: { reason: "rescore" } });
  const read = store.dueReportIds.bind(store);
  const pages = vi.spyOn(store, "dueReportIds").mockImplementation((after, limit) => {
    if (after) throw new Error("fixture scan failure");
    return read(after, limit);
  });
  bench.start();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(pages.mock.calls.filter(([after]) => !after)).toHaveLength(1);
  expect(log).toHaveBeenCalledOnce();
  pages.mockRestore();
  await vi.advanceTimersByTimeAsync(32_000);
  expect(store.latestReport(job.id)?.revision).toBe(2);
});

it("retries calibration after publication even if the completion write fails", async () => {
  vi.useFakeTimers();
  const f = fixture();
  const { store, job } = f;
  const { bench, log } = service(f);
  bench.start();
  job.spec.calibration = { rescore: false, noOracle: [] };
  store.putJob({ ...job, reportDue: { reason: "rescore" } });
  store.db.exec(`CREATE TRIGGER block_done BEFORE UPDATE ON bench_jobs
    WHEN json_extract(NEW.doc, '$.rescore.state') = 'done'
    BEGIN SELECT RAISE(ABORT, 'fixture completion failure'); END`);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(log).toHaveBeenCalledTimes(1);
  expect(store.getJob(job.id)?.reportDue).toBeUndefined();
  expect(store.getJob(job.id)?.rescore).toBeUndefined();
  expect(store.latestReport(job.id)?.revision).toBe(2);
  store.db.exec("DROP TRIGGER block_done");
  await vi.advanceTimersByTimeAsync(32_000);
  expect(store.getJob(job.id)?.rescore).toEqual({ state: "done", note: "disabled" });
  expect(store.reports(job.id)).toHaveLength(2);
});

it("retries writing a rescore marker without recording a refusal or starting twice", async () => {
  vi.useFakeTimers();
  const f = fixture();
  const { store, job } = f;
  const { bench } = service(f);
  const rescore = vi.spyOn(bench, "rescore").mockReturnValue({ trials: [f.trial.id], skipped: [] });
  job.spec.calibration = { rescore: true, noOracle: [] };
  store.putJob(job);
  store.db.exec(`CREATE TRIGGER block_start BEFORE UPDATE ON bench_jobs
    WHEN json_extract(NEW.doc, '$.rescore.state') = 'started'
    BEGIN SELECT RAISE(ABORT, 'fixture rescore failure'); END`);
  bench.start();
  expect(store.getJob(job.id)?.rescore).toBeUndefined();
  expect(rescore).not.toHaveBeenCalled();
  store.db.exec("DROP TRIGGER block_start");
  await vi.advanceTimersByTimeAsync(3_000);
  expect(store.getJob(job.id)?.rescore?.state).toBe("started");
  bench.stop();
  bench.start();
  expect(store.getJob(job.id)?.rescore?.state).toBe("done");
  expect(rescore).toHaveBeenCalledTimes(1);
});

it("cancels retries on stop and records an explicit refusal once after restart", async () => {
  vi.useFakeTimers();
  const f = fixture();
  const { store, job } = f;
  const { bench } = service(f);
  const rescore = vi.spyOn(bench, "rescore").mockImplementation(() => {
    throw new UserError("unavailable evidence");
  });
  job.spec.calibration = { rescore: true, noOracle: [] };
  store.putJob(job);
  store.db.exec("PRAGMA query_only=ON");
  bench.start();
  bench.stop();
  store.db.exec("PRAGMA query_only=OFF");
  await vi.advanceTimersByTimeAsync(32_000);
  expect(rescore).not.toHaveBeenCalled();
  expect(store.getJob(job.id)?.rescore).toBeUndefined();
  bench.start();
  await vi.advanceTimersByTimeAsync(32_000);
  expect(rescore).toHaveBeenCalledOnce();
  expect(store.getJob(job.id)?.rescore).toEqual({
    state: "done",
    note: "rescore refused: unavailable evidence",
  });
});

it("retries pending cleanup without GET, does not starve later jobs and ignores duplicate notifications", async () => {
  vi.useFakeTimers();
  try {
    const f = fixture();
    const { store } = f;
    store.putRun({ ...run("verify-2"), cleanup: "pending" });
    store.putJob({ ...f.job, reportDue: { reason: "rescore" } });
    for (let i = 0; i < 18; i++) {
      const id = `later-${i}`;
      store.putJob({ ...f.job, id, reportDue: { reason: "finished" } });
      store.putTrial({
        ...f.trial,
        id: `${id}.1`,
        jobId: id,
        verifyRunId: null,
        solveRunId: null,
        history: [],
        outcome: outcome("invalid", null),
      });
    }
    const { bench } = service(f);
    bench.start();
    await vi.advanceTimersByTimeAsync(1);
    expect(store.dueReportIds("", 20)).toEqual(["job"]);
    expect(bench.report("job")).toBeNull();
    store.putRun(run("verify-2"));
    await vi.advanceTimersByTimeAsync(2000);
    expect(store.latestReport("job")?.revision).toBe(2);
    store.putJob({ ...f.job, reportDue: { reason: "backfill" } });
    await vi.advanceTimersByTimeAsync(2000);
    expect(store.dueReportIds("", 16)).toEqual([]);
    expect(store.reports("job")).toHaveLength(2);
  } finally {
    vi.useRealTimers();
  }
});

it("publishes the same evidence and compares usage without loading full Run specifications", () => {
  const f = fixture();
  const { store, job, trial } = f;
  const digest = `sha256:${"a".repeat(64)}`;
  const solve = run("solve");
  store.putRun({
    ...solve,
    spec: { ...solve.spec, command: ["true", "x".repeat(16_384)] },
    tokens: {
      input: 7,
      output: 3,
      calls: 2,
      cachedInput: 1,
      cacheWrite: null,
      reasoning: null,
      costUsd: 0.1,
      source: "session",
    },
    trajectory: {
      schema: "ATIF-v1.8",
      steps: 4,
      completeness: "complete",
      importer: { name: "test", version: 1 },
      digest,
    },
    feedback: { path: "result.json", bytes: 42, digest },
  });
  store.putTrial({
    ...trial,
    priorAttempts: ["verify-1", "missing"].map((id) => ({
      solveRunId: id,
      verifyRunId: null,
      history: [],
      outcome: null,
    })),
  });
  store.db.exec(
    "UPDATE runs SET doc=json_remove(doc,'$.trajectory','$.tokens') WHERE id='verify-1'",
  );
  const expected = buildReport(job, store.trials(job.id), "rescore", 2, at, (id) =>
    store.getRun(id),
  );
  const { bench } = service(f);
  store.putJob({ ...job, reportDue: { reason: "rescore" } });
  const full = vi.spyOn(store, "getRun");
  bench.start();
  const report = store.latestReport(job.id);
  expect({ ...report, createdAt: at }).toEqual(expected);
  expect(bench.compare([job.id]).columns[0]?.tokenUsage).toEqual(expected.methods[0]?.tokenUsage);
  expect(full).not.toHaveBeenCalled();
  expect(store.reportRun("solve")).not.toHaveProperty("spec");
  expect(store.reportRun("missing")).toBeNull();
});

it("pages adopted Run reads without changing evidence, shared costs or revisions", () => {
  const { store, job, trial } = fixture();
  const bytes = original(store);
  store.tx(() => {
    for (let seed = 2; seed <= 130; seed++) {
      const id = `verify-${seed + 1}`;
      if (seed !== 64) store.putRun({ ...run(id), note: seed === 65 ? "x".repeat(20_000) : "" });
      store.putTrial(
        Trial.parse({ ...trial, id: `trial-${seed}`, seed, verifyRunId: id, history: [] }),
      );
    }
  });
  const expected = buildReport(job, store.trials(job.id), "rescore", 2, at, (id) =>
    store.reportRun(id),
  );
  const singles = vi.spyOn(store, "reportRun");
  const publisher = new ReportPublisher({ store, deferCalibration: vi.fn() });
  for (let i = 0; i < 2; i++) {
    store.putJob({ ...job, reportDue: { reason: "rescore" } });
    expect(publisher.publish(job.id)).toBe(true);
    expect({ ...store.latestReport(job.id), createdAt: at }).toEqual(expected);
  }
  expect(singles.mock.calls).toEqual([["verify-66"], ["verify-66"]]);
  expect(original(store)).toBe(bytes);
});

it("validates a prefetched verifier only after the adopted solve settles", () => {
  const { store, job } = fixture();
  const log = vi.fn();
  const publisher = new ReportPublisher({ store, deferCalibration: vi.fn(), log });
  store.putJob({ ...job, reportDue: { reason: "rescore" } });
  store.putRun({ ...run("solve"), cleanup: "pending" });
  store.db.exec("UPDATE runs SET doc=json_set(doc,'$.cleanup','unknown') WHERE id='verify-2'");
  expect(publisher.publish(job.id)).toBe(false);
  expect(log).not.toHaveBeenCalled();
  store.putRun(run("solve"));
  expect(publisher.publish(job.id)).toBe(false);
  expect(log).toHaveBeenCalledOnce();
  expect(store.latestReportRevision(job.id)).toBe(1);
  expect(store.hasDueReport(job.id)).toBe(true);
  store.putRun(run("verify-2"));
  expect(publisher.publish(job.id)).toBe(true);
  expect(store.latestReportRevision(job.id)).toBe(2);
});

it("waits through ordered cleanup without reloading a large Job or releasing its report", () => {
  const f = fixture();
  const { store, job, trial } = f;
  const { bench, runs } = service(f);
  const done = Array.from({ length: 66 }, (_, i) => {
    const solve = run(`solve-${i}`);
    solve.spec.group = "bench-job";
    const t = Trial.parse({
      ...trial,
      id: i ? `trial-${i}` : trial.id,
      seed: i + 1,
      solveRunId: solve.id,
      verifyRunId: null,
      outcome: { ...trial.outcome, cleanup: "pending" },
    });
    store.putTrial(t);
    store.putRun({ ...solve, cleanup: "pending" });
    return solve;
  });
  store.putJob({ ...job, reportDue: { reason: "rescore" } });
  bench.start();
  const jobs = vi.spyOn(store, "getJob");
  const lists = vi.spyOn(store, "trials");
  for (const run of done) {
    expect(store.hasDueReport(job.id)).toBe(true);
    store.putRun(run);
    runs.emit("change", { run });
  }
  expect(jobs).toHaveBeenCalledTimes(1);
  expect(lists).toHaveBeenCalledTimes(1);
  expect(store.latestReport(job.id)).toMatchObject({
    revision: 2,
    reason: "rescore",
    deliverable: true,
  });
});

it("rechecks consecutive pending adoptions before building a fresh report", () => {
  const { store, job, trial } = fixture();
  const publisher = new ReportPublisher({ store, deferCalibration: vi.fn() });
  const second = Trial.parse({ ...trial, id: "second", seed: 2, verifyRunId: "other" });
  store.putTrial(second);
  store.putJob({ ...job, reportDue: { reason: "rescore" } });
  for (const id of ["verify-2", "other"]) store.putRun({ ...run(id), cleanup: "pending" });
  const lists = vi.spyOn(store, "trials");
  expect(publisher.publish(job.id)).toBe(false);
  store.putRun(run("verify-2"));
  expect(publisher.publish(job.id)).toBe(false);
  expect(lists).toHaveBeenCalledTimes(1);

  // A new adoption invalidates the earlier hint. A Run outside the hints can now block.
  store.putTrial({ ...second, verifyRunId: "verify-1" });
  store.putTrial({ ...trial, verifyRunId: "replacement" });
  store.putRun({ ...run("replacement"), cleanup: "pending" });
  expect(publisher.publish(job.id)).toBe(false);
  expect(lists).toHaveBeenCalledTimes(2);
  expect(store.latestReportRevision(job.id)).toBe(1);
  store.putRun(run("replacement"));
  expect(publisher.publish(job.id)).toBe(true);
  expect(lists).toHaveBeenCalledTimes(3);
  expect(store.latestReport(job.id)?.methods[0]?.entries.map((e) => e.verifyRunId)).toEqual([
    "replacement",
    "verify-1",
  ]);
});

it("checks the blocked Trial without rebuilding its report until the adopted Runs settle", async () => {
  vi.useFakeTimers();
  try {
    const { store, job, trial } = fixture();
    const bytes = original(store);
    store.putJob({ ...job, reportDue: { reason: "rescore" } });
    store.putRun({ ...run("verify-2"), cleanup: "pending" });
    store.putRun({ ...run("verify-1"), cleanup: "pending" });
    const getRun = vi.spyOn(store, "reportRun");
    const publisher = new ReportPublisher({ store, deferCalibration: vi.fn() });
    cleanups.push(() => publisher.stop());
    publisher.start();
    const all = vi.spyOn(store, "trials");
    const last = vi.spyOn(store, "latestReport");
    getRun.mockClear();
    await vi.advanceTimersByTimeAsync(6000);
    expect(all).not.toHaveBeenCalled();
    expect(last).not.toHaveBeenCalled();
    expect(getRun.mock.calls.map(([id]) => id)).toEqual(
      Array.from({ length: 3 }, () => ["solve", "verify-2"]).flat(),
    );
    expect(store.dueReportIds("", 1)).toEqual([job.id]);

    store.putTrial({ ...trial, verifyRunId: "verify-3" });
    store.putRun({ ...run("verify-3"), state: "running", endedAt: null });
    await vi.advanceTimersByTimeAsync(2000);
    expect(store.dueReportIds("", 1)).toEqual([job.id]);
    store.putRun(run("verify-3"));
    await vi.advanceTimersByTimeAsync(2000);
    expect(store.latestReport(job.id)).toMatchObject({
      revision: 2,
      deliverable: true,
      methods: [{ entries: [{ cleanup: "done", verifyRunId: "verify-3" }] }],
    });
    expect(original(store)).toBe(bytes);
    expect(store.dueReportIds("", 1)).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});

it.each(["failed", "missing"] as const)(
  "resumes publication on %s cleanup even if the original Trial outcome is pending",
  (status) => {
    const { store, job, trial } = fixture();
    store.putTrial({ ...trial, outcome: { ...trial.outcome, cleanup: "pending" } });
    store.putJob({ ...job, reportDue: { reason: "rescore" } });
    store.putRun({ ...run("solve"), cleanup: "pending" });
    const publisher = new ReportPublisher({ store, deferCalibration: vi.fn() });
    cleanups.push(() => publisher.stop());
    const all = vi.spyOn(store, "trials");
    expect(publisher.publish(job.id, trial.id)).toBe(false);
    expect(all).not.toHaveBeenCalled();
    expect(() => publisher.beforeChange(store.getJob(job.id) as BenchJob)).toThrow(/pending/);
    if (status === "missing") store.db.exec("DELETE FROM runs WHERE id='solve'");
    else store.putRun({ ...run("solve"), cleanup: status });
    expect(publisher.publish(job.id)).toBe(true);
    expect(store.latestReport(job.id)).toMatchObject({
      revision: 2,
      deliverable: false,
      methods: [{ entries: [{ cleanup: status }] }],
    });
    expect(store.dueReportIds("", 1)).toEqual([]);
  },
);

it("repairs a legacy unfinished Job once and preserves its published revision byte for byte", () => {
  const f = fixture();
  const store = f.store;
  // Model the pre-migration gap after the final trial and an old report without D3 fields.
  store.putJob({ ...f.job, state: "running", endedAt: null });
  store.db.exec(`UPDATE bench_reports SET doc = json_remove(doc,'$.deliverable',
    '$.methods[0].entries[0].verdict','$.methods[0].entries[0].attempt',
    '$.methods[0].entries[0].scoring','$.methods[0].entries[0].cleanup')`);
  const bytes = original(store);
  // Version 16 introduced the one-time terminal report repair.
  store.db.exec(
    "DROP TABLE storage_root; DROP INDEX runs_pending_cleanup; DROP INDEX bench_reports_due; PRAGMA user_version = 15",
  );
  const reopened = new Store(f.paths.db);
  cleanups.push(() => reopened.close());
  expect(reopened.getJob("job")).toMatchObject({
    state: "done",
    endedAt: at,
    reportDue: { reason: "backfill" },
  });
  const { bench } = service(f, reopened);
  bench.start();
  expect(bench.report("job")).toMatchObject({ revision: 2, reason: "backfill" });
  expect(original(reopened)).toBe(bytes);
});

it("does not rebuild reports at startup for 10000 already published jobs", () => {
  const f = fixture();
  const { store } = f;
  store.db.exec(`WITH RECURSIVE jobs(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM jobs WHERE i<10000)
    INSERT INTO bench_jobs SELECT 'done-'||i,state,created_at,json_set(doc,'$.id','done-'||i)
      FROM jobs JOIN bench_jobs WHERE id='job';
    INSERT INTO bench_reports SELECT id,1,json_set(bench_reports.doc,'$.jobId',id)
      FROM bench_jobs JOIN bench_reports WHERE job_id='job' AND id LIKE 'done-%'`);
  const { bench } = service(f);
  const trials = vi.spyOn(store, "trials");
  const last = vi.spyOn(store, "latestReport");
  bench.start();
  expect(trials).not.toHaveBeenCalled();
  expect(last).not.toHaveBeenCalled();
  expect(store.dueReportIds("", 16)).toEqual([]);
});
