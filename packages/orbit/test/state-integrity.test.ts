import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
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
import { RunService } from "../src/runs/service.ts";
import { Store } from "../src/store/index.ts";

vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, rmSync: vi.fn(fs.rmSync) };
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

function legacyDatabase(file: string, job: BenchJob, trial: Trial) {
  const initial = new Store(file);
  initial.putJob(job);
  initial.putTrial(trial);
  initial.close();
  const legacy = new DatabaseSync(file);
  legacy.exec(`PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;
    DROP INDEX bench_jobs_created; DROP INDEX runs_submission; DROP INDEX bench_jobs_submission;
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
    "DROP INDEX bench_jobs_created; DROP INDEX runs_submission; DROP INDEX bench_jobs_submission; PRAGMA user_version = 10",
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

it("rolls back the job and all trials when submission fails midway", async () => {
  const f = fixture();
  vi.spyOn(f.bench.library, "infoOf").mockResolvedValue({
    tasks: [{ id: "a", title: null, supported: true, reason: null, tags: {} }],
    metrics: [],
  });
  const put = f.store.putTrial.bind(f.store);
  vi.spyOn(f.store, "putTrial")
    .mockImplementationOnce(put)
    .mockImplementationOnce(() => {
      throw new Error("injected trial write failure");
    });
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

it("backs up the immediately preceding schema at workflow retirement without deleting evidence", () => {
  const f = fixture();
  const file = join(f.home, "before-retirement.db");
  const initial = new Store(file);
  const current = Number(initial.db.prepare("PRAGMA user_version").get()?.user_version);
  initial.putJob(f.job);
  initial.putRun(f.run);
  initial.db
    .prepare("INSERT INTO bench_gates VALUES (?, ?, ?, ?)")
    .run("old-gate", "a".repeat(12), f.job.createdAt, '{"evidence":"retained"}');
  initial.db.exec(`PRAGMA user_version = ${current - 1}`);
  initial.close();
  const migrated = new Store(file);
  expect(migrated.migrationBackup).not.toBeNull();
  expect(migrated.getJob(f.job.id)).toEqual(f.job);
  expect(migrated.getRun(f.run.id)).toEqual(f.run);
  expect(migrated.db.prepare("SELECT doc FROM bench_gates").get()?.doc).toBe(
    '{"evidence":"retained"}',
  );
  const snapshot = new DatabaseSync(migrated.migrationBackup as string, { readOnly: true });
  expect(snapshot.prepare("PRAGMA user_version").get()?.user_version).toBe(current - 1);
  expect(snapshot.prepare("SELECT doc FROM bench_gates").get()?.doc).toBe(
    '{"evidence":"retained"}',
  );
  snapshot.close();
  migrated.close();
  const reopened = new Store(file);
  expect(reopened.migrationBackup).toBeNull();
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
