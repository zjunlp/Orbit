import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { AuthStore } from "../src/auth/index.ts";
import { BenchmarkRegistry } from "../src/bench/library/registry.ts";
import { BenchService } from "../src/bench/service.ts";
import { ensureHome, orbitPaths } from "../src/config/paths.ts";
import {
  BenchJob,
  type NodeResources,
  Outcome,
  Run,
  RunSpec,
  Trial,
} from "../src/contracts/index.ts";
import { DaemonStartupError } from "../src/lib/errors.ts";
import { measureMissing } from "../src/runs/cleanup.ts";
import type { RunContext } from "../src/runs/context.ts";
import { RunService } from "../src/runs/service.ts";
import { Store } from "../src/store/index.ts";

vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, readFileSync: vi.fn(fs.readFileSync), rmSync: vi.fn(fs.rmSync) };
});

const homes: string[] = [];
const stores: Store[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const s of stores.splice(0)) s.close();
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "orbit-integrity-"));
  homes.push(home);
  const paths = orbitPaths({ ORBIT_HOME: join(home, "state") });
  ensureHome(paths);
  const store = new Store(paths.db);
  stores.push(store);
  const runs = new RunService({ store, paths, probe: vi.fn() });
  const registry = new BenchmarkRegistry(paths.benchmarks);
  registry.put({ name: "fixture", path: home, adapter: "harbor" });
  const log = vi.fn();
  const bench = new BenchService({ store, paths, runs, registry, log });
  const at = "2026-10-16T00:00:00.000Z";
  const job = BenchJob.parse({
    id: "job",
    spec: { benchmark: "fixture", methods: [{ name: "empty", agent: "empty" }] },
    state: "done",
    createdAt: at,
    endedAt: at,
  });
  const trial = Trial.parse({
    id: "job.1",
    jobId: job.id,
    task: "a",
    method: "empty",
    seed: 1,
    state: "done",
    solveRunId: "solve",
    verifyRunId: "verify",
    createdAt: at,
    endedAt: at,
    outcome: Outcome.parse({
      execution: "succeeded",
      evaluation: "valid",
      score: 1,
      maxScore: 1,
      issues: [],
      cleanup: "pending",
    }),
  });
  const run = Run.parse({
    id: "solve",
    spec: { command: ["true"], backend: "process" },
    state: "succeeded",
    reason: null,
    exitCode: 0,
    node: "fixture",
    image: null,
    containerId: null,
    lease: null,
    code: null,
    cleanup: "done",
    note: "",
    folder: "fixture",
    createdAt: at,
    startedAt: at,
    endedAt: at,
  });
  return { home, paths, store, runs, bench, log, job, trial, run };
}

it("opens the database in WAL mode without an fsync on every commit", () => {
  const { store } = fixture();
  expect(store.db.prepare("PRAGMA journal_mode").get()?.journal_mode).toBe("wal");
  expect(store.db.prepare("PRAGMA synchronous").get()?.synchronous).toBe(1);
});

it("reuses fixed statements while keeping create and update behavior separate", () => {
  const { store, job, run, trial } = fixture();
  const prepare = vi.spyOn(store.db, "prepare");
  for (let i = 0; i < 5; i++) {
    const id = `solve-${i}`;
    const current = { ...trial, id: `trial-${i}`, solveRunId: id };
    store.tx(() => {
      store.putRun({ ...run, id }, "create");
      store.putTrial(current, "create");
      store.putJob(job);
      store.addEvent(id, "cleanup", "done");
    });
    expect(() => store.putRun({ ...run, id, note: "collision" }, "create")).toThrow(
      "already exists",
    );
    expect(() => store.putTrial({ ...current, solveRunId: null }, "create")).toThrow(
      "already exists",
    );
    expect(store.getRun(id)?.note).toBe("");
    store.putRun({ ...run, id, note: id });
    store.putTrial({ ...current, verifyRunId: `verify-${i}` });
    expect(store.getRun(id)?.note).toBe(id);
    expect(store.getTrial(current.id)?.verifyRunId).toBe(`verify-${i}`);
    expect(store.trialIdsByRun(id)).toEqual([current.id]);
  }
  const queries = prepare.mock.calls.map(([sql]) => sql);
  expect(queries.length).toBe(new Set(queries).size);
});

it("refuses to transfer a Trial to another Job by upsert", () => {
  const { store, trial } = fixture();
  store.putTrial(trial);
  expect(() => store.putTrial({ ...trial, jobId: "other", solveRunId: "new" })).toThrow(
    "already exists",
  );
  expect(store.getTrial(trial.id)).toEqual(trial);
  expect(store.trialIdsByRun("solve")).toEqual([trial.id]);
  expect(store.trialIdsByRun("new")).toEqual([]);
});

it("reuses the same exclusive Trial insert throughout a consolidation", () => {
  const { store, job, trial } = fixture();
  const trials = Array.from({ length: 64 }, (_, i) => ({ ...trial, id: `trial-${i}` }));
  const prepare = vi.spyOn(store.db, "prepare");
  store.consolidateJob(job, trials, [], []);
  const inserts = prepare.mock.calls.filter(([sql]) => sql.includes("INSERT INTO trials "));
  expect(inserts.length).toBeLessThanOrEqual(1);
  expect(store.trialIdsByRun("solve")).toHaveLength(trials.length);
  expect(() => store.consolidateJob(job, [trial, trial], [], [])).toThrow();
  expect(store.trialIdsByRun("solve")).toHaveLength(trials.length);
  expect(store.getTrial(trial.id)).toBeNull();
});

it.each(["low", "exhausted"])(
  "preserves Run records and files with %s descriptor capacity",
  async (status) => {
    const { store, runs, paths, run } = fixture();
    store.putRun(run);
    const dir = join(paths.runs, run.id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "answer"), "retain");
    vi.mocked(readFileSync).mockImplementationOnce((file) => {
      expect(file).toBe("/proc/self/limits");
      if (status === "exhausted") throw Object.assign(new Error("limit"), { code: "EMFILE" });
      return "Max open files            12            65536                files";
    });
    await expect(runs.delete([run.id])).rejects.toThrow(/open file limit/);
    expect(readFileSync(join(dir, "answer"), "utf8")).toBe("retain");
    expect(store.getRun(run.id)).toEqual(run);
    expect(await runs.delete([run.id])).toEqual({ deleted: [run.id], leftovers: [] });
    expect(existsSync(dir)).toBe(false);
  },
);

it("requires the bound data root only while a Job, Run or active lease remains", () => {
  const { store, job, run, paths } = fixture();
  store.recordStorageRoot(paths.data, paths.home, paths.home);
  expect(store.boundData()).toBeNull();
  store.putJob(job);
  expect(store.boundData()).toBe(paths.data);
  store.deleteJob(job.id);
  expect(store.boundData()).toBeNull();
  store.putRun(run);
  expect(store.boundData()).toBe(paths.data);
  store.deleteRuns([run.id]);
  expect(store.boundData()).toBeNull();
  const lease = {
    id: "lease",
    node: "fixture",
    runId: run.id,
    gpuIds: [],
    roles: [],
    cpus: 1,
    memGB: 1,
    state: "active" as const,
    createdAt: run.createdAt,
    releasedAt: null,
  };
  store.putLease(lease);
  expect(store.boundData()).toBe(paths.data);
  store.putLease({ ...lease, state: "released", releasedAt: run.endedAt });
  expect(store.boundData()).toBeNull();
});

