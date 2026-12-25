import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, mkdirSync, openSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  BenchJob,
  type BenchJobFilter,
  type BenchReport,
  BenchReport as BenchReportSchema,
  type FolderStat,
  Lease,
  type MethodSummary,
  Run,
  RunEvent,
  type RunFilter,
  Trial,
} from "../contracts/index.ts";
import { aggregate, resolveMetrics, taskMeans } from "../contracts/metrics.ts";
import { IdCollision } from "../lib/creation.ts";
import { nowIso } from "../lib/ids.ts";

// Negate priority so ordering and the "before this run" tuple use the same ascending key.
const QUEUE_ORDER = "-COALESCE(json_extract(doc, '$.spec.priority'), 0), created_at, id";

const MIGRATIONS = [
  `CREATE TABLE runs (
     id TEXT PRIMARY KEY,
     state TEXT NOT NULL,
     grp TEXT,
     created_at TEXT NOT NULL,
     doc TEXT NOT NULL
   );
   CREATE INDEX runs_state ON runs(state);
   CREATE INDEX runs_created ON runs(created_at);
   CREATE TABLE leases (
     id TEXT PRIMARY KEY,
     run_id TEXT NOT NULL,
     state TEXT NOT NULL,
     doc TEXT NOT NULL
   );
   CREATE INDEX leases_state ON leases(state);
   CREATE TABLE events (
     seq INTEGER PRIMARY KEY AUTOINCREMENT,
     run_id TEXT NOT NULL,
     at TEXT NOT NULL,
     kind TEXT NOT NULL,
     message TEXT NOT NULL
   );
   CREATE INDEX events_run ON events(run_id, seq);`,
  `CREATE TABLE bench_jobs (
     id TEXT PRIMARY KEY,
     state TEXT NOT NULL,
     created_at TEXT NOT NULL,
     doc TEXT NOT NULL
   );
   CREATE TABLE trials (
     id TEXT PRIMARY KEY,
     job_id TEXT NOT NULL,
     state TEXT NOT NULL,
     solve_run TEXT,
     verify_run TEXT,
     doc TEXT NOT NULL
   );
   CREATE INDEX trials_job ON trials(job_id);
   CREATE INDEX trials_state ON trials(state);`,
  // A run placed on another node: how far its events and records have been mirrored.
  `CREATE TABLE remote_sync (
     run_id TEXT PRIMARY KEY,
     node TEXT NOT NULL,
     event_seq INTEGER NOT NULL DEFAULT 0,
     confirmed INTEGER NOT NULL DEFAULT 0,
     cancel INTEGER NOT NULL DEFAULT 0,
     done INTEGER NOT NULL DEFAULT 0
   );
   CREATE INDEX remote_sync_open ON remote_sync(done);`,
  // Every run a trial has had, including verify runs replaced by a rescore.
  `CREATE TABLE trial_runs (
     run_id TEXT PRIMARY KEY,
     trial_id TEXT NOT NULL
   );
   CREATE INDEX trial_runs_trial ON trial_runs(trial_id);
   INSERT OR IGNORE INTO trial_runs SELECT solve_run, id FROM trials WHERE solve_run IS NOT NULL;
   INSERT OR IGNORE INTO trial_runs SELECT verify_run, id FROM trials WHERE verify_run IS NOT NULL;`,
  `CREATE INDEX trials_open_job ON trials(job_id) WHERE state != 'done';`,
  `CREATE TABLE bench_reports (
     job_id TEXT NOT NULL,
     revision INTEGER NOT NULL,
     doc TEXT NOT NULL,
     PRIMARY KEY (job_id, revision)
   );`,
  `ALTER TABLE trial_runs RENAME TO trial_runs_legacy;
   DROP INDEX trial_runs_trial;
   CREATE TABLE trial_runs (
     run_id TEXT NOT NULL,
     trial_id TEXT NOT NULL,
     phase TEXT NOT NULL CHECK (phase IN ('solve', 'verify')),
     episode_id TEXT,
     attempt_id TEXT,
     PRIMARY KEY (run_id, trial_id, phase)
   );
   CREATE INDEX trial_runs_trial ON trial_runs(trial_id);
   INSERT INTO trial_runs (run_id, trial_id, phase)
     SELECT r.run_id, r.trial_id,
       CASE WHEN r.run_id = t.solve_run THEN 'solve' ELSE 'verify' END
     FROM trial_runs_legacy r JOIN trials t ON t.id = r.trial_id;
   DROP TABLE trial_runs_legacy;`,
  // Calibration expectations no longer come from the retired integration category (design §7.7):
  // freeze what each category implied into earlier calibration jobs, so their reports stay the same.
  `UPDATE bench_jobs SET doc = json_set(doc, '$.capabilities.calibration', json(json_patch(
     CASE json_extract(doc, '$.capabilities.category')
       WHEN 'embodied-policy' THEN '{"empty":"any","oracle":"max","repeat":"exact","seedsVary":true}'
       WHEN 'fixed-input' THEN '{"empty":"any","oracle":"max","repeat":"exact","seedsVary":false}'
       ELSE '{"empty":"min","oracle":"none","repeat":{"tolerance":1},"seedsVary":false}'
     END,
     COALESCE(json_extract(doc, '$.capabilities.calibration'), '{}'))))
   WHERE json_extract(doc, '$.spec.calibration') IS NOT NULL
     AND json_extract(doc, '$.capabilities.category')
       IN ('embodied-policy', 'fixed-input', 'user-session', 'game');`,
  `CREATE TABLE bench_gates (
     id TEXT PRIMARY KEY,
     child TEXT NOT NULL,
     created_at TEXT NOT NULL,
     doc TEXT NOT NULL
   );
   CREATE INDEX bench_gates_child ON bench_gates(child, created_at, id);`,
  `CREATE TABLE bench_curricula (
     id TEXT PRIMARY KEY,
     created_at TEXT NOT NULL,
     doc TEXT NOT NULL
   );
   CREATE TABLE bench_curriculum_evidence (
     id TEXT PRIMARY KEY,
     curriculum TEXT NOT NULL,
     created_at TEXT NOT NULL,
     doc TEXT NOT NULL
   );
   CREATE INDEX bench_curriculum_evidence_plan
     ON bench_curriculum_evidence(curriculum, created_at, id);`,
  // Warm Run trajectories contain only the latest main session, not all command usage.
  `UPDATE runs SET doc = json_set(doc, '$.tokens', NULL)
   WHERE json_type(doc, '$.spec.warm') = 'object'
     AND json_type(doc, '$.tokens') = 'object';`,
  `CREATE UNIQUE INDEX bench_jobs_submission
   ON bench_jobs(json_extract(doc, '$.submission.requestId'))
   WHERE json_extract(doc, '$.submission.requestId') IS NOT NULL;`,
  `CREATE UNIQUE INDEX runs_submission
   ON runs(json_extract(doc, '$.submission.requestId'))
   WHERE json_extract(doc, '$.submission.requestId') IS NOT NULL;`,
  `CREATE INDEX bench_jobs_created ON bench_jobs(created_at, id);`,
  // Establish a backed-up upgrade boundary before retiring workflows; keep their evidence intact.
  `SELECT 1;`,
  // Audit legacy terminal results once. Backfill preserves existing report bytes.
  `UPDATE bench_jobs SET state = 'done',
       doc = json_set(doc, '$.state', 'done', '$.endedAt',
         COALESCE((SELECT MAX(json_extract(doc, '$.endedAt')) FROM trials WHERE job_id = bench_jobs.id), created_at))
     WHERE state = 'running' AND EXISTS (SELECT 1 FROM trials WHERE job_id = bench_jobs.id)
       AND NOT EXISTS (SELECT 1 FROM trials WHERE job_id = bench_jobs.id AND state != 'done');
   UPDATE bench_jobs
     SET doc = json_set(doc, '$.reportDue', json_object('reason', 'backfill'))
     WHERE json_extract(doc, '$.reportDue') IS NULL
       AND EXISTS (SELECT 1 FROM trials WHERE job_id = bench_jobs.id)
       AND NOT EXISTS (SELECT 1 FROM trials WHERE job_id = bench_jobs.id AND state != 'done');
   CREATE INDEX IF NOT EXISTS bench_reports_due ON bench_jobs(id)
     WHERE json_type(doc, '$.reportDue') = 'object';`,
];

