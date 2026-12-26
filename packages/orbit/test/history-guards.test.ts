// Real SQLite and private Run trees. Dispatch and admission are explicit doubles.
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { DatasetPulls } from "../src/bench/library/dataset-pull.ts";
import { BenchmarkPreparation } from "../src/bench/library/preparation.ts";
import { bindDataDirectory, ensureHome, orbitPaths } from "../src/config/paths.ts";
import {
  BenchmarkInput,
  benchCoverage,
  type DoctorCheck,
  Lease,
  type Run,
} from "../src/contracts/index.ts";
import { RunService } from "../src/runs/service.ts";
import { prepareRunOutput } from "../src/runs/submission.ts";
import { Store } from "../src/store/index.ts";
import { DatasetRegistry } from "../src/workspace/datasets.ts";

const close: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const finish of close.splice(0)) await finish();
  vi.restoreAllMocks();
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "orbit-history-"));
  const home = orbitPaths({ ORBIT_HOME: join(root, "state") });
  ensureHome(home);
  const paths = bindDataDirectory(home);
  const store = new Store(":memory:");
  const runs = new RunService({ store, paths, probe: vi.fn() });
  vi.spyOn(runs, "tick").mockResolvedValue();
  vi.spyOn(runs, "requireSubmissionStorage").mockResolvedValue();
  vi.spyOn(
    runs as unknown as { preflight(): Promise<DoctorCheck[]> },
    "preflight",
  ).mockResolvedValue([]);
  const datasets = new DatasetRegistry(paths.datasets);
  const deps = { store, paths, runs, datasets, self: ["fixture"] };
  const pulls = new DatasetPulls(deps);
  const definition = BenchmarkInput.parse({ name: "fixture", path: root, adapter: "manifest" });
  const checked = { definition, coverage: benchCoverage([]), metrics: [] };
  const validate = vi.fn(async () => checked);
  const commit = vi.fn(() => ({ ...definition, createdAt: "fixture", updatedAt: "fixture" }));
  const preparation = new BenchmarkPreparation({
    ...deps,
    validate,
    commit,
    registrations: () => [],
  });
  close.push(async () => {
    preparation.stop();
    pulls.stop();
    await runs.stop();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const directory = join(root, "destination");
  const submit = (kind: "pull" | "preparation", target = directory) =>
    kind === "pull"
      ? pulls.submit("hf:org/demo", { directory: target })
      : preparation.submit("textarena", {
          directory: target,
          registrationFile: join(root, "fixture.json"),
        });
  function complete(run: Run, kind: "pull" | "preparation", result?: object) {
    mkdirSync(directory, { recursive: true });
    const output =
      kind === "pull"
        ? {
            resources: { data: { path: directory, resolved: "a".repeat(40) } },
            files: 1,
            bytes: 1,
          }
        : { resources: {}, definitions: [], datasets: [], pending: ["fixture"] };
    prepareRunOutput(runs.dirs(run.id));
    writeFileSync(join(runs.dirs(run.id).output, `${kind}.json`), JSON.stringify(result ?? output));
    store.putRun({ ...run, state: "succeeded", cleanup: "done" });
  }
  return {
    ...deps,
    root,
    directory,
    submit,
    complete,
    pulls,
    preparation,
    validate,
    commit,
    checked,
  };
}

/** More recent than the protected Run and larger than the old first page. */
function addHistory(store: Store, group: string, event?: string) {
  const state = event ? "succeeded" : "queued";
  const at = "2099-01-01T00:00:00.000Z";
  const doc = JSON.stringify({
    state,
    spec: { image: "other", command: ["true"], group },
    node: "fixture",
    createdAt: at,
    reason: null,
    exitCode: null,
    image: "other",
    containerId: null,
    lease: null,
    code: null,
    cleanup: event ? "done" : "pending",
    note: "",
    startedAt: null,
    endedAt: null,
  });
  store.db
    .prepare(`WITH RECURSIVE counter(n) AS (
    SELECT 1 UNION ALL SELECT n+1 FROM counter WHERE n<=10000
  ) INSERT INTO runs(id,state,grp,created_at,doc)
  SELECT 'newer-' || n, ?, ?, ?, json_set(?, '$.id', 'newer-' || n) FROM counter`)
    .run(state, group, at, doc);
  if (event)
    store.db
      .prepare(`INSERT INTO events(run_id,at,kind,message)
    SELECT id, created_at, ?, '{}' FROM runs WHERE id LIKE 'newer-%'`)
      .run(event);
}

it("repairs a legacy remote dispatch below 10,001 newer active Runs on startup", async () => {
  const { runs, store } = fixture();
  const run = await runs.submit({ image: "fixture", command: ["true"] });
  store.putRun({ ...run, state: "starting", remote: true, node: "worker" });
  const sync = {
    runId: run.id,
    node: "worker",
    eventSeq: 3,
    confirmed: false,
    cancel: true,
    done: true,
  };
  store.putSync(sync);
  addHistory(store, "other");
  store.db.exec(`UPDATE runs SET state = 'running',
    doc = json_set(doc, '$.state', 'running', '$.remote', json('true'))
    WHERE id LIKE 'newer-%'`);
  await runs.start();
  expect(store.openSyncs()).toEqual([{ ...sync, done: false }]);
});

it("uses the partial index for pending and failed local cleanup, including lease-free cancellations", async () => {
  const { runs, store } = fixture();
  const run = await runs.submit({ image: "fixture", command: ["true"] });
  addHistory(store, "completed", "done");
  store.putRun({ ...run, id: "cancelled", state: "cancelled", lease: null, cleanup: "pending" });
  store.putRun({ ...run, id: "failed", state: "lost", cleanup: "failed" });
  store.putRun({ ...run, id: "remote", state: "failed", remote: true, cleanup: "pending" });
  store.db.exec("UPDATE runs SET doc = json_remove(doc, '$.remote') WHERE id = 'cancelled'");
  const prepare = vi.spyOn(store.db, "prepare");
  expect(
    store
      .pendingCleanup()
      .map((r) => r.id)
      .sort(),
  ).toEqual(["cancelled", "failed"]);
  const query = prepare.mock.calls[0]?.[0];
  const plan = store.db.prepare(`EXPLAIN QUERY PLAN ${query}`).all();
  expect(plan.some((row) => String(row.detail).includes("runs_pending_cleanup"))).toBe(true);
  store.putRun({ ...run, id: "failed", state: "lost", cleanup: "done" });
  expect(store.pendingCleanup().map((r) => r.id)).toEqual(["cancelled"]);
});

it("builds the index during the v16 upgrade and keeps earlier v17 snapshots readable", async () => {
  const { root, runs } = fixture();
  const file = join(root, "upgrade.sqlite");
  const run = await runs.submit({ image: "fixture", command: ["true"] });
  const original = new Store(file);
  const current = original.db.prepare("PRAGMA user_version").get()?.user_version;
  original.putRun({ ...run, state: "failed", cleanup: "pending" });
  original.db.exec(`DROP INDEX runs_registration;
    DROP INDEX runs_dispatch;
    DROP INDEX events_lifecycle;
    DROP INDEX runs_pending_cleanup;
    DROP TABLE storage_root;
    PRAGMA user_version = 16`);
  original.close();
  const upgraded = new Store(file);
  expect(upgraded.db.prepare("PRAGMA user_version").get()?.user_version).toBe(current);
  expect(upgraded.migrationBackup).toBe(`${file}.backups/v16.sqlite`);
  expect(upgraded.pendingCleanup().map((r) => r.id)).toEqual([run.id]);
  const backup = new Store(`${file}.backups/v16.sqlite`, { readOnly: true });
  expect(backup.db.prepare("PRAGMA user_version").get()?.user_version).toBe(16);
  expect(backup.pendingCleanup()).toEqual(upgraded.pendingCleanup());
  backup.close();
  upgraded.recordStorageRoot(root, root, root);
  upgraded.db.exec(`DROP INDEX runs_registration;
    DROP INDEX runs_dispatch;
    DROP INDEX events_lifecycle;
    DROP INDEX runs_pending_cleanup;
    ALTER TABLE storage_root DROP COLUMN owner_path;
    ALTER TABLE storage_root DROP COLUMN state_path;
    PRAGMA user_version = 17`);
  upgraded.close();
  const preview = new Store(file, { checkStorage: (history) => expect(history.path).toBe(root) });
  expect(preview.pendingCleanup().map((r) => r.id)).toEqual([run.id]);
  expect(preview.migrationBackup).toBe(`${file}.backups/v17.sqlite`);
  expect(preview.db.prepare("SELECT path FROM storage_root").get()?.path).toBe(root);
  expect(readdirSync(`${file}.backups`).sort()).toEqual(["v16.sqlite", "v17.sqlite"]);
  preview.close();
});

it("prevents deleting a checkpoint referenced below 10,001 newer queued Runs", async () => {
  const { store, runs } = fixture();
  const run = await runs.submit({ image: "fixture", command: ["true"] });
  const source: Run = {
    ...run,
    id: "source",
    state: "failed",
    cleanup: "done",
    checkpoint: {
      state: "ready",
      imageId: "fixture",
      createdAt: run.createdAt,
      sizeBytes: 1,
      session: null,
      reason: null,
    },
  };
  addHistory(store, "other");
  expect(runs.deleteBlocker(source)).toContain("active restored run");
  store.putRun({ ...run, state: "cancelled", cleanup: "done" });
  expect(runs.deleteBlocker(source)).toBeNull();
});

it.each(["pull", "preparation"] as const)(
  "protects old %s writers and recovers only the missing registration",
  async (kind) => {
    const f = fixture();
    const first = await f.submit(kind);
    const event = kind === "pull" ? "dataset_pull" : "benchmark_preparation";
    const service = kind === "pull" ? f.pulls : f.preparation;
    addHistory(f.store, first.spec.group as string, event);
    const list = vi.spyOn(f.store, "listRuns");
    const events = vi.spyOn(f.store, "events");
    await expect(f.submit(kind)).rejects.toThrow(`orbit show ${first.id}`);
    const lease = Lease.parse({
      id: "lease",
      runId: first.id,
      node: first.node,
      gpuIds: [],
      cpus: 1,
      memGB: 1,
      state: "active",
      createdAt: first.createdAt,
      releasedAt: null,
    });
    f.store.putRun({ ...first, state: "succeeded", cleanup: "failed", lease });
    f.store.putLease(lease);
    await expect(f.submit(kind)).rejects.toThrow("already running");
    expect(f.store.unregisteredRuns(first.spec.group as string, event)).toEqual([]);
    f.store.putLease({ ...lease, state: "released", releasedAt: first.createdAt });
    f.complete(first, kind);
    const loaded = vi.spyOn(f.store, "getRun");
    service.recover();
    await vi.waitFor(() =>
      expect(f.store.eventsPage(first.id, { kind: event, limit: 2 })).toHaveLength(1),
    );
    await expect(service.status(first.id)).resolves.toMatchObject({
      state: kind === "pull" ? "pulled" : "needs_input",
    });
    service.recover();
    expect(f.store.eventsPage(first.id, { kind: event, limit: 2 })).toHaveLength(1);
    expect(loaded.mock.calls.every(([id]) => id === first.id)).toBe(true);
    expect(list).not.toHaveBeenCalled();
    expect(events).not.toHaveBeenCalled();
  },
);

it.each(["pull", "preparation"] as const)(
  "protects a %s while acceptance is pending without blocking another directory",
  async (kind) => {
    const f = fixture();
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const submit = f.runs.submit.bind(f.runs);
    vi.spyOn(f.runs, "submit").mockImplementationOnce(async (...args) => {
      entered.resolve();
      await resume.promise;
      return submit(...args);
    });
    const alias = join(f.root, "alias");
    symlinkSync(f.root, alias);
    const first = f.submit(kind);
    try {
      await entered.promise;
      await expect(f.submit(kind, join(alias, "destination"))).rejects.toThrow("already running");
      await expect(f.submit(kind, join(f.root, "other"))).resolves.toMatchObject({
        state: "queued",
      });
    } finally {
      resume.resolve();
      await first;
    }
  },
);

it("releases a rejected pull directory and blocks subsequent aliases of an accepted pull", async () => {
  const f = fixture();
  const alias = join(f.root, "alias");
  mkdirSync(f.directory);
  symlinkSync(f.directory, alias);
  vi.spyOn(f.runs, "submit").mockRejectedValueOnce(new Error("admission failed"));
  await expect(f.submit("pull")).rejects.toThrow("admission failed");
  await expect(f.submit("pull", alias)).resolves.toMatchObject({
    spec: { tags: { datasetDirectory: realpathSync(f.directory) } },
  });
  await expect(f.submit("pull")).rejects.toThrow("already running");
});

it("retries a failed outcome write without registering the dataset twice or logging the underlying error", async () => {
  const f = fixture();
  const run = await f.submit("pull");
  f.complete(run, "pull");
  const record = vi.spyOn(f.datasets, "record");
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(f.store, "addEvent").mockImplementationOnce(() => {
    throw new Error("private fixture details");
  });
  f.pulls.recover();
  await vi.waitFor(() => expect(log).toHaveBeenCalled());
  expect(JSON.stringify(log.mock.calls)).not.toContain("private fixture details");
  expect(f.store.eventsPage(run.id, { kind: "dataset_pull", limit: 1 })).toEqual([]);
  await expect(f.pulls.status(run.id)).resolves.toMatchObject({ state: "pulled" });
  expect(record).toHaveBeenCalledTimes(1);
});

it("retries temporary registration storage failure on the next status request", async () => {
  const f = fixture();
  const run = await f.submit("pull");
  f.complete(run, "pull");
  vi.spyOn(f.datasets, "record").mockImplementationOnce(() => {
    throw Object.assign(new Error("fixture"), { code: "ENOSPC" });
  });
  await expect(f.pulls.status(run.id)).rejects.toThrow("storage unavailable");
  expect(f.store.eventsPage(run.id, { kind: "dataset_pull", limit: 1 })).toEqual([]);
  await expect(f.pulls.status(run.id)).resolves.toMatchObject({ state: "pulled" });
});

it("keeps newer dataset provenance when an older pull has no final event", async () => {
  const f = fixture();
  const older = await f.submit("pull");
  f.complete({ ...older, createdAt: "2020-01-01T00:00:00.000Z" }, "pull");
  const newer = await f.submit("pull");
  f.complete(newer, "pull");
  await expect(f.pulls.status(newer.id)).resolves.toMatchObject({ state: "pulled" });
  f.pulls.recover();
  await expect(f.pulls.status(older.id)).resolves.toMatchObject({
    state: "failed",
    pending: [expect.stringContaining("newer pull")],
  });
  expect(f.datasets.get("demo")?.source?.run).toBe(newer.id);
  f.datasets.put({ name: "demo", path: f.root });
  const prior = await f.pulls.status(newer.id);
  expect(prior.state).toBe("pulled");
  expect(prior.dataset).toBeUndefined();
  expect(prior.usage).toEqual([expect.stringContaining("orbit data ls")]);
});

it("stops old validation before writes and shares one retry across recovery and status", async () => {
  const f = fixture();
  const run = await f.runs.submit({
    image: "fixture",
    command: ["true"],
    group: "benchmark-preparation",
  });
  f.complete(run, "preparation", {
    resources: {},
    definitions: [f.checked.definition],
    datasets: [],
    pending: [],
  });
  const delayed = Promise.withResolvers<typeof f.checked>();
  f.validate.mockImplementationOnce(() => delayed.promise);
  f.preparation.recover();
  expect(f.validate).toHaveBeenCalledTimes(1);
  f.preparation.stop();
  f.preparation.recover();
  await Promise.all([f.preparation.status(run.id), f.preparation.status(run.id)]);
  delayed.resolve(f.checked);
  await setImmediate();
  expect(f.validate).toHaveBeenCalledTimes(2);
  expect(f.commit).toHaveBeenCalledTimes(1);
  expect(f.store.eventsPage(run.id, { kind: "benchmark_preparation", limit: 2 })).toHaveLength(1);
});