it("removes a batch of legacy leases in one scan and rolls back all related records", () => {
  const { store, run } = fixture();
  const ids = ["target", "target-1", 'quoted-"id"', "not-selected"];
  for (const id of ids) {
    store.putRun({ ...run, id });
    store.addEvent(id, "cleanup", "done");
    store.putSync({
      runId: id,
      node: "worker",
      eventSeq: 2,
      confirmed: true,
      cancel: false,
      done: true,
    });
    for (const suffix of ["one", "two"])
      store.putLease({
        id: `legacy-${suffix}-${id}`,
        node: run.node,
        runId: id,
        gpuIds: [],
        roles: [],
        cpus: 1,
        memGB: 1,
        state: "released",
        createdAt: run.createdAt,
        releasedAt: run.endedAt,
      });
  }
  const prepare = store.db.prepare.bind(store.db);
  const remove = vi.fn();
  vi.spyOn(store.db, "prepare").mockImplementation((sql) => {
    const statement = prepare(sql);
    if (sql.startsWith("DELETE FROM leases")) {
      const execute = statement.run.bind(statement);
      vi.spyOn(statement, "run").mockImplementation((...params) => {
        remove();
        return execute(...params);
      });
    }
    return statement;
  });
  const leaseCount = () => prepare("SELECT count(*) AS n FROM leases").get()?.n;
  const targets = ["target", "missing", ...ids.slice(0, -1)];
  expect(() =>
    store.tx(() => {
      store.deleteRuns(targets);
      expect(leaseCount()).toBe(2);
      throw new Error("fixture rollback");
    }),
  ).toThrow("fixture rollback");
  expect(leaseCount()).toBe(8);
  expect(store.getRun("target")).not.toBeNull();
  expect(store.events("target")).toHaveLength(1);
  expect(store.getSync("target")?.done).toBe(true);
  remove.mockClear();
  store.deleteRuns(targets);
  expect(remove).toHaveBeenCalledOnce();
  expect(leaseCount()).toBe(2);
  for (const id of ids) {
    const keep = id === "not-selected";
    expect(Boolean(store.getRun(id))).toBe(keep);
    expect(Boolean(store.getSync(id))).toBe(keep);
    expect(store.events(id)).toHaveLength(keep ? 1 : 0);
  }
});

it("delivers run changes after the outer commit, allowing a listener to write a trial", () => {
  const f = fixture();
  f.store.putRun(f.run);
  const reader = new Store(f.paths.db);
  stores.push(reader);
  const seen: string[] = [];
  f.runs.on("change", ({ run }) => {
    expect(reader.getRun(run.id)?.note).toBe("committed");
    f.store.putTrial(f.trial);
    seen.push(run.note);
  });
  f.store.tx(() => {
    f.store.tx(() => f.runs.setNote(f.run.id, "committed"));
    expect(seen).toEqual([]);
    expect(reader.getRun(f.run.id)?.note).toBe("");
  });
  expect(seen).toEqual(["committed"]);
  expect(f.store.getTrial(f.trial.id)).toEqual(f.trial);
});

it.each([false, true])(
  "preserves SQLITE_FULL and skips callbacks after automatic rollback (nested: %s)",
  (nested) => {
    const { store, run } = fixture();
    store.putRun(run);
    const { page_count } = store.db.prepare("PRAGMA page_count").get() ?? {};
    store.db.exec(`PRAGMA max_page_count=${page_count}`);
    const after = vi.fn();
    const fill = () => store.putRun({ ...run, note: "x".repeat(1024 * 1024) });
    let failure: unknown;
    try {
      store.tx(() => {
        store.afterCommit(after);
        if (nested) store.tx(fill);
        else fill();
      });
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({ errcode: 13 });
    expect(store.db.isTransaction).toBe(false);
    expect(store.getRun(run.id)?.note).toBe("");
    expect(after).not.toHaveBeenCalled();
    store.db.exec("PRAGMA max_page_count=100000");
    store.tx(() => store.putRun({ ...run, note: "recovered" }));
    expect(store.getRun(run.id)?.note).toBe("recovered");
  },
);

it("prevents later autocommit writes after a nested failure aborted the entire transaction", () => {
  const { store, run, job } = fixture();
  store.putRun(run);
  store.putJob(job);
  expect(store.trialJob(job.id)).toMatchObject({ id: job.id });
  let folderRead: unknown;
  store.db.exec(`PRAGMA max_page_count=${store.db.prepare("PRAGMA page_count").get()?.page_count}`);
  expect(() =>
    store.tx(() => {
      try {
        store.tx(() => store.putRun({ ...run, note: "x".repeat(1024 * 1024) }));
      } catch {
        try {
          folderRead = store.jobFolder(job.id);
        } catch (error) {
          folderRead = error;
        }
        store.putRun({ ...run, note: "partial update" });
      }
    }),
  ).toThrow();
  expect(folderRead).toMatchObject({ message: "SQLite aborted the current transaction" });
  expect(store.getRun(run.id)?.note).toBe("");
});

it("keeps a Run and its change event together if the event cannot be written", () => {
  const { store, run, runs } = fixture();
  store.putRun(run);
  store.db.exec(
    "CREATE TRIGGER full_events BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT,'event failed'); END",
  );
  const change = vi.fn();
  runs.on("change", change);
  expect(() => runs.setNote(run.id, "partial")).toThrow("event failed");
  expect(store.getRun(run.id)?.note).toBe("");
  expect(change).not.toHaveBeenCalled();
});

it("yields during startup even when every historical Run has a recorded size", async () => {
  const { store, runs, run } = fixture();
  const ctx = (runs as unknown as { context: RunContext }).context;
  store.db
    .prepare(`WITH RECURSIVE counter(n) AS (
    SELECT 1 UNION ALL SELECT n + 1 FROM counter WHERE n < 2048
  ) INSERT INTO runs (id, state, created_at, doc)
    SELECT 'old-' || n, 'succeeded', ?, json_set(?, '$.id', 'old-' || n, '$.sizeBytes', n)
    FROM counter`)
    .run(run.createdAt, JSON.stringify(run));
  const read = vi.spyOn(store.db, "prepare");
  let done = false;
  const scan = measureMissing(ctx).then(() => {
    done = true;
  });
  const readsBeforeYield = read.mock.calls.length;
  await new Promise<void>((resolve) => setImmediate(resolve));
  const doneAfterOneTurn = done;
  await scan;
  expect(readsBeforeYield).toBe(0);
  expect(doneAfterOneTurn).toBe(false);
  expect(store.getRun("old-2048")?.sizeBytes).toBe(2048);
});

it("backfills sizes for local and fully mirrored Runs across sparse history", async () => {
  const { store, runs, run } = fixture();
  const ctx = (runs as unknown as { context: RunContext }).context;
  const write = store.db.prepare(
    "INSERT INTO runs (rowid, id, state, created_at, doc) VALUES (?, ?, ?, ?, ?)",
  );
  for (const [row, id, overrides] of [
    [1, "first", { remote: undefined, sizeBytes: undefined }],
    [10, "remote", { remote: true }],
    [11, "synced", { remote: true }],
    [12, "syncing", { remote: true }],
    [1_000_000, "last", { sizeBytes: null }],
    [1_000_001, "pending", { cleanup: "pending" }],
    [1_000_002, "measured", { sizeBytes: 0 }],
  ] as const) {
    write.run(row, id, run.state, run.createdAt, JSON.stringify({ ...run, id, ...overrides }));
    const root = runs.dirs(id).root;
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "log"), id);
  }
  for (const id of ["synced", "syncing"]) {
    store.putSync({
      runId: id,
      node: "worker",
      eventSeq: 2,
      confirmed: true,
      cancel: false,
      done: id === "synced",
    });
  }
  await measureMissing(ctx);
  expect(store.getRun("first")?.sizeBytes).toBe(5);
  expect(store.getRun("last")?.sizeBytes).toBe(4);
  expect(store.getRun("remote")?.sizeBytes).toBeNull();
  expect(store.getRun("synced")?.sizeBytes).toBe(6);
  expect(store.getRun("syncing")?.sizeBytes).toBeNull();
  expect(store.getRun("pending")?.sizeBytes).toBeNull();
  expect(store.getRun("measured")?.sizeBytes).toBe(0);
});