/** Mirroring progress of a run placed on another node (primary only). */
export interface RemoteSync {
  runId: string;
  node: string;
  /** Last event seq copied from the worker. */
  eventSeq: number;
  /** The worker has acknowledged the run. */
  confirmed: boolean;
  /** Cancellation requested and not yet acknowledged by a terminal state. */
  cancel: boolean;
  /** Terminal, cleaned up and fully mirrored: nothing more to fetch. */
  done: boolean;
}

const FOLDER = "COALESCE(json_extract(doc, '$.folder'), '')";
/** `folder` or inside it, as SQL on `FOLDER` with two parameters. */
const IN_FOLDER = `(${FOLDER} = ? OR substr(${FOLDER}, 1, length(?) + 1) = ? || '/')`;

/** Typed access to the local sqlite database. Only the daemon opens it. */
export class Store {
  readonly db: DatabaseSync;
  readonly migrationBackup: string | null;
  private readonly commits: (() => void)[][] = [];

  constructor(file: string, options?: { readOnly: true }) {
    if (options?.readOnly) {
      this.db = new DatabaseSync(file, { readOnly: true });
      this.migrationBackup = null;
      return;
    }
    if (file !== ":memory:") {
      try {
        closeSync(openSync(file, "wx", 0o600));
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      }
    }
    this.db = new DatabaseSync(file);
    try {
      this.db.function("orbit_contains", { deterministic: true }, (text, query) =>
        Number(
          typeof text === "string" &&
            typeof query === "string" &&
            text.toLowerCase().includes(query.toLowerCase()),
        ),
      );
      this.db.exec("PRAGMA busy_timeout = 5000;");
      this.migrationBackup = this.migrate(file);
      this.db.exec("PRAGMA journal_mode = WAL;");
      // Writes are synchronous on the event loop: an fsync per commit on a busy disk stalls the
      // daemon. WAL stays consistent under NORMAL; a power loss can drop only the latest commits.
      this.db.exec("PRAGMA synchronous = NORMAL;");
    } catch (e) {
      this.db.close();
      throw e;
    }
  }

