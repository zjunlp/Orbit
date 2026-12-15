// Evidence pinned to report revisions: a rescored trial keeps the solve and verdict each revision
// adopted, and a report that failed to publish is written again instead of leaving the older one.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { selectTrajectories } from "../src/bench/evidence/trajectories.ts";
import { BenchmarkRegistry } from "../src/bench/library/registry.ts";
import { BenchService } from "../src/bench/service.ts";
import { buildReport } from "../src/bench/summary.ts";
import { ensureHome, orbitPaths } from "../src/config/paths.ts";
import {
  BenchJob,
  type Outcome,
  Run,
  TrajectoryExportRequest,
  Trial,
} from "../src/contracts/index.ts";
import { adoptedScoring } from "../src/contracts/metrics.ts";
import { RunService } from "../src/runs/service.ts";
import { Store } from "../src/store/index.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const c of cleanups.splice(0).reverse()) c();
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
  const bench = new BenchService({
    store,
    paths: f.paths,
    runs,
    registry: new BenchmarkRegistry(f.paths.benchmarks),
  });
  cleanups.push(() => bench.stop());
  return { bench, runs };
}

const original = (s: Store) =>
  s.db.prepare("SELECT doc FROM bench_reports WHERE job_id = 'job' AND revision = 1").get()?.doc;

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

it("repairs a legacy unfinished Job once and preserves its published revision byte for byte", () => {
  const f = fixture();
  const store = f.store;
  // Model the pre-migration gap after the final trial and an old report without D3 fields.
  store.putJob({ ...f.job, state: "running", endedAt: null });
  store.db.exec(`UPDATE bench_reports SET doc = json_remove(doc,'$.deliverable',
    '$.methods[0].entries[0].verdict','$.methods[0].entries[0].attempt',
    '$.methods[0].entries[0].scoring','$.methods[0].entries[0].cleanup')`);
  const bytes = original(store);
  const version = Number(store.db.prepare("PRAGMA user_version").get()?.user_version);
  store.db.exec(`PRAGMA user_version = ${version - 1}`);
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