it("stops a startup size scan before reading another page after shutdown", async () => {
  const { store, runs, run } = fixture();
  const ctx = (runs as unknown as { context: RunContext }).context;
  const read = vi.fn();
  vi.spyOn(store, "unmeasuredRunPages").mockImplementation(function* () {
    yield [];
    read();
    yield [run];
  });
  const scan = measureMissing(ctx);
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(store.unmeasuredRunPages).toHaveBeenCalledOnce();
  await runs.stop();
  await scan;
  expect(read).not.toHaveBeenCalled();
});

it("leaves directory measurements retryable when the database becomes read-only", async () => {
  const { store, run, runs } = fixture();
  store.putRun(run);
  const ctx = (runs as unknown as { context: RunContext }).context;
  const dir = runs.dirs(run.id).root;
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "payload"), "sample");
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  store.db.exec("PRAGMA query_only=ON");
  await measureMissing(ctx);
  await measureMissing(ctx);
  expect(error).toHaveBeenCalledTimes(1);
  expect(store.getRun(run.id)?.sizeBytes).toBeNull();
  store.db.exec("PRAGMA query_only=OFF");
  await measureMissing(ctx);
  expect(store.getRun(run.id)?.sizeBytes).toBe(6);
});

it("rolls back nested writes and notifications without losing the outer transaction", () => {
  const f = fixture();
  f.store.putRun(f.run);
  const change = vi.fn();
  f.runs.on("change", change);
  f.store.tx(() => {
    expect(() =>
      f.store.tx(() => {
        f.runs.setNote(f.run.id, "discarded");
        throw new Error("nested failure");
      }),
    ).toThrow("nested failure");
    expect(f.store.getRun(f.run.id)?.note).toBe("");
    f.runs.setNote(f.run.id, "kept");
  });
  expect(change).toHaveBeenCalledTimes(1);
  expect(() =>
    f.store.tx(() => {
      f.store.tx(() => f.runs.setNote(f.run.id, "also discarded"));
      throw new Error("outer failure");
    }),
  ).toThrow("outer failure");
  expect(change).toHaveBeenCalledTimes(1);
  expect(f.store.getRun(f.run.id)?.note).toBe("kept");
});

it("keeps a large nested batch of callbacks ordered until the outer commit", () => {
  const { store } = fixture();
  let observed = 0;
  const increment = () => {
    observed++;
  };
  store.tx(() => {
    store.afterCommit(() => expect(observed).toBe(0));
    store.tx(() => {
      for (let i = 0; i < 150_000; i++) store.afterCommit(increment);
    });
    expect(observed).toBe(0);
    store.afterCommit(() => expect(observed).toBe(150_000));
  });
  expect(observed).toBe(150_000);
});

it("does not roll back committed data or drop later callbacks when a listener throws", () => {
  const { store, run } = fixture();
  const last = vi.fn();
  expect(() =>
    store.tx(() => {
      store.putRun(run);
      store.afterCommit(() => {
        throw new Error("listener failed");
      });
      store.afterCommit(last);
    }),
  ).toThrow("after-commit callback failed");
  expect(store.getRun(run.id)).toEqual(run);
  expect(last).toHaveBeenCalledOnce();
  store.tx(() => store.putRun({ ...run, note: "next transaction" }));
});

it("repairs adopted cleanup at startup independently of pending history and is idempotent", () => {
  const f = fixture();
  f.store.putJob(f.job);
  f.store.putRun(f.run);
  f.store.putRun({ ...f.run, id: "verify" });
  f.store.putTrial(f.trial);
  f.store.putRun({ ...f.run, id: "old", cleanup: "pending" });
  f.store.putTrial({
    ...f.trial,
    id: "history",
    history: [{ verifyRunId: "old", outcome: f.trial.outcome as Outcome, endedAt: null }],
  });
  f.store.putRun({ ...f.run, id: "bad", cleanup: "failed" });
  f.store.putTrial({ ...f.trial, id: "failed", solveRunId: "bad", verifyRunId: null });
  f.bench.start();
  expect(f.store.getTrial(f.trial.id)?.outcome?.cleanup).toBe("done");
  expect(f.store.getTrial("history")?.outcome?.cleanup).toBe("done");
  expect(f.store.getTrial("history")?.history[0]?.outcome.cleanup).toBe("pending");
  expect(f.store.getTrial("failed")?.outcome?.cleanup).toBe("failed");
  expect(f.log).toHaveBeenCalledWith(expect.stringContaining(f.trial.id));
  expect(f.log).toHaveBeenCalledTimes(3);
  f.bench.start();
  expect(f.log).toHaveBeenCalledTimes(3);
});

it.each(["startup", "run event"])(
  "reconciles recovered failed cleanup through %s without changing the score or history",
  async (trigger) => {
    const f = fixture();
    const outcome = Outcome.parse({ ...f.trial.outcome, cleanup: "failed" });
    const trial = {
      ...f.trial,
      outcome,
      history: [{ verifyRunId: "old", outcome, endedAt: f.trial.endedAt }],
    };
    f.store.putJob({ ...f.job, reportDue: { reason: "rescore" } });
    f.store.putRun(f.run);
    f.store.putRun({ ...f.run, id: "verify", cleanup: "failed" });
    f.store.putRun({ ...f.run, id: "old", cleanup: "failed" });
    f.store.putTrial(trial);
    f.bench.start();
    expect(f.store.getTrial(trial.id)?.outcome).toEqual(outcome);

    expect(f.bench.report(trial.jobId)?.deliverable).toBe(false);
    const recovered = {
      ...f.run,
      id: "verify",
      spec: { ...f.run.spec, tags: { bench: "fixture" } },
    };
    f.store.putRun(recovered);
    if (trigger === "startup") f.bench.start();
    else f.runs.emit("change", { run: recovered });
    await expect.poll(() => f.store.getTrial(trial.id)?.outcome?.cleanup).toBe("done");
    expect(f.store.getTrial(trial.id)).toEqual({
      ...trial,
      outcome: { ...outcome, cleanup: "done" },
    });
    expect(f.store.pendingTrialCleanup()).toEqual([]);
    expect(f.bench.report(trial.jobId)).toMatchObject({ revision: 2, deliverable: true });
    expect(f.store.getRun("old")?.cleanup).toBe("failed");
    f.bench.start();
    expect(f.store.getTrial(trial.id)?.outcome?.cleanup).toBe("done");
  },
);