  private migrate(file: string): string | null {
    const row = this.db.prepare("PRAGMA user_version").get() as { user_version: number };
    if (row.user_version > MIGRATIONS.length)
      throw new Error(`database version ${row.user_version} is newer than supported; update Orbit`);
    if (row.user_version === MIGRATIONS.length) return null;
    let backup: string | null = null;
    if (row.user_version > 0 && file !== ":memory:") {
      const directory = `${file}.backups`;
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      chmodSync(directory, 0o700);
      // One backup per source version: a retried failed migration replaces it, never piles up copies.
      backup = join(directory, `v${row.user_version}.sqlite`);
      const partial = `${backup}.${randomUUID()}.partial`;
      try {
        // SQLite's snapshot includes committed WAL pages; copying the main file does not.
        this.db.prepare("VACUUM INTO ?").run(partial);
        chmodSync(partial, 0o600);
        const restored = new DatabaseSync(partial, { readOnly: true });
        try {
          const integrity = restored.prepare("PRAGMA integrity_check").all();
          if (
            integrity.length !== 1 ||
            integrity[0]?.integrity_check !== "ok" ||
            restored.prepare("PRAGMA user_version").get()?.user_version !== row.user_version
          )
            throw new Error("migration backup failed restore validation");
        } finally {
          restored.close();
        }
        renameSync(partial, backup);
      } finally {
        rmSync(partial, { force: true });
      }
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (let v = row.user_version; v < MIGRATIONS.length; v++) {
        this.db.exec(MIGRATIONS[v] as string);
        this.db.exec(`PRAGMA user_version = ${v + 1}`);
      }
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    return backup;
  }

  close(): void {
    this.db.close();
  }

  tx<T>(fn: () => T): T {
    const depth = this.commits.length;
    const savepoint = `orbit_tx_${depth}`;
    this.db.exec(depth ? `SAVEPOINT ${savepoint}` : "BEGIN IMMEDIATE");
    const callbacks: (() => void)[] = [];
    this.commits.push(callbacks);
    let out: T;
    try {
      out = fn();
      this.db.exec(depth ? `RELEASE ${savepoint}` : "COMMIT");
    } catch (e) {
      this.db.exec(depth ? `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}` : "ROLLBACK");
      throw e;
    } finally {
      this.commits.pop();
    }
    const parent = this.commits.at(-1);
    if (parent) parent.push(...callbacks);
    else {
      const errors: unknown[] = [];
      for (const callback of callbacks) {
        try {
          callback();
        } catch (e) {
          errors.push(e);
        }
      }
      if (errors.length) throw new AggregateError(errors, "after-commit callback failed");
    }
    return out;
  }

  afterCommit(fn: () => void): void {
    const callbacks = this.commits.at(-1);
    if (callbacks) callbacks.push(fn);
    else fn();
  }

  // runs

  putRun(run: Run, mode: "upsert" | "create" = "upsert"): void {
    const { recordSync: _recordSync, ...stored } = run;
    const result = this.db
      .prepare(
        `INSERT INTO runs (id, state, grp, created_at, doc) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(id) DO ${mode === "create" ? "NOTHING" : "UPDATE SET state = excluded.state, grp = excluded.grp, doc = excluded.doc"}`,
      )
      .run(run.id, run.state, run.spec.group ?? null, run.createdAt, JSON.stringify(stored));
    if (!result.changes) throw new IdCollision(`already exists: ${run.id}`);
  }

  getRun(id: string): Run | null {
    const row = this.db.prepare(`${RUN_VIEW} WHERE id = ?`).get(id) as RunRow | undefined;
    return row ? runOf(row) : null;
  }

  runBySubmission(requestId: string): Run | null {
    const row = this.db
      .prepare(`${RUN_VIEW} WHERE json_extract(doc, '$.submission.requestId') = ?`)
      .get(requestId) as RunRow | undefined;
    return row ? runOf(row) : null;
  }

  listRuns(filter: RunFilter = {}): Run[] {
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (filter.states?.length) {
      where.push(`state IN (${filter.states.map(() => "?").join(",")})`);
      args.push(...filter.states);
    }
    if (filter.group) {
      where.push("grp = ?");
      args.push(filter.group);
    }
    if (filter.folder) {
      where.push(IN_FOLDER);
      args.push(filter.folder, filter.folder, filter.folder);
    }
    if (filter.before) {
      where.push("(created_at < ? OR (created_at = ? AND id < ?))");
      args.push(filter.before.createdAt, filter.before.createdAt, filter.before.id);
    }
    const sql = `${RUN_VIEW} ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
                 ORDER BY created_at DESC, id DESC LIMIT ${Math.max(1, filter.limit ?? 500)}`;
    const rows = this.db.prepare(sql).all(...args) as unknown as RunRow[];
    return rows.map(runOf);
  }

  /** Rebuild the release-scoped scheduling cache without the public list page limit. */
  *onlineRuns(chain: string, releasedAtMs: number): Iterable<Run> {
    const rows = this.db
      .prepare(
        `SELECT doc FROM runs WHERE created_at >= ?
       AND (state = 'succeeded' OR (json_type(doc, '$.lease') = 'object'
         AND json_extract(doc, '$.spec.tags.phase') = 'solve'
         AND json_type(doc, '$.spec.workload.structure') = 'object'))
       AND json_extract(doc, '$.spec.workload.chain') = ?
       AND json_extract(doc, '$.spec.workload.progress.releasedAtMs') = ?
       AND json_type(doc, '$.spec.workload.online') = 'object'`,
      )
      .iterate(new Date(releasedAtMs).toISOString(), chain, releasedAtMs);
    for (const row of rows) yield Run.parse(JSON.parse(String(row.doc)));
  }

  /** Cleaned-up local runs whose directory size has not been measured. */
  unmeasuredRuns(): Run[] {
    const rows = this.db
      .prepare(
        `SELECT doc FROM runs WHERE json_extract(doc, '$.cleanup') = 'done'
         AND json_extract(doc, '$.sizeBytes') IS NULL
         AND COALESCE(json_extract(doc, '$.remote'), 0) = 0
         ORDER BY created_at DESC`,
      )
      .all() as { doc: string }[];
    return rows.map((r) => Run.parse(JSON.parse(r.doc)));
  }

  /** Folders in use, with what is directly in each (not their subfolders). */
  folders(): FolderStat[] {
    const runs = this.db
      .prepare(
        `SELECT ${FOLDER} AS f, COUNT(*) AS n,
           SUM(state IN ('queued','starting','running')) AS active,
           COALESCE(SUM(json_extract(doc, '$.sizeBytes')), 0) AS bytes, MAX(created_at) AS at
         FROM runs WHERE ${FOLDER} != '' GROUP BY f`,
      )
      .all() as { f: string; n: number; active: number; bytes: number; at: string }[];
    const jobs = this.db
      .prepare(
        `SELECT ${FOLDER} AS f, COUNT(*) AS n, MAX(created_at) AS at
         FROM bench_jobs WHERE ${FOLDER} != '' GROUP BY f`,
      )
      .all() as { f: string; n: number; at: string }[];
    const out = new Map<string, FolderStat>();
    const get = (f: string, at: string) => {
      const s = out.get(f) ?? { path: f, runs: 0, jobs: 0, active: 0, sizeBytes: 0, updatedAt: at };
      if (at > s.updatedAt) s.updatedAt = at;
      out.set(f, s);
      return s;
    };
    for (const r of runs)
      Object.assign(get(r.f, r.at), { runs: r.n, active: r.active, sizeBytes: r.bytes });
    for (const j of jobs) get(j.f, j.at).jobs = j.n;
    return [...out.values()].sort((a, b) => a.path.localeCompare(b.path));
  }

  /** Bench jobs in a folder or its subfolders. */
  jobsIn(folder: string): BenchJob[] {
    const rows = this.db
      .prepare(`SELECT doc FROM bench_jobs WHERE ${IN_FOLDER} ORDER BY created_at`)
      .all(folder, folder, folder) as { doc: string }[];
    return rows.map((r) => BenchJob.parse(JSON.parse(r.doc)));
  }

  /** Active legacy Warm runs that must stop before ordinary scheduling resumes. */
  legacyWarmRuns(): Run[] {
    const rows = this.db
      .prepare(`${RUN_VIEW} WHERE state IN ('queued', 'starting', 'running')
        AND json_type(doc, '$.spec.warm') = 'object'`)
      .all() as unknown as RunRow[];
    return rows.map(runOf);
  }

  /** Queued runs, higher priority first, then in submission order. */
  queuedRuns(): Run[] {
    const rows = this.db
      .prepare(`SELECT doc FROM runs WHERE state = 'queued' ORDER BY ${QUEUE_ORDER}`)
      .all() as { doc: string }[];
    return rows.map((r) => Run.parse(JSON.parse(r.doc)));
  }

  /** Published capacity protection ahead of this run, without materializing the entire queue. */
  queueProtection(node: string, before: Run): Run | null {
    const row = this.db
      .prepare(
        `SELECT doc FROM runs WHERE state = 'queued'
         AND json_extract(doc, '$.queue.protectedOn') = ?
         AND (${QUEUE_ORDER}) < (?, ?, ?) ORDER BY ${QUEUE_ORDER} LIMIT 1`,
      )
      .get(node, -before.spec.priority, before.createdAt, before.id) as { doc: string } | undefined;
    return row ? Run.parse(JSON.parse(row.doc)) : null;
  }

  /** Terminal local runs whose container has not been confirmed removed. */
  pendingCleanup(): Run[] {
    const rows = this.db
      .prepare(
        `SELECT doc FROM runs WHERE state IN ('succeeded','failed','cancelled','lost')
         AND json_extract(doc, '$.cleanup') != 'done'
         AND COALESCE(json_extract(doc, '$.remote'), 0) = 0`,
      )
      .all() as { doc: string }[];
    return rows.map((r) => Run.parse(JSON.parse(r.doc)));
  }

  // leases

  putLease(lease: Lease): void {
    this.db
      .prepare(
        `INSERT INTO leases (id, run_id, state, doc) VALUES (?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET state = excluded.state, doc = excluded.doc`,
      )
      .run(lease.id, lease.runId, lease.state, JSON.stringify(lease));
  }

  activeLeases(): Lease[] {
    const rows = this.db.prepare("SELECT doc FROM leases WHERE state = 'active'").all() as {
      doc: string;
    }[];
    return rows.map((r) => Lease.parse(JSON.parse(r.doc)));
  }

  // events

  addEvent(runId: string, kind: string, message: string, at = nowIso()): RunEvent {
    const r = this.db
      .prepare("INSERT INTO events (run_id, at, kind, message) VALUES (?, ?, ?, ?)")
      .run(runId, at, kind, message);
    return { seq: Number(r.lastInsertRowid), runId, at, kind, message };
  }

  events(runId: string, afterSeq = 0): RunEvent[] {
    const rows = this.db
      .prepare(
        "SELECT seq, run_id, at, kind, message FROM events WHERE run_id = ? AND seq > ? ORDER BY seq",
      )
      .all(runId, afterSeq) as {
      seq: number;
      run_id: string;
      at: string;
      kind: string;
      message: string;
    }[];
    return rows.map((r) =>
      RunEvent.parse({ seq: r.seq, runId: r.run_id, at: r.at, kind: r.kind, message: r.message }),
    );
  }

  eventsPage(runId: string, filter: { kind?: string; before?: number; limit: number }): RunEvent[] {
    const where = ["run_id = ?"];
    const values: (string | number)[] = [runId];
    if (filter.kind !== undefined) {
      where.push("kind = ?");
      values.push(filter.kind);
    }
    if (filter.before !== undefined) {
      where.push("seq < ?");
      values.push(filter.before);
    }
    const rows = this.db
      .prepare(
        `SELECT seq, run_id, at, kind, message FROM events WHERE ${where.join(" AND ")} ORDER BY seq DESC LIMIT ?`,
      )
      .all(...values, filter.limit) as {
      seq: number;
      run_id: string;
      at: string;
      kind: string;
      message: string;
    }[];
    return rows.map((row) =>
      RunEvent.parse({
        seq: row.seq,
        runId: row.run_id,
        at: row.at,
        kind: row.kind,
        message: row.message,
      }),
    );
  }

  // remote runs

  putSync(s: RemoteSync): void {
    this.db
      .prepare(
        `INSERT INTO remote_sync (run_id, node, event_seq, confirmed, cancel, done)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(run_id) DO UPDATE SET node = excluded.node, event_seq = excluded.event_seq,
           confirmed = excluded.confirmed, cancel = excluded.cancel, done = excluded.done`,
      )
      .run(s.runId, s.node, s.eventSeq, s.confirmed ? 1 : 0, s.cancel ? 1 : 0, s.done ? 1 : 0);
  }

  getSync(runId: string): RemoteSync | null {
    const row = this.db.prepare("SELECT * FROM remote_sync WHERE run_id = ?").get(runId) as
      | SyncRow
      | undefined;
    return row ? syncOf(row) : null;
  }

  /** Delete all metadata before touching external artifacts, including for a Job with no Runs. */
  deleteRuns(ids: string[], jobId?: string): void {
    this.tx(() => {
      for (const id of ids) {
        this.db.prepare("DELETE FROM runs WHERE id = ?").run(id);
        this.db.prepare("DELETE FROM events WHERE run_id = ?").run(id);
        this.db.prepare("DELETE FROM leases WHERE run_id = ?").run(id);
        this.db.prepare("DELETE FROM remote_sync WHERE run_id = ?").run(id);
      }
      if (jobId !== undefined) this.deleteJob(jobId);
    });
  }

  deleteSync(runId: string): void {
    this.db.prepare("DELETE FROM remote_sync WHERE run_id = ?").run(runId);
  }

  /** Remote runs still being mirrored. */
  openSyncs(): RemoteSync[] {
    const rows = this.db
      .prepare("SELECT * FROM remote_sync WHERE done = 0 ORDER BY run_id")
      .all() as unknown as SyncRow[];
    return rows.map(syncOf);
  }

  // benchmark jobs and trials

  putJob(job: BenchJob, mode: "upsert" | "create" = "upsert"): void {
    const result = this.db
      .prepare(
        `INSERT INTO bench_jobs (id, state, created_at, doc) VALUES (?, ?, ?, ?)
         ON CONFLICT(id) DO ${mode === "create" ? "NOTHING" : "UPDATE SET state = excluded.state, doc = excluded.doc"}`,
      )
      .run(job.id, job.state, job.createdAt, JSON.stringify(job));
    if (!result.changes) throw new IdCollision(`already exists: ${job.id}`);
  }

  getJob(id: string): BenchJob | null {
    const row = this.db.prepare("SELECT doc FROM bench_jobs WHERE id = ?").get(id) as
      | { doc: string }
      | undefined;
    return row ? BenchJob.parse(JSON.parse(row.doc)) : null;
  }

  jobBySubmission(requestId: string): BenchJob | null {
    const row = this.db
      .prepare("SELECT doc FROM bench_jobs WHERE json_extract(doc, '$.submission.requestId') = ?")
      .get(requestId) as { doc: string } | undefined;
    return row ? BenchJob.parse(JSON.parse(row.doc)) : null;
  }

  listJobs(limit = 200, filter: Omit<BenchJobFilter, "limit"> = {}): BenchJob[] {
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (filter.before) {
      where.push("(b.created_at < ? OR (b.created_at = ? AND b.id < ?))");
      args.push(filter.before.createdAt, filter.before.createdAt, filter.before.id);
    }
    if (filter.search) {
      where.push(`orbit_contains(
        COALESCE(json_extract(b.doc, '$.spec.name'), b.id) || ' ' || b.id || ' ' ||
        json_extract(b.doc, '$.spec.benchmark') || ' ' ||
        COALESCE((SELECT group_concat(json_extract(value, '$.name'), ' ')
          FROM json_each(b.doc, '$.spec.methods')), ''), ?) = 1`);
      args.push(filter.search);
    }
    if (filter.state) {
      const pending = `EXISTS (SELECT 1 FROM trials t WHERE t.job_id = b.id
        AND json_extract(t.doc, '$.outcome.evaluation') IS NULL
        AND json_extract(t.doc, '$.method') IN (
          SELECT json_extract(value, '$.name') FROM json_each(b.doc, '$.spec.methods')))`;
      if (filter.state === "verifying") where.push(`b.state != 'running' AND ${pending}`);
      else {
        where.push("b.state = ?");
        args.push(filter.state);
        if (filter.state !== "running") where.push(`NOT ${pending}`);
      }
    }
    const rows = this.db
      .prepare(`SELECT b.doc FROM bench_jobs b
      ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY b.created_at DESC, b.id DESC LIMIT ?`)
      .all(...args, limit) as { doc: string }[];
    return rows.map((r) => BenchJob.parse(JSON.parse(r.doc)));
  }

  /** Candidate method history; builders still distinguish CLI, policy and external evidence. */
  methodJobs(): BenchJob[] {
    const rows = this.db
      .prepare(
        `SELECT b.doc FROM bench_jobs b
         WHERE json_type(b.doc, '$.spec.calibration') IS NULL
           AND EXISTS (SELECT 1 FROM json_each(b.doc, '$.spec.methods') m
             WHERE json_extract(m.value, '$.agent') NOT IN ('empty', 'oracle'))
         ORDER BY b.created_at DESC, b.id DESC`,
      )
      .all() as { doc: string }[];
    return rows.map((row) => BenchJob.parse(JSON.parse(row.doc)));
  }

  /** Full retained history for the named registrations, excluding unrelated benchmarks. */
  benchmarkJobs(names: string[]): BenchJob[] {
    if (!names.length) return [];
    const rows = this.db
      .prepare(
        `SELECT doc FROM bench_jobs
         WHERE json_extract(doc, '$.spec.benchmark') IN (SELECT value FROM json_each(?))
         ORDER BY created_at DESC, id DESC`,
      )
      .all(JSON.stringify(names)) as { doc: string }[];
    return rows.map((row) => BenchJob.parse(JSON.parse(row.doc)));
  }

  /** Active jobs, calibration and cancellation recovery are independent of history page limits. */
  recoveryJobs(): BenchJob[] {
    const rows = this.db
      .prepare(
        `SELECT doc FROM bench_jobs
         WHERE state IN ('running', 'cancelled') OR json_type(doc, '$.spec.calibration') = 'object'
         ORDER BY created_at DESC, id DESC`,
      )
      .all() as { doc: string }[];
    return rows.map((row) => BenchJob.parse(JSON.parse(row.doc)));
  }

  jobSummaries(jobs: BenchJob[]): Map<string, MethodSummary[]> {
    if (jobs.length === 0) return new Map();
    const rows = this.db
      .prepare(
        `WITH fields AS MATERIALIZED (
           SELECT id, job_id, jsonb_extract(doc, '$.method', '$.task', '$.outcome.evaluation',
             '$.outcome.score', '$.outcome.maxScore', '$.outcome.metrics') AS data
           FROM trials WHERE job_id IN (SELECT value FROM json_each(?))
         ), selected AS MATERIALIZED (
           SELECT id, job_id, json_extract(data, '$[0]') AS method,
             json_extract(data, '$[2]') AS evaluation,
             jsonb_extract(data, '$[1]', '$[3]', '$[4]', '$[5]') AS metric_data FROM fields
         )
         SELECT job_id, method,
           COUNT(*) AS trials, COALESCE(SUM(evaluation = 'valid'), 0) AS valid,
           COALESCE(SUM(evaluation = 'invalid'), 0) AS invalid,
           COALESCE(SUM(evaluation = 'unknown'), 0) AS unknown,
           SUM(evaluation IS NULL) AS pending,
           json_group_array(metric_data ORDER BY id) FILTER (WHERE evaluation = 'valid') AS metric_data
         FROM selected GROUP BY job_id, method`,
      )
      .all(JSON.stringify(jobs.map((j) => j.id))) as unknown as {
      job_id: string;
      method: string;
      metric_data: string;
      trials: number;
      valid: number;
      invalid: number;
      unknown: number;
      pending: number;
    }[];
    const byJob = Map.groupBy(rows, (r) => r.job_id);
    return new Map(
      jobs.map((job) => {
        const byMethod = new Map((byJob.get(job.id) ?? []).map((r) => [r.method, r]));
        return [
          job.id,
          job.spec.methods.map(({ name: method }) => {
            const counts = byMethod.get(method);
            const data = JSON.parse(counts?.metric_data ?? "[]") as [
              string,
              number | null,
              number,
              Record<string, number> | null,
            ][];
            // Preserve the detail view's order and floating-point arithmetic, without trial docs.
            const valid = data.map(([task, score, maxScore, metrics]) => ({
              task,
              outcome: { score, maxScore, metrics: metrics ?? undefined },
            }));
            return {
              method,
              trials: counts?.trials ?? 0,
              valid: counts?.valid ?? 0,
              invalid: counts?.invalid ?? 0,
              unknown: counts?.unknown ?? 0,
              pending: counts?.pending ?? 0,
              metrics: Object.fromEntries(
                resolveMetrics(job.metrics).map((m) => [
                  m.name,
                  aggregate(taskMeans(valid, m.name)),
                ]),
              ),
            };
          }),
        ];
      }),
    );
  }

  hasOpenTrials(jobId: string): boolean {
    return Boolean(
      this.db
        .prepare("SELECT 1 FROM trials WHERE job_id = ? AND state != 'done' LIMIT 1")
        .get(jobId),
    );
  }

  /** Remove a job and its trials (its runs are removed through RunService). */
  deleteJob(id: string): void {
    this.tx(() => {
      this.db
        .prepare(
          "DELETE FROM trial_runs WHERE trial_id IN (SELECT id FROM trials WHERE job_id = ?)",
        )
        .run(id);
      this.db.prepare("DELETE FROM trials WHERE job_id = ?").run(id);
      this.db.prepare("DELETE FROM bench_reports WHERE job_id = ?").run(id);
      this.db.prepare("DELETE FROM bench_jobs WHERE id = ?").run(id);
    });
  }

  /** Report revisions of a job, oldest first. Reports are immutable: only `addReport` writes. */
  reports(jobId: string): BenchReport[] {
    return (
      this.db
        .prepare("SELECT doc FROM bench_reports WHERE job_id = ? ORDER BY revision")
        .all(jobId) as { doc: string }[]
    ).map((r) => BenchReportSchema.parse(JSON.parse(r.doc)));
  }

  /** Both lookups use the existing (job_id, revision) primary key. */
  report(jobId: string, revision: number): BenchReport | null {
    const row = this.db
      .prepare("SELECT doc FROM bench_reports WHERE job_id = ? AND revision = ?")
      .get(jobId, revision) as { doc: string } | undefined;
    return row ? BenchReportSchema.parse(JSON.parse(row.doc)) : null;
  }

  /** Check a cached immutable revision without loading the report document. */
  hasReport(jobId: string, revision: number, latest: boolean): boolean {
    const sql = latest
      ? "SELECT revision FROM bench_reports WHERE job_id = ? ORDER BY revision DESC LIMIT 1"
      : "SELECT revision FROM bench_reports WHERE job_id = ? AND revision = ?";
    const row = this.db.prepare(sql).get(jobId, ...(latest ? [] : [revision])) as
      | { revision: number }
      | undefined;
    return row?.revision === revision;
  }

  latestReport(jobId: string): BenchReport | null {
    const row = this.db
      .prepare("SELECT doc FROM bench_reports WHERE job_id = ? ORDER BY revision DESC LIMIT 1")
      .get(jobId) as { doc: string } | undefined;
    return row ? BenchReportSchema.parse(JSON.parse(row.doc)) : null;
  }

  dueReportIds(after: string, limit: number): string[] {
    const rows = this.db
      .prepare(
        `SELECT id FROM bench_jobs WHERE json_type(doc, '$.reportDue') = 'object'
       AND id > ? ORDER BY id LIMIT ?`,
      )
      .all(after, limit) as { id: string }[];
    return rows.map((row) => row.id);
  }

  /** Append a revision; fails if that revision already exists (no overwrite). */
  addReport(r: BenchReport): void {
    this.db
      .prepare("INSERT INTO bench_reports (job_id, revision, doc) VALUES (?, ?, ?)")
      .run(r.jobId, r.revision, JSON.stringify(r));
  }

  /** Atomically replace a finished job's trial records and remove consumed source jobs. */
  consolidateJob(job: BenchJob, trials: Trial[], sources: string[], runs: Run[]): void {
    this.tx(() => {
      for (const id of [job.id, ...sources]) {
        this.db
          .prepare(
            "DELETE FROM trial_runs WHERE trial_id IN (SELECT id FROM trials WHERE job_id = ?)",
          )
          .run(id);
        this.db.prepare("DELETE FROM trials WHERE job_id = ?").run(id);
      }
      for (const id of sources) {
        this.db.prepare("DELETE FROM bench_reports WHERE job_id = ?").run(id);
        this.db.prepare("DELETE FROM bench_jobs WHERE id = ?").run(id);
      }
      for (const t of trials) {
        this.db
          .prepare(
            "INSERT INTO trials (id, job_id, state, solve_run, verify_run, doc) VALUES (?, ?, ?, ?, ?, ?)",
          )
          .run(t.id, t.jobId, t.state, t.solveRunId, t.verifyRunId, JSON.stringify(t));
        this.linkTrialRuns(t);
      }
      for (const run of runs) this.putRun(run);
      this.putJob(job);
    });
  }

  putTrial(t: Trial, mode: "upsert" | "create" = "upsert"): void {
    this.tx(() => {
      const result = this.db
        .prepare(
          `INSERT INTO trials (id, job_id, state, solve_run, verify_run, doc) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO ${mode === "create" ? "NOTHING" : "UPDATE SET state = excluded.state, solve_run = excluded.solve_run, verify_run = excluded.verify_run, doc = excluded.doc"}`,
        )
        .run(t.id, t.jobId, t.state, t.solveRunId, t.verifyRunId, JSON.stringify(t));
      if (!result.changes) throw new IdCollision(`already exists: ${t.id}`);
      this.linkTrialRuns(t);
    });
  }

  private linkTrialRuns(t: Trial): void {
    this.db.prepare("DELETE FROM trial_runs WHERE trial_id = ?").run(t.id);
    const link = this.db.prepare(
      "INSERT OR IGNORE INTO trial_runs (run_id, trial_id, phase, episode_id, attempt_id) VALUES (?, ?, ?, ?, ?)",
    );
    for (const attempt of [t, ...(t.priorAttempts ?? [])]) {
      const episode = attempt.batch?.plan.members[attempt.batch.index];
      if (attempt.solveRunId)
        link.run(
          attempt.solveRunId,
          t.id,
          "solve",
          episode?.episodeId ?? null,
          attempt.batch?.plan.attemptId ?? null,
        );
      for (const id of [
        attempt.verifyRunId,
        ...attempt.history.map((history) => history.verifyRunId),
      ])
        if (id)
          link.run(
            id,
            t.id,
            "verify",
            episode?.episodeId ?? null,
            attempt.batch?.plan.attemptId ?? null,
          );
    }
  }

  getTrial(id: string): Trial | null {
    const row = this.db.prepare("SELECT doc FROM trials WHERE id = ?").get(id) as
      | { doc: string }
      | undefined;
    return row ? Trial.parse(JSON.parse(row.doc)) : null;
  }

  // Include pending trials before their first Run is materialized. Each rescore
  // replaces the current verification state rather than adding another trial.
  outstandingTrials(jobIds: string[]) {
    const rows = this.db
      .prepare(
        `SELECT job_id, COUNT(*) AS total,
         SUM(state IN ('pending', 'solving')) AS solves,
         SUM(state = 'verifying') AS verifying
       FROM trials WHERE job_id IN (SELECT value FROM json_each(?)) GROUP BY job_id`,
      )
      .all(JSON.stringify(jobIds)) as {
      job_id: string;
      total: number;
      solves: number;
      verifying: number;
    }[];
    return new Map(rows.map((row) => [row.job_id, row]));
  }

  trials(jobId: string): Trial[] {
    const rows = this.db
      .prepare("SELECT doc FROM trials WHERE job_id = ? ORDER BY id")
      .all(jobId) as { doc: string }[];
    return rows.map((r) => Trial.parse(JSON.parse(r.doc)));
  }

  /** The trial that owns a run: its solve run, verify run or an earlier verify run. */
  trialByRun(runId: string): Trial | null {
    const trials = this.trialsByRun(runId);
    if (trials.length > 1) throw new Error("shared Run has multiple trials; use trialsByRun");
    return trials[0] ?? null;
  }

  trialsByRun(runId: string, phase?: "solve" | "verify"): Trial[] {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT t.doc, t.id FROM trial_runs r JOIN trials t ON t.id = r.trial_id
         WHERE r.run_id = ? ${phase ? "AND r.phase = ?" : ""} ORDER BY t.id`,
      )
      .all(...(phase ? [runId, phase] : [runId])) as { doc: string }[];
    return rows.map((row) => Trial.parse(JSON.parse(row.doc)));
  }

  openTrials(): Trial[] {
    const rows = this.db
      .prepare("SELECT doc FROM trials WHERE state != 'done' ORDER BY id")
      .all() as {
      doc: string;
    }[];
    return rows.map((r) => Trial.parse(JSON.parse(r.doc)));
  }

  pendingTrialCleanup(): Trial[] {
    const rows = this.db
      .prepare(
        "SELECT doc FROM trials WHERE state = 'done' AND json_extract(doc, '$.outcome.cleanup') IN ('pending', 'failed')",
      )
      .all() as { doc: string }[];
    return rows.map((r) => Trial.parse(JSON.parse(r.doc)));
  }
}

interface SyncRow {
  run_id: string;
  node: string;
  event_seq: number;
  confirmed: number;
  cancel: number;
  done: number;
}

const syncOf = (r: SyncRow): RemoteSync => ({
  runId: r.run_id,
  node: r.node,
  eventSeq: r.event_seq,
  confirmed: r.confirmed === 1,
  cancel: r.cancel === 1,
  done: r.done === 1,
});

const RUN_VIEW = `SELECT doc, remote_sync.done AS sync_done FROM runs
  LEFT JOIN remote_sync ON remote_sync.run_id = runs.id`;
type RunRow = { doc: string; sync_done: number | null };
function runOf(row: RunRow): Run {
  const run = Run.parse(JSON.parse(row.doc));
  if (run.remote)
    run.recordSync = row.sync_done === null ? "unknown" : row.sync_done ? "complete" : "pending";
  else delete run.recordSync;
  return run;
}
