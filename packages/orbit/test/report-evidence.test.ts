// Evidence pinned to report revisions: a rescored trial keeps the solve and verdict each revision
// adopted, and a report that failed to publish is written again instead of leaving the older one.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { adoptedOutcome, selectTrajectories } from "../src/bench/evidence/trajectories.ts";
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
  expect(adoptedOutcome(f.trial, "solve", "verify-1")?.evaluation).toBe("invalid");
  expect(adoptedOutcome(f.trial, "solve", "verify-2")?.evaluation).toBe("valid");
  expect(adoptedOutcome(f.trial, "solve", "gone")).toBeUndefined();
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

it("publishes a report whose write failed instead of leaving the older revision", () => {
  const f = fixture();
  const runs = new RunService({ store: f.store, paths: f.paths, probe: vi.fn() });
  const bench = new BenchService({
    store: f.store,
    paths: f.paths,
    runs,
    registry: new BenchmarkRegistry(f.paths.benchmarks),
  });
  // Revision 1 describes verify-1; the trials now say verify-2.
  expect(f.store.reports("job").map((r) => r.revision)).toEqual([1]);
  const reports = bench.reports("job");
  expect(reports.map((r) => r.revision)).toEqual([1, 2]);
  expect(reports[1]?.methods[0]?.entries[0]?.verifyRunId).toBe("verify-2");
  // Reading again appends nothing: the latest revision matches the trials.
  expect(bench.reports("job")).toHaveLength(2);
});