it("refuses a newer database without migrating or changing its version", () => {
  const f = fixture();
  const file = join(f.home, "newer.db");
  const db = new DatabaseSync(file);
  db.exec("PRAGMA user_version = 9999");
  expect(() => new Store(file)).toThrow(/newer.*update Orbit/);
  expect(db.prepare("PRAGMA user_version").get()?.user_version).toBe(9999);
  expect(db.prepare("SELECT name FROM sqlite_master").all()).toEqual([]);
  db.close();
});

it.each([0, -1])("does not initialize a foreign SQLite database with version %i", (version) => {
  const f = fixture();
  const file = join(f.home, "unrelated.db");
  const db = new DatabaseSync(file);
  db.exec(
    `CREATE TABLE notes (title TEXT); INSERT INTO notes VALUES ('unrelated'); PRAGMA user_version=${version}`,
  );
  db.close();
  const original = readFileSync(file);
  expect(() => new Store(file)).toThrow(/Unrecognized database/);
  expect(readFileSync(file).equals(original)).toBe(true);
  expect(existsSync(`${file}.backups`)).toBe(false);
});

function legacyDatabase(file: string, job: BenchJob, trial: Trial) {
  const initial = new Store(file);
  initial.putJob(job);
  initial.putTrial(trial);
  initial.close();
  const legacy = new DatabaseSync(file);
  legacy.exec(`PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;
    DROP TABLE storage_root; DROP INDEX runs_pending_cleanup; DROP INDEX bench_jobs_created; DROP INDEX runs_submission; DROP INDEX bench_jobs_submission;
    DROP TABLE bench_curriculum_evidence;
    DROP TABLE bench_curricula;
    DROP TABLE bench_gates;
    DROP TABLE trial_runs;
    CREATE TABLE trial_runs (run_id TEXT PRIMARY KEY, trial_id TEXT NOT NULL);
    CREATE INDEX trial_runs_trial ON trial_runs(trial_id);
    INSERT INTO trial_runs VALUES ('solve', 'job.1'), ('verify', 'job.1');
    PRAGMA user_version = 6;`);
  return legacy;
}

it("backs up committed WAL before migrating and restores legacy jobs, trials and history", () => {
  const f = fixture();
  const file = join(f.home, "legacy.db");
  const history = { verifyRunId: "old-verify", outcome: f.trial.outcome as Outcome, endedAt: null };
  const trial = { ...f.trial, history: [history] };
  const legacy = legacyDatabase(file, f.job, trial);
  legacy.prepare("INSERT INTO trial_runs VALUES (?, ?)").run("old-verify", trial.id);
  const changed = { ...f.job, spec: { ...f.job.spec, name: "committed in WAL" } };
  legacy
    .prepare("UPDATE bench_jobs SET doc = ? WHERE id = ?")
    .run(JSON.stringify(changed), changed.id);
  expect(existsSync(`${file}-wal`)).toBe(true);
  const migrated = new Store(file);
  stores.push(migrated);
  legacy.close();
  expect(migrated.getJob(changed.id)).toEqual({ ...changed, reportDue: { reason: "backfill" } });
  expect(migrated.getTrial(trial.id)).toEqual(trial);
  expect(migrated.trialsByRun("old-verify", "verify")).toEqual([trial]);
  expect(migrated.trialsByRun("solve", "solve")).toEqual([trial]);
  const backup = migrated.migrationBackup;
  if (!backup) throw new Error("missing pre-migration backup");
  expect(statSync(backup).mode & 0o777).toBe(0o600);
  const snapshot = new DatabaseSync(backup, { readOnly: true });
  expect(snapshot.prepare("PRAGMA user_version").get()?.user_version).toBe(6);
  expect(JSON.parse(String(snapshot.prepare("SELECT doc FROM bench_jobs").get()?.doc))).toEqual(
    changed,
  );
  snapshot.close();
  const restored = join(f.home, "restored.db");
  copyFileSync(backup, restored);
  const recovery = new Store(restored);
  stores.push(recovery);
  expect(recovery.getJob(changed.id)).toEqual(migrated.getJob(changed.id));
  expect(recovery.getTrial(trial.id)).toEqual(trial);
});

it("opens legacy databases containing retired evolution tables, lineage and warm records without error", () => {
  const f = fixture();
  const file = join(f.home, "legacy-evolution.db");
  const initial = new Store(file);
  const tokens = {
    input: 100,
    output: 20,
    cachedInput: 0,
    cacheWrite: 0,
    reasoning: 0,
    calls: 1,
    source: "session" as const,
  };
  const ordinary = { ...f.run, tokens };
  initial.putRun(ordinary);
  const rawWarmRun = {
    ...ordinary,
    id: "warm-development",
    spec: {
      ...ordinary.spec,
      backend: "docker",
      command: ["true"],
      image: "fixture-image",
      timeoutMin: 10,
      warm: { idleTimeoutMin: 10, initialStepTimeoutMin: 10, maxSteps: 64 },
    },
    warm: { startupMs: 42, readyAt: ordinary.createdAt, closing: false, steps: [] },
    trajectory: {
      schema: "ATIF-v1.7",
      steps: 2,
      completeness: "agent-only",
      importer: { name: "codex-rollout", version: 1 },
    },
  };
  initial.db
    .prepare("INSERT INTO runs (id, state, grp, created_at, doc) VALUES (?, ?, ?, ?, ?)")
    .run(rawWarmRun.id, rawWarmRun.state, null, rawWarmRun.createdAt, JSON.stringify(rawWarmRun));
  const rawLineageJob = {
    ...f.job,
    id: "job-with-lineage",
    spec: {
      ...f.job.spec,
      lineage: { empty: { parent: "aaaaaaaaaaaa", note: "old note", informedBy: ["j.1"] } },
    },
  };
  initial.db
    .prepare("INSERT INTO bench_jobs (id, state, created_at, doc) VALUES (?, ?, ?, ?)")
    .run(
      rawLineageJob.id,
      rawLineageJob.state,
      rawLineageJob.createdAt,
      JSON.stringify(rawLineageJob),
    );
  initial.db
    .prepare("INSERT INTO bench_gates (id, child, created_at, doc) VALUES (?, ?, ?, ?)")
    .run("gate-1", "bbbbbbbbbbbb", rawLineageJob.createdAt, '{"id":"gate-1"}');
  initial.db
    .prepare("INSERT INTO bench_curricula (id, created_at, doc) VALUES (?, ?, ?)")
    .run("cur-1", rawLineageJob.createdAt, '{"id":"cur-1"}');
  initial.db
    .prepare(
      "INSERT INTO bench_curriculum_evidence (id, curriculum, created_at, doc) VALUES (?, ?, ?, ?)",
    )
    .run("ev-1", "cur-1", rawLineageJob.createdAt, '{"id":"ev-1"}');
  initial.db.exec(
    "DROP TABLE storage_root; DROP INDEX runs_pending_cleanup; DROP INDEX bench_jobs_created; DROP INDEX runs_submission; DROP INDEX bench_jobs_submission; PRAGMA user_version = 10",
  );
  initial.close();
  const migrated = new Store(file);
  stores.push(migrated);
  const loadedWarm = migrated.getRun(rawWarmRun.id);
  expect(loadedWarm).toMatchObject({ id: rawWarmRun.id, tokens: null });
  expect(loadedWarm?.warm).toEqual(rawWarmRun.warm);
  expect(loadedWarm?.spec.warm).toEqual(rawWarmRun.spec.warm);
  if (!loadedWarm) throw new Error("missing historical warm Run");
  migrated.putRun({ ...loadedWarm, note: "reviewed after retirement" });
  expect(migrated.getRun(rawWarmRun.id)?.warm).toEqual(rawWarmRun.warm);
  expect(migrated.getRun(rawWarmRun.id)?.spec.warm).toEqual(rawWarmRun.spec.warm);
  expect(migrated.getRun(ordinary.id)).toEqual(ordinary);
  const loadedJob = migrated.getJob(rawLineageJob.id);
  expect(loadedJob?.id).toBe(rawLineageJob.id);
  expect(loadedJob?.spec.lineage).toEqual(rawLineageJob.spec.lineage);
  if (!loadedJob) throw new Error("missing historical Job");
  migrated.putJob({ ...loadedJob, folder: "reviewed" });
  expect(migrated.getJob(rawLineageJob.id)?.spec.lineage).toEqual(rawLineageJob.spec.lineage);
  expect(migrated.listJobs().map((j) => j.id)).toContain(rawLineageJob.id);
  const backup = migrated.migrationBackup;
  if (!backup) throw new Error("missing pre-migration backup");
  const snapshot = new DatabaseSync(backup, { readOnly: true });
  try {
    const row = snapshot.prepare("SELECT doc FROM runs WHERE id = ?").get(rawWarmRun.id);
    expect(JSON.parse(String(row?.doc))).toEqual(rawWarmRun);
  } finally {
    snapshot.close();
  }
});

it("rolls back a failed migration and keeps an independently readable pre-migration backup", () => {
  const f = fixture();
  const file = join(f.home, "failed-migration.db");
  const legacy = legacyDatabase(file, f.job, f.trial);
  legacy.exec("CREATE TABLE trial_runs_legacy (collision TEXT)");
  expect(() => new Store(file)).toThrow(/already another table/);
  // A supervisor retrying the start replaces the backup instead of adding full copies.
  expect(() => new Store(file)).toThrow(/already another table/);
  expect(legacy.prepare("PRAGMA user_version").get()?.user_version).toBe(6);
  expect(legacy.prepare("SELECT * FROM trial_runs").all()).toHaveLength(2);
  legacy.close();
  const backups = readdirSync(`${file}.backups`);
  expect(backups).toEqual(["v6.sqlite"]);
  const backup = new DatabaseSync(join(`${file}.backups`, backups[0] as string), {
    readOnly: true,
  });
  expect(backup.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
  expect(backup.prepare("PRAGMA user_version").get()?.user_version).toBe(6);
  expect(JSON.parse(String(backup.prepare("SELECT doc FROM trials").get()?.doc))).toEqual(f.trial);
  backup.close();
});

it.each(["-wal", "-shm", "-journal"])(
  "does not open an absent or empty database over a surviving %s file",
  (suffix) => {
    const f = fixture();
    const file = join(f.home, "incomplete.db");
    const checkStorage = vi.fn();
    const initialized = join(f.home, "empty.db");
    const db = new DatabaseSync(initialized);
    db.exec("VACUUM");
    db.close();
    const page = readFileSync(initialized);
    expect(page.byteLength).toBeGreaterThan(0);
    writeFileSync(file + suffix, "surviving data");
    for (const contents of [undefined, Buffer.alloc(0), page]) {
      if (contents) writeFileSync(file, contents);
      expect(() => new Store(file, { checkStorage })).toThrow(DaemonStartupError);
      expect(existsSync(file)).toBe(contents !== undefined);
      if (contents) expect(readFileSync(file).equals(contents)).toBe(true);
      expect(readFileSync(file + suffix, "utf8")).toBe("surviving data");
    }
    expect(checkStorage).not.toHaveBeenCalled();
    renameSync(file + suffix, join(f.home, "saved"));
    const fresh = new Store(file);
    stores.push(fresh);
    expect(fresh.migrationBackup).toBeNull();
    expect(fresh.listJobs()).toEqual([]);
  },
);

it("reads the first schema commit from WAL even when the main header is still at version zero", () => {
  const f = fixture();
  const file = join(f.home, "initial.db");
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0");
  db.close();
  const initial = new Store(file);
  stores.push(initial);
  initial.putJob(f.job);
  expect(readFileSync(file).readInt32BE(60)).toBe(0);
  const beforeCreate = vi.fn();
  const reopened = new Store(file, { beforeCreate, checkStorage: vi.fn() });
  stores.push(reopened);
  expect(beforeCreate).not.toHaveBeenCalled();
  expect(reopened.getJob(f.job.id)).toEqual(f.job);
});

it.each(["-wal", "-shm", "-journal"])(
  "preserves an existing migration backup and its %s until the set is moved aside",
  (suffix) => {
    const f = fixture();
    const file = join(f.home, "legacy.db");
    const legacy = legacyDatabase(file, f.job, f.trial);
    legacy.close();
    const directory = `${file}.backups`;
    const backup = join(directory, "v6.sqlite");
    mkdirSync(directory);
    copyFileSync(file, backup);
    const before = readFileSync(backup);
    writeFileSync(backup + suffix, "must stay with backup");
    expect(() => new Store(file)).toThrow(DaemonStartupError);
    expect(readFileSync(backup).equals(before)).toBe(true);
    expect(readFileSync(backup + suffix, "utf8")).toBe("must stay with backup");
    expect(readdirSync(directory).sort()).toEqual(["v6.sqlite", `v6.sqlite${suffix}`]);
    const original = new DatabaseSync(file, { readOnly: true });
    expect(original.prepare("PRAGMA user_version").get()?.user_version).toBe(6);
    original.close();
    renameSync(directory, join(f.home, "saved"));
    const upgraded = new Store(file);
    stores.push(upgraded);
    expect(upgraded.migrationBackup).toBe(backup);
    expect(upgraded.getJob(f.job.id)).toEqual({ ...f.job, reportDue: { reason: "backfill" } });
    expect(readdirSync(directory)).toEqual(["v6.sqlite"]);
  },
);

it.each(["linked", "hard-linked", "unrelated", "different version"])(
  "does not overwrite a %s file at the migration backup path",
  (kind) => {
    const f = fixture();
    const file = join(f.home, "legacy.db");
    legacyDatabase(file, f.job, f.trial).close();
    const directory = `${file}.backups`;
    const backup = join(directory, "v6.sqlite");
    mkdirSync(directory);
    if (kind === "linked") symlinkSync(file, backup);
    else if (kind === "hard-linked") {
      copyFileSync(file, backup);
      linkSync(backup, join(f.home, "another-name"));
    } else if (kind === "different version") new Store(backup).close();
    else writeFileSync(backup, "another document");
    const before = lstatSync(backup);
    expect(() => new Store(file)).toThrow(DaemonStartupError);
    expect(lstatSync(backup).ino).toBe(before.ino);
    expect(readdirSync(directory)).toEqual(["v6.sqlite"]);
  },
);

it("retires only interrupted copies of the version just backed up", () => {
  const f = fixture();
  const file = join(f.home, "interrupted.db");
  legacyDatabase(file, f.job, f.trial).close();
  const directory = `${file}.backups`;
  mkdirSync(directory);
  const stage = () => `v6.sqlite.${randomUUID()}.partial`;
  const interrupted = stage();
  const linked = stage();
  const shared = stage();
  const keep = [
    "v6.sqlite.custom.partial",
    stage().replace("v6.", "v5."),
    `${stage()}.notes`,
    linked,
    shared,
  ];
  for (const name of [interrupted, `${interrupted}-journal`, ...keep])
    writeFileSync(join(directory, name), "fixture");
  symlinkSync(file, join(directory, `${linked}-wal`));
  linkSync(join(directory, shared), join(f.home, "other"));
  mkdirSync(join(directory, "v6.sqlite"));
  expect(() => new Store(file)).toThrow(DaemonStartupError);
  expect(readFileSync(join(directory, interrupted), "utf8")).toBe("fixture");
  renameSync(join(directory, "v6.sqlite"), join(f.home, "collision"));
  new Store(file).close();
  expect(readdirSync(directory).sort()).toEqual([...keep, `${linked}-wal`, "v6.sqlite"].sort());
  for (const name of keep) expect(readFileSync(join(directory, name), "utf8")).toBe("fixture");
  const snapshot = new DatabaseSync(join(directory, "v6.sqlite"), { readOnly: true });
  expect(snapshot.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
  snapshot.close();
});

it("rolls back the job and all trials when submission fails midway", async () => {
  const f = fixture();
  vi.spyOn(f.bench.library, "infoOf").mockResolvedValue({
    tasks: [{ id: "a", title: null, supported: true, reason: null, tags: {} }],
    metrics: [],
  });
  f.store.db.exec(`CREATE TEMP TRIGGER fail_trial BEFORE INSERT ON trials
    WHEN EXISTS (SELECT 1 FROM trials WHERE job_id = NEW.job_id)
    BEGIN SELECT RAISE(ABORT, 'injected trial write failure'); END`);
  await expect(
    f.bench.submit({
      benchmark: "fixture",
      seeds: 3,
      methods: [{ name: "empty", agent: "empty" }],
    }),
  ).rejects.toThrow("injected trial write failure");
  expect(f.store.listJobs()).toEqual([]);
  expect(f.store.openTrials()).toEqual([]);
  expect(f.store.db.prepare("SELECT * FROM trial_runs").all()).toEqual([]);
});

it("finishes the job even when removing staging fails", async () => {
  const f = fixture();
  f.store.putJob({ ...f.job, state: "running", endedAt: null });
  f.store.putTrial({ ...f.trial, state: "solving", outcome: null, endedAt: null });
  f.store.putRun({ ...f.run, state: "cancelled" });
  // Explicit permission failure; chmod-based fixtures do not fail when tests run as root.
  vi.mocked(rmSync).mockImplementationOnce(() => {
    throw new Error("EACCES: staging removal denied");
  });
  f.bench.start();
  await expect.poll(() => f.store.getJob(f.job.id)?.state).toBe("done");
  expect(f.store.getTrial(f.trial.id)?.state).toBe("done");
  expect(f.log).toHaveBeenCalledWith(expect.stringMatching(/job\.1.*staging cleanup.*EACCES/));
});

it("never copies live credentials or unredacted logs while exporting Run folders", async () => {
  const f = fixture();
  const dest = join(f.home, "export");
  for (const [state, cleanup] of [
    ["running", "pending"],
    ["failed", "failed"],
    ["cancelled", "pending"],
  ] as const) {
    f.store.putRun({ ...f.run, id: state, state, cleanup });
    const dirs = f.runs.dirs(state);
    mkdirSync(dirs.agent, { recursive: true });
    writeFileSync(join(dirs.agent, "auth.json"), "private");
    writeFileSync(dirs.log, "raw input");
  }
  const result = await f.bench.exportFolder("fixture", dest);
  expect(result.runs).toBe(0);
  expect(result.skipped).toHaveLength(3);
  expect(readdirSync(join(dest, "runs"))).toEqual([]);
});

it("skips failed folder copies without writing metadata or counting the run", async () => {
  const f = fixture();
  f.store.putRun(f.run);
  f.store.putRun({ ...f.run, id: "missing" });
  mkdirSync(f.runs.dirs(f.run.id).root, { recursive: true });
  writeFileSync(join(f.runs.dirs(f.run.id).root, "artifact"), "ok");
  const dest = join(f.home, "export");
  const result = await f.bench.exportFolder("fixture", dest);
  expect(result.runs).toBe(1);
  expect(result.skipped).toEqual([expect.stringContaining("missing:")]);
  expect(existsSync(join(dest, "runs/missing/run.json"))).toBe(false);
  expect(readFileSync(join(dest, "runs/solve/artifact"), "utf8")).toBe("ok");
});

it("keeps generated records separate from links in a Run and refuses linked record roots", async () => {
  const f = fixture();
  const dest = join(f.home, "review");
  const original = join(f.home, "outside");
  mkdirSync(original);
  const sentinel = join(original, "sentinel");
  writeFileSync(sentinel, "unchanged");
  f.store.putRun(f.run);
  const source = f.runs.dirs(f.run.id).root;
  mkdirSync(source, { recursive: true });
  symlinkSync(sentinel, join(source, "run.json"));
  f.store.putRun({ ...f.run, id: "redirected" });
  symlinkSync(original, f.runs.dirs("redirected").root);
  const result = await f.bench.exportFolder("fixture", dest);
  expect(readFileSync(sentinel, "utf8")).toBe("unchanged");
  expect(readdirSync(original)).toEqual(["sentinel"]);
  expect(result.runs).toBe(1);
  expect(result.skipped).toEqual([expect.stringContaining("redirected:")]);
  expect(readdirSync(join(dest, "runs"))).toEqual([f.run.id]);
  const record = join(dest, "runs", f.run.id, "run.json");
  expect(lstatSync(record).isFile()).toBe(true);
  expect(JSON.parse(readFileSync(record, "utf8"))).toEqual(f.run);
  expect(lstatSync(join(source, "run.json")).isSymbolicLink()).toBe(true);
});

it("discards read-only staging and preserves the copy error when a later file is a FIFO", async () => {
  const f = fixture();
  const dest = join(f.home, "review");
  f.store.putRun(f.run);
  const source = f.runs.dirs(f.run.id).root;
  const artifacts = join(source, "artifacts");
  mkdirSync(artifacts, { recursive: true });
  writeFileSync(join(artifacts, "result"), "keep");
  execFileSync("mkfifo", [join(source, "pipe")]);
  chmodSync(artifacts, 0o555);
  try {
    const result = await f.bench.exportFolder("fixture", dest);
    expect(result).toMatchObject({
      runs: 0,
      bytes: 0,
      skipped: [expect.stringMatching(/solve: .*FIFO/i)],
    });
    expect(readdirSync(join(dest, "runs"))).toEqual([]);
    expect(statSync(artifacts).mode & 0o777).toBe(0o555);
    expect(readFileSync(join(artifacts, "result"), "utf8")).toBe("keep");
  } finally {
    chmodSync(artifacts, 0o755);
  }
});

it("exports all Jobs with their Runs at the root and keeps every generated record private", async () => {
  const f = fixture();
  const dest = join(f.home, "review");
  f.store.putRun(f.run);
  mkdirSync(f.runs.dirs(f.run.id).root, { recursive: true });
  f.store.putJob({ ...f.job, folder: "fixture/nested" });
  f.store.putJob({ ...f.job, id: "unfiled" });
  f.store.putTrial(f.trial);
  const result = await f.bench.exportFolder("", dest);
  expect(result).toMatchObject({ runs: 1, jobs: 2, skipped: [] });
  const index = JSON.parse(readFileSync(join(dest, "index.json"), "utf8"));
  expect(index.jobs).toEqual([
    { id: "job", name: null, folder: "fixture/nested" },
    { id: "unfiled", name: null, folder: "" },
  ]);
  expect(JSON.parse(readFileSync(join(dest, "jobs/job.json"), "utf8")).trials).toEqual([f.trial]);
  for (const file of ["index.json", "jobs/job.json", "jobs/unfiled.json", "runs/solve/run.json"]) {
    expect(statSync(join(dest, file)).mode & 0o777).toBe(0o600);
  }
});

function startFolderExport(folder: string, original: string, first: "verify" | "standalone") {
  const f = fixture();
  const dest = join(f.home, "review");
  f.store.putJob({ ...f.job, folder: original });
  f.store.putTrial({ ...f.trial, verifyRunId: first === "verify" ? first : null });
  // Both first IDs sort ahead of solve. Its asynchronous copy lets a move interleave.
  for (const id of [first, f.run.id]) {
    f.store.putRun({ ...f.run, id, folder: original });
    mkdirSync(f.runs.dirs(id).root, { recursive: true });
  }
  const exported = f.bench.exportFolder(folder, dest);
  return { ...f, dest, exported };
}

it.each([
  ["", "", "moved"],
  ["project", "project/a", "project/b"],
])(
  "retains the original folder when a Job moves inside the export of '%s'",
  async (folder, from, to) => {
    const f = startFolderExport(folder, from, "verify");
    f.bench.move([f.job.id], to);
    expect(await f.exported).toMatchObject({ runs: 2, jobs: 1, skipped: [] });
    const read = (name: string) => JSON.parse(readFileSync(join(f.dest, name), "utf8"));
    const index = read("index.json");
    expect(index.runs.map((run: Run) => run.folder)).toEqual([from, from]);
    expect(index.jobs).toEqual([{ id: f.job.id, name: null, folder: from }]);
    expect(read("runs/solve/run.json").folder).toBe(from);
    expect(read("runs/verify/run.json").folder).toBe(from);
    expect(read("jobs/job.json").job.folder).toBe(from);
    expect(f.store.getRun(f.run.id)?.folder).toBe(to);
    expect(f.store.getJob(f.job.id)?.folder).toBe(to);
  },
);

it.each(["moved", "removed", "replaced"])(
  "skips a Job and Run %s before their export turn",
  async (change) => {
    const f = startFolderExport("fixture", "fixture", "standalone");
    if (change === "moved") f.bench.move([f.job.id], "elsewhere");
    else {
      f.store.deleteRuns([f.run.id], f.job.id);
      if (change === "replaced") {
        const createdAt = "2026-10-17T00:00:00.000Z";
        f.store.putRun({ ...f.run, createdAt });
        f.store.putJob({ ...f.job, folder: "fixture", createdAt });
      }
    }
    expect(await f.exported).toMatchObject({
      runs: 1,
      jobs: 0,
      skipped: [
        "solve: Run moved or removed during export",
        "job: Job moved or removed during export",
      ],
    });
    expect(readdirSync(join(f.dest, "runs"))).toEqual(["standalone"]);
    expect(readdirSync(join(f.dest, "jobs"))).toEqual([]);
  },
);

it("rejects auth hostNetwork conflicts and does not leak it to workers", async () => {
  const f = fixture();
  const auth = new AuthStore(f.paths.auth);
  auth.put({
    name: "host-codex",
    harness: "codex",
    kind: "api-key",
    secret: "sk-fixture",
    hostNetwork: true,
  });
  const resources: NodeResources = {
    node: "primary",
    devices: [],
    probedAt: "2026-10-16T00:00:00.000Z",
    gpus: [],
    gpuError: null,
    cpu: { count: 8, load1: 0, busy: 0 },
    memory: { totalGB: 64, availableGB: 60 },
    disk: { path: "/", totalGB: 100, freeGB: 50 },
  };
  const runs = new RunService({
    store: f.store,
    paths: f.paths,
    auth,
    probe: async () => resources,
  });
  try {
    await expect(
      runs.submit({
        image: "python:3.12-slim",
        command: ["true"],
        auth: "host-codex",
        services: [{ name: "sim", image: "sim:1" }],
      }),
    ).rejects.toThrow(/services do not work with host networking/);
    expect(f.store.listRuns()).toEqual([]);

    await expect(
      runs.submit({
        image: "python:3.12-slim",
        command: ["true"],
        auth: "host-codex",
        network: false,
      }),
    ).rejects.toThrow(/host network conflicts with network disabled/);
    expect(f.store.listRuns()).toEqual([]);

    // Primary's hostNetwork profile must not mutate specs destined for a worker node.
    runs.setRemote({
      nodes: () => [
        {
          name: "worker-fixture",
          online: false,
          resources: { ...resources, node: "worker-fixture" },
          leases: [],
          datasets: [],
          profiles: [{ name: "host-codex", harness: "codex", cli: true }],
        },
      ],
      dispatch: async () => ({ ok: true }),
      cancel: async () => {},
    });
    const queued = await runs.submit({
      image: "python:3.12-slim",
      command: ["true"],
      auth: "host-codex",
      network: false,
      resources: { node: "worker-fixture", cpus: 1, memGB: 1 },
    });
    expect(queued.spec.hostNetwork).toBe(false);
    expect(f.store.getRun(queued.id)?.spec.hostNetwork).toBe(false);

    // Worker arrival rejects services and local auth hostNetwork conflicts before persisting.
    await expect(
      runs.submitRemote({
        id: "remote-svc",
        origin: "primary",
        spec: RunSpec.parse({
          image: "python:3.12-slim",
          command: ["true"],
          services: [{ name: "sim", image: "sim:1" }],
        }),
        code: null,
        workspace: null,
        dockerfile: null,
        agentBundle: null,
      }),
    ).rejects.toThrow(/services stay on the submitting node/);
    await expect(
      runs.submitRemote({
        id: "remote-nonet",
        origin: "primary",
        spec: RunSpec.parse({
          image: "python:3.12-slim",
          command: ["true"],
          auth: "host-codex",
          network: false,
        }),
        code: null,
        workspace: null,
        dockerfile: null,
        agentBundle: null,
      }),
    ).rejects.toThrow(/host network conflicts with network disabled/);
    expect(f.store.listRuns().map((r) => r.id)).toEqual([queued.id]);
  } finally {
    await runs.stop();
  }
});

it("indexes lifecycle events on upgrade without dropping old events or retired evidence", () => {
  const f = fixture();
  const file = join(f.home, "before-retirement.db");
  const initial = new Store(file);
  initial.putJob(f.job);
  initial.putRun(f.run);
  initial.db
    .prepare("INSERT INTO bench_gates VALUES (?, ?, ?, ?)")
    .run("old-gate", "a".repeat(12), f.job.createdAt, '{"evidence":"retained"}');
  const step = initial.addEvent(f.run.id, "running", "started");
  const sample = initial.addEvent(f.run.id, "resource_sample", "{}");
  initial.db.exec(`DROP INDEX runs_registration; DROP INDEX runs_dispatch; DROP INDEX events_lifecycle;
    PRAGMA user_version = 18`);
  initial.close();
  const migrated = new Store(file);
  expect(migrated.migrationBackup).not.toBeNull();
  expect(migrated.getJob(f.job.id)).toEqual(f.job);
  expect(migrated.getRun(f.run.id)).toEqual(f.run);
  expect(migrated.events(f.run.id)).toEqual([step, sample]);
  expect(migrated.timingEvents(f.run.id)).toEqual([step]);
  expect(
    migrated.db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'events_lifecycle'").get(),
  ).toBeDefined();
  expect(migrated.db.prepare("SELECT doc FROM bench_gates").get()?.doc).toBe(
    '{"evidence":"retained"}',
  );
  const snapshot = new DatabaseSync(migrated.migrationBackup as string, { readOnly: true });
  expect(snapshot.prepare("PRAGMA user_version").get()?.user_version).toBe(18);
  expect(snapshot.prepare("SELECT count(*) AS n FROM events").get()?.n).toBe(2);
  expect(
    snapshot.prepare("SELECT 1 FROM sqlite_master WHERE name = 'events_lifecycle'").get(),
  ).toBeUndefined();
  expect(snapshot.prepare("SELECT doc FROM bench_gates").get()?.doc).toBe(
    '{"evidence":"retained"}',
  );
  snapshot.close();
  migrated.close();
  const reopened = new Store(file);
  expect(reopened.migrationBackup).toBeNull();
  reopened.close();
});

it("indexes dispatch and registration recovery on upgrade from v19", () => {
  const f = fixture();
  const file = join(f.home, "before-dispatch-index.db");
  const initial = new Store(file);
  const queued = Run.parse({
    ...f.run,
    state: "queued",
    cleanup: "pending",
    startedAt: null,
    endedAt: null,
    exitCode: null,
  });
  initial.putRun(queued);
  initial.putRun({ ...queued, id: "held", placement: { mode: "manual" } });
  initial.putRun({ ...queued, id: "stopping", stopRequested: "cancel" });
  const groups = ["dataset-pull", "benchmark-preparation", "custom"];
  for (const group of groups)
    initial.putRun({ ...f.run, id: group, spec: { ...f.run.spec, group } });
  initial.db.exec(
    "DROP INDEX runs_registration; DROP INDEX runs_dispatch; PRAGMA user_version = 19",
  );
  initial.close();
  const migrated = new Store(file);
  expect(migrated.migrationBackup).toBe(`${file}.backups/v19.sqlite`);
  expect(migrated.db.prepare("PRAGMA user_version").get()?.user_version).toBe(20);
  const prepared = vi.spyOn(migrated.db, "prepare");
  expect([...migrated.queuedRuns("dispatch")]).toEqual([queued]);
  expect(migrated.queuedCount("dispatch")).toBe(1);
  expect(migrated.dispatchIds()).toEqual(new Set([queued.id]));
  const queries = prepared.mock.calls.map(([sql]) => sql);
  prepared.mockRestore();
  expect(queries).toHaveLength(3);
  for (const query of queries) {
    const plan = migrated.db.prepare(`EXPLAIN QUERY PLAN ${query}`).all();
    expect(plan.some((step) => String(step.detail).includes("runs_dispatch"))).toBe(true);
    expect(plan.some((step) => String(step.detail).includes("TEMP B-TREE"))).toBe(false);
  }
  expect(migrated.queuedCount("all")).toBe(3);
  for (const group of groups) {
    const event = group.replaceAll("-", "_");
    const lookup = vi.spyOn(migrated.db, "prepare");
    expect(migrated.unregisteredRuns(group, event)).toEqual([group]);
    const sql = lookup.mock.calls[0]?.[0];
    lookup.mockRestore();
    const plan = migrated.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(group, event);
    expect(plan.some((step) => String(step.detail).includes("runs_registration"))).toBe(
      group !== "custom",
    );
    if (group !== "custom")
      expect(plan.some((step) => String(step.detail).includes("TEMP B-TREE"))).toBe(false);
    migrated.addEvent(group, event, "{}");
    expect(migrated.unregisteredRuns(group, event)).toEqual([]);
  }
  migrated.close();
  const reopened = new Store(file);
  expect(reopened.migrationBackup).toBeNull();
  expect(readdirSync(`${file}.backups`)).toEqual(["v19.sqlite"]);
  reopened.close();
});

it("keeps exports outside the state and data roots, including through directory links", async () => {
  const f = fixture();
  for (const root of [f.paths.home, f.paths.data]) {
    const alias = join(f.home, root === f.paths.home ? "alias-home" : "alias-data");
    symlinkSync(root, alias);
    for (const dest of [join(root, "nested", "export"), join(alias, "nested", "export")]) {
      await expect(f.bench.exportFolder("", dest)).rejects.toThrow(/outside Orbit/);
      expect(existsSync(join(root, "nested"))).toBe(false);
    }
  }
});

it.each(["", "-wal", "-shm", "-journal"])(
  "refuses linked SQLite files before opening a writable store (%s)",
  (suffix) => {
    const f = fixture();
    const db = join(f.home, "linked.db");
    const original = join(f.home, "elsewhere");
    writeFileSync(original, "retain");
    symlinkSync(original, db + suffix);
    expect(() => new Store(db)).toThrow(/regular file/);
    expect(readFileSync(original, "utf8")).toBe("retain");
    if (suffix) expect(existsSync(db)).toBe(false);
    const alias = join(f.home, "alias.db");
    linkSync(original, alias + suffix);
    expect(() => new Store(alias)).toThrow(/regular file/);
    expect(readFileSync(original, "utf8")).toBe("retain");
  },
);

it("leaves a linked migration backup directory untouched", () => {
  const f = fixture();
  const db = join(f.home, "old.db");
  const old = new DatabaseSync(db);
  old.exec("PRAGMA user_version=1");
  old.close();
  const other = join(f.home, "other-backups");
  mkdirSync(other);
  const before = statSync(other).mode;
  symlinkSync(other, `${db}.backups`);
  expect(() => new Store(db)).toThrow(/private directory/);
  expect(statSync(other).mode).toBe(before);
  expect(readdirSync(other)).toEqual([]);
});
