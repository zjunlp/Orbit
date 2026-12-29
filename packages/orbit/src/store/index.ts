import { DatabaseSync, type StatementSync } from "node:sqlite";
import {
  AdmissionRun,
  AgentUsageJob,
  BenchCatalogJob,
  BenchJob,
  type BenchJobCursor,
  type BenchJobFilter,
  BenchJobHeader,
  BenchJobMethods,
  type BenchJobSummaryList,
  type BenchReport,
  BenchReport as BenchReportSchema,
  BenchReportVersion,
  type FolderStat,
  GroupRun,
  Lease,
  Ledger,
  type MethodSummary,
  ReportRun,
  Run,
  RunCompletion,
  RunEvent,
  type RunEventQuery,
  type RunEvents,
  type RunFilter,
  Trial,
} from "../contracts/index.ts";
import { aggregate, resolveMetrics, taskMeans } from "../contracts/metrics.ts";
import { IdCollision } from "../lib/creation.ts";
import { DaemonStartupError, NotFoundError } from "../lib/errors.ts";
import { BENCHMARK_PREPARATION_GROUP, DATASET_PULL_GROUP, nowIso } from "../lib/ids.ts";
import { migrationBackup, prepareDatabase } from "./database-files.ts";

// Negate priority so ordering and the "before this run" tuple use the same ascending key.
const QUEUE_ORDER = "-COALESCE(json_extract(doc, '$.spec.priority'), 0), created_at, id";
// Held and stopping Runs remain visible to users but cannot delay admission.
const QUEUE_CANDIDATE = `json_extract(doc, '$.placement.mode') IS NOT 'manual'
  AND json_extract(doc, '$.stopRequested') IS NULL`;
const QUEUE_PROTECTION = `state = 'queued' AND ${QUEUE_CANDIDATE}
  AND json_extract(doc, '$.queue.protectedOn') = ?`;
const REPORT_VERSION_LIMIT = 256;
const PINNED_REPORT_CHARS = 4 * 1024 ** 2;
const SIZE_SCAN_BATCH = 512;
const RemoteLease = Run.pick({ id: true, node: true, state: true, lease: true });
// One maximum-size list page. Large metric sets remain readable but are not retained.
const JOB_SUMMARY_LIMIT = 1000;
const JOB_SUMMARY_MAX_CHARS = 16 * 1024;
// Small Jobs are cheaper to decode directly. Strip large task and sample inputs in SQLite.
const JOB_HEADER_DOC = `CASE WHEN octet_length(doc) <= 1024 THEN doc ELSE
  json_remove(doc, '$.spec.samplePlan', '$.spec.tasks', '$.spec.taskPrompts',
    '$.spec.calibration.noOracle', '$.resources', '$.benchmarkContent.tasks',
    '$.benchmarkContent.shared') END`;
const TRIAL_PLAN_LIMIT = 16;
const TRIAL_PLAN_CHARS = 4 * 1024 ** 2;
type TrialPlan = { job: BenchJob; chars: number };
type JobSummary = BenchJobSummaryList["jobs"][number];

// Local writers keep their lease until cleanup is confirmed, including after a failed cleanup.
const ACTIVE_OR_LEASED = `(state IN ('queued','starting','running') OR id IN (
  SELECT run_id FROM leases WHERE state = 'active'
))`;

// Keep the scheduler's retry query and the partial index predicate identical.
const PENDING_CLEANUP = `state IN ('succeeded','failed','cancelled','lost')
  AND json_extract(doc, '$.cleanup') != 'done'
  AND COALESCE(json_extract(doc, '$.remote'), 0) = 0`;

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
  `CREATE TABLE IF NOT EXISTS storage_root (
     singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
     path TEXT NOT NULL
   );`,
  // Older releases labelled Docker resources with the spelling of ORBIT_HOME at launch.
  `ALTER TABLE storage_root ADD COLUMN state_path TEXT;
   ALTER TABLE storage_root ADD COLUMN owner_path TEXT;
   CREATE INDEX IF NOT EXISTS runs_pending_cleanup ON runs(state) WHERE ${PENDING_CLEANUP};`,
  `CREATE INDEX IF NOT EXISTS events_lifecycle ON events(run_id, seq)
   WHERE kind <> 'resource_sample';`,
  // Equality terms let SQLite match a bound group name to the registration index.
  `CREATE INDEX IF NOT EXISTS runs_dispatch ON runs(state, ${QUEUE_ORDER})
   WHERE state = 'queued' AND ${QUEUE_CANDIDATE};
   CREATE INDEX IF NOT EXISTS runs_registration ON runs(grp, created_at, id)
   WHERE state = 'succeeded'
     AND (grp = '${DATASET_PULL_GROUP}' OR grp = '${BENCHMARK_PREPARATION_GROUP}');`,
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

export interface StorageHistory {
  path: string | null;
  statePath: string | null;
  ownerPath: string | null;
  leased: boolean;
  runs: boolean;
  jobs: boolean;
  storageRunIds: Iterable<string>;
  openJobIds: Iterable<string>;
  canReserveStaging?: (jobId: string, hasRun: (id: string) => boolean) => boolean;
}

type CheckStorage = (history: StorageHistory, startingUpgrade: boolean) => void;

function* ids(db: DatabaseSync, sql: string) {
  for (const row of db.prepare(sql).iterate()) yield row.id as string;
}

// Before v17 a Job without a task file only created staging if an adapter needed it.
function canReserveLegacyStaging(db: DatabaseSync, id: string, hasRun: (id: string) => boolean) {
  const job = db
    .prepare("SELECT doc FROM bench_jobs WHERE id = ? AND json_extract(doc, '$.taskFile') IS NULL")
    .get(id);
  // The original data path may have used a different spelling. Include adapter command arguments
  // as well as mounts and pinned inputs when checking for references to the missing tree.
  const staging = `/bench/${id}`;
  if (typeof job?.doc !== "string" || job.doc.includes(staging)) return false;
  const linked = db.prepare(`SELECT active.id, runs.doc FROM (
    SELECT solve_run AS id FROM trials WHERE job_id = ? AND state != 'done' AND solve_run IS NOT NULL
    UNION
    SELECT verify_run FROM trials WHERE job_id = ? AND state != 'done' AND verify_run IS NOT NULL
  ) AS active LEFT JOIN runs ON runs.id = active.id`);
  for (const run of linked.iterate(id, id)) {
    if (typeof run.doc !== "string" || run.doc.includes(staging) || !hasRun(run.id as string))
      return false;
  }
  return true;
}

/** Local outputs take priority. A remote-only primary still stores logs, metrics and solve files. */
function* storageRunIds(db: DatabaseSync) {
  let local = false;
  for (const id of ids(
    db,
    `SELECT id FROM runs WHERE COALESCE(json_extract(doc, '$.remote'), 0) = 0 ORDER BY created_at DESC`,
  )) {
    local = true;
    yield id;
  }
  if (!local) yield* ids(db, "SELECT id FROM runs ORDER BY created_at DESC");
}

function jobFromRow(row: Record<string, unknown>): BenchJob {
  return BenchJob.parse(JSON.parse(row.doc as string));
}

/** Typed access to the local sqlite database. Only the daemon opens it. */
export class Store {
  private readonly connection: DatabaseSync;
  private readonly statements = new Map<string, StatementSync>();
  private remoteWrites = 0;
  readonly migrationBackup: string | null;
  private readonly commits: (() => void)[][] = [];
  private readonly versionSummaries = new Map<string, BenchReportVersion>();
  private readonly jobViews?: {
    summaries: Map<string, { text: string; pending: number; search: string | null }>;
    plans: Map<string, TrialPlan>;
    pinned?: BenchReport;
  };

  get db(): DatabaseSync {
    // SQLITE_FULL can roll back every savepoint. A caught inner error must not turn
    // the rest of the outer transaction into independent autocommit writes.
    if (this.commits.length && !this.connection.isTransaction)
      throw new Error("SQLite aborted the current transaction");
    return this.connection;
  }

  /** Fixed SQL only. Never retain a user-sized query or share an iterator between callers. */
  private fixed(sql: string): Pick<StatementSync, "get" | "all" | "run" | "setReturnArrays"> {
    const db = this.db; // Check for automatic rollback even on a cache hit.
    let statement = this.statements.get(sql);
    if (!statement) {
      statement = db.prepare(sql);
      this.statements.set(sql, statement);
    }
    return statement;
  }

  /** Local writes and commits from other connections. Comparable only within this connection. */
  readVersion(): string {
    const row = this.fixed(
      "SELECT total_changes() AS writes, data_version AS external FROM pragma_data_version",
    ).get();
    if (!row) throw new Error("SQLite did not return a data version");
    return `${row.writes}:${row.external}`;
  }

  constructor(
    file: string,
    options?:
      | { readOnly: true }
      | { readOnly?: false; checkStorage: CheckStorage; beforeCreate?: () => void },
  ) {
    if (!options?.readOnly && file !== ":memory:") prepareDatabase(file, options?.beforeCreate);
    this.connection = new DatabaseSync(file, { readOnly: options?.readOnly ?? false });
    try {
      this.db.function("orbit_contains", { deterministic: true }, (text, query) =>
        Number(
          typeof text === "string" &&
            typeof query === "string" &&
            text.toLowerCase().includes(query),
        ),
      );
      if (options?.readOnly) {
        this.migrationBackup = null;
        return;
      }
      this.jobViews = { summaries: new Map(), plans: new Map() };
      this.db.function(
        "orbit_cached_search",
        (id) => this.jobViews?.summaries.get(id as string)?.search ?? null,
      );
      this.db.function(
        "orbit_cached_pending",
        (id) => this.jobViews?.summaries.get(id as string)?.pending ?? null,
      );
      this.db.exec("PRAGMA busy_timeout = 5000;");
      this.migrationBackup = this.migrate(file, options?.checkStorage);
      this.db.exec("PRAGMA journal_mode = WAL;");
      // Writes are synchronous on the event loop: an fsync per commit on a busy disk stalls the
      // daemon. WAL stays consistent under NORMAL; a power loss can drop only the latest commits.
      this.db.exec("PRAGMA synchronous = NORMAL;");
    } catch (e) {
      this.db.close();
      throw e;
    }
  }

  private migrate(file: string, checkStorage?: CheckStorage): string | null {
    const row = this.db.prepare("PRAGMA user_version").get() as { user_version: number };
    if (row.user_version > MIGRATIONS.length)
      throw new DaemonStartupError(
        `database version ${row.user_version} is newer than supported; update Orbit`,
      );
    if (
      row.user_version < 0 ||
      (row.user_version === 0 && this.db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get())
    )
      throw new DaemonStartupError(
        `Unrecognized database at ${file}. Preserve the files and check ORBIT_HOME before starting Orbit.`,
      );
    // An absent data mount must not force a schema upgrade or a backup.
    if (row.user_version > 0 && checkStorage)
      checkStorage(this.storageHistory(row.user_version), row.user_version < MIGRATIONS.length);
    if (row.user_version === MIGRATIONS.length) return null;
    const backup =
      row.user_version > 0 && file !== ":memory:"
        ? migrationBackup(this.db, file, row.user_version)
        : null;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (let v = row.user_version; v < MIGRATIONS.length; v++) {
        this.db.exec(MIGRATIONS[v] as string);
        this.db.exec(`PRAGMA user_version = ${v + 1}`);
      }
      // Backing up and upgrading a large history can outlive the original disk mount.
      if (backup && checkStorage) checkStorage(this.storageHistory(MIGRATIONS.length), false);
      this.db.exec("COMMIT");
    } catch (e) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw e;
    }
    return backup;
  }

  close(): void {
    this.db.close();
    this.statements.clear();
    if (this.jobViews) {
      this.jobViews.summaries.clear();
      this.jobViews.plans.clear();
      delete this.jobViews.pinned;
    }
  }

  /** Jobs first appeared in v2. Older databases have no recorded root before v17. */
  private storageHistory(version: number): StorageHistory {
    const db = this.db;
    const root =
      version >= 17 ? db.prepare("SELECT * FROM storage_root WHERE singleton = 1").get() : null;
    return {
      path: typeof root?.path === "string" ? root.path : null,
      statePath: typeof root?.state_path === "string" ? root.state_path : null,
      ownerPath: typeof root?.owner_path === "string" ? root.owner_path : null,
      leased: !!db.prepare("SELECT 1 FROM leases WHERE state = 'active' LIMIT 1").get(),
      runs: !!db.prepare("SELECT 1 FROM runs LIMIT 1").get(),
      jobs: version >= 2 && !!db.prepare("SELECT 1 FROM bench_jobs LIMIT 1").get(),
      storageRunIds: storageRunIds(db),
      openJobIds:
        version >= 2
          ? ids(db, "SELECT DISTINCT job_id AS id FROM trials WHERE state != 'done'")
          : [],
      canReserveStaging:
        version >= 2 && version < 17
          ? (id, hasRun) => canReserveLegacyStaging(db, id, hasRun)
          : undefined,
    };
  }

  recordStorageRoot(path: string, statePath: string, ownerPath: string): void {
    this.db
      .prepare(
        "INSERT OR REPLACE INTO storage_root(singleton, path, state_path, owner_path) VALUES (1, ?, ?, ?)",
      )
      .run(path, statePath, ownerPath);
  }

  /** Match the startup guard without scanning any Run or Trial documents. */
  boundData(): string | null {
    const row = this.db
      .prepare(`SELECT path FROM storage_root WHERE singleton = 1 AND (
        EXISTS (SELECT 1 FROM runs) OR EXISTS (SELECT 1 FROM bench_jobs)
        OR EXISTS (SELECT 1 FROM leases WHERE state = 'active'))`)
      .get();
    return typeof row?.path === "string" ? row.path : null;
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
      if (this.connection.isTransaction)
        this.connection.exec(depth ? `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}` : "ROLLBACK");
      throw e;
    } finally {
      this.commits.pop();
    }
    const parent = this.commits.at(-1);
    if (parent) {
      // Large imports can exceed the argument limit of push(...callbacks).
      for (const callback of callbacks) parent.push(callback);
    } else {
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
    const result = this.fixed(
      `INSERT INTO runs (id, state, grp, created_at, doc) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(id) DO ${mode === "create" ? "NOTHING" : "UPDATE SET state = excluded.state, grp = excluded.grp, doc = excluded.doc"}`,
    ).run(run.id, run.state, run.spec.group ?? null, run.createdAt, JSON.stringify(stored));
    if (!result.changes) throw new IdCollision(`already exists: ${run.id}`);
    if (run.remote) this.remoteWrites++;
  }

  getRun(id: string): Run | null {
    const row = this.fixed(`${RUN_VIEW} WHERE id = ?`).get(id) as RunRow | undefined;
    if (!row) return null;
    const run = runOf(row);
    if (run.id !== id) throw new Error(`inconsistent run record: ${id}`);
    return run;
  }

  admissionRun(id: string): AdmissionRun | null {
    const row = this.fixed("SELECT doc FROM runs WHERE id = ?").get(id);
    return row ? AdmissionRun.parse(JSON.parse(row.doc as string)) : null;
  }

  reportRun(id: string): ReportRun | null {
    const row = this.fixed("SELECT doc FROM runs WHERE id = ?").get(id);
    return reportRunOf(row?.doc as string | undefined);
  }

  /** Read small Run documents together. Validate only requested evidence, in report order. */
  reportRunPage(ids: string[]): (id: string) => ReportRun | null {
    const rows = this.fixed(
      `SELECT j.value, r.doc FROM json_each(?) j LEFT JOIN runs r ON r.id = j.value
       WHERE r.doc IS NULL OR octet_length(r.doc) <= 16384`,
    );
    rows.setReturnArrays(true);
    const docs = new Map<string, string | null>();
    for (const row of rows.all(JSON.stringify(ids)))
      docs.set(row[0] as string, row[1] as string | null);
    return (id) => {
      const doc = docs.get(id);
      return doc === undefined ? this.reportRun(id) : reportRunOf(doc);
    };
  }

  /** Older trial indexes can omit past scores. Look up the IDs from the frozen attempts. */
  *runCompletions(ids: Iterable<string>): Iterable<RunCompletion> {
    const select = this.db.prepare(
      `SELECT ids.value AS id, r.state, json_extract(r.doc, '$.cleanup') AS cleanup,
         json_type(r.doc, '$.lease') AS lease_type, json_extract(r.doc, '$.lease.state') AS lease_state
       FROM json_each(?) AS ids LEFT JOIN runs r ON r.id = ids.value
       ORDER BY ids.key`,
    );
    const ordered = [...ids];
    const size = 1000;
    for (let i = 0; i < ordered.length; i += size) {
      const rows = select.iterate(JSON.stringify(ordered.slice(i, i + size)));
      for (const row of rows) {
        if (row.state === null) throw new NotFoundError(`run not found: ${row.id}`);
        yield RunCompletion.parse({
          id: row.id,
          state: row.state,
          cleanup: row.cleanup,
          lease: row.lease_type === "null" ? null : { state: row.lease_state },
        });
      }
    }
  }

  runBySubmission(requestId: string): Run | null {
    const row = this.db
      .prepare(`${RUN_VIEW} WHERE json_extract(doc, '$.submission.requestId') = ?`)
      .get(requestId) as RunRow | undefined;
    return row ? runOf(row) : null;
  }

  listRuns(filter: Omit<RunFilter, "group"> & { group?: string | string[] } = {}): Run[] {
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (filter.states?.length) {
      where.push(`state IN (${filter.states.map(() => "?").join(",")})`);
      args.push(...filter.states);
    }
    if (Array.isArray(filter.group)) {
      where.push("grp IN (SELECT value FROM json_each(?))");
      args.push(JSON.stringify(filter.group));
    } else if (filter.group) {
      where.push("grp = ?");
      args.push(filter.group);
    }
    if (filter.folder) {
      where.push(IN_FOLDER);
      args.push(filter.folder, filter.folder, filter.folder);
    }
    if (filter.before) {
      where.push("(created_at, id) < (?, ?)");
      args.push(filter.before.createdAt, filter.before.id);
    }
    // Sort page keys before loading potentially large Run documents and sync state.
    const sql = `SELECT ${RUN_FIELDS}
      FROM (
        SELECT rowid, id, created_at FROM runs ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
        ORDER BY created_at DESC, id DESC LIMIT ${Math.max(1, filter.limit ?? 500)}
      ) page
      JOIN runs ON runs.rowid = page.rowid
      LEFT JOIN remote_sync ON remote_sync.run_id = page.id
      ORDER BY page.created_at DESC, page.id DESC`;
    const rows = this.db.prepare(sql).all(...args) as unknown as RunRow[];
    return rows.map(runOf);
  }

  /** Internal group reads do not need list order. Finish each page before looking up events. */
  *groupRuns(group: string, jobId?: string): Iterable<Run> {
    const limit = 256;
    const page = this.db.prepare(
      `SELECT runs.rowid AS cursor, ${RUN_FIELDS}
       FROM runs LEFT JOIN remote_sync ON remote_sync.run_id = runs.id
       WHERE runs.rowid > ? AND grp = ? ${jobId ? "AND json_extract(doc, '$.spec.tags.job') = ?" : ""}
       ORDER BY runs.rowid LIMIT ${limit}`,
    );
    let cursor = 0;
    for (;;) {
      const rows = page.all(cursor, group, ...(jobId ? [jobId] : [])) as unknown as (RunRow & {
        cursor: number;
      })[];
      for (const row of rows) {
        cursor = row.cursor;
        yield runOf(row);
      }
      if (rows.length < limit) return;
    }
  }

  /** Active trial claims only. Keep the public list's newest-first tie break on recovery. */
  *liveTrialRuns(unlinked?: { group: string; job: string }) {
    // Indexed Run links include prior attempts and archived verifier Runs.
    const scope = unlinked
      ? `grp = ? AND json_extract(doc, '$.spec.tags.job') = ? AND NOT EXISTS (
           SELECT 1 FROM trial_runs r JOIN trials t ON t.id = r.trial_id
           WHERE r.run_id = runs.id AND t.job_id = ?)`
      : "grp IS NOT NULL";
    const rows = this.db.prepare(
      `SELECT id, grp, json_extract(doc, '$.spec.tags.job') AS job,
         json_extract(doc, '$.spec.tags.phase') AS phase,
         json_extract(doc, '$.spec.tags.trial') AS trial,
         json_extract(doc, '$.spec.tags.execution_batch') AS batch,
         json_extract(doc, '$.stopRequested') AS stop
       FROM runs WHERE state IN ('queued','starting','running')
         AND ${scope}
         AND json_type(doc, '$.spec.tags.job') = 'text'
       ORDER BY created_at DESC, id DESC`,
    );
    for (const row of rows.iterate(
      ...(unlinked ? [unlinked.group, unlinked.job, unlinked.job] : []),
    )) {
      yield row as {
        id: string;
        grp: string;
        job: string;
        phase: string | null;
        trial: string | null;
        batch: string | null;
        stop: string | null;
      };
    }
  }

  /** Legacy shared solves can already be terminal when the daemon restores pending Trials. */
  *batchRuns(groups: string[]) {
    if (!groups.length) return;
    const rows = this.db.prepare(
      `SELECT id, grp, json_extract(doc, '$.spec.tags.execution_batch') AS batch,
         json_extract(doc, '$.spec.params.batchDigest') AS digest
       FROM runs WHERE grp IN (SELECT value FROM json_each(?))
         AND json_type(doc, '$.spec.tags.execution_batch') = 'text'`,
    );
    for (const row of rows.iterate(JSON.stringify(groups)))
      yield row as { id: string; grp: string; batch: string; digest: string | null };
  }

  /** Skip all historical members until the last queued or running member finishes. */
  finishedGroup(group: string): GroupRun[] | null {
    const active = this.db
      .prepare(
        "SELECT 1 FROM runs WHERE state IN ('queued','starting','running') AND grp = ? LIMIT 1",
      )
      .get(group);
    if (active) return null;
    const rows = this.db.prepare(
      `SELECT id, state, json_extract(doc, '$.spec.name') AS name, json_extract(doc, '$.reason') AS reason
       FROM runs WHERE grp = ? ORDER BY created_at DESC, id DESC`,
    );
    return Array.from(rows.iterate(group), ({ id, state, name, reason }) =>
      GroupRun.parse({ id, state, reason, spec: { name: name ?? undefined, group } }),
    );
  }

  activeCheckpointReference(image: string): boolean {
    return !!this.db
      .prepare(
        `SELECT 1 FROM runs WHERE state IN ('queued','starting','running')
       AND json_extract(doc, '$.spec.image') = ? LIMIT 1`,
      )
      .get(image);
  }

  registrationDirectoryBlocker(
    group: string,
    tag: "preparationDirectory" | "datasetDirectory",
    directory: string,
  ): string | undefined {
    const row = this.db
      .prepare(
        `SELECT id FROM runs WHERE ${ACTIVE_OR_LEASED} AND grp = ?
       AND json_extract(doc, ?) = ? LIMIT 1`,
      )
      .get(group, `$.spec.tags.${tag}`, directory);
    return row && String(row.id);
  }

  /** Skip registered Runs before decoding their documents. Check the latest events first. */
  unregisteredRuns(group: string, event: string): string[] {
    const rows = this.db
      .prepare(
        `SELECT id FROM runs WHERE state = 'succeeded' AND grp = ?
       AND (SELECT seq FROM events WHERE run_id = runs.id AND kind = ?
            ORDER BY seq DESC LIMIT 1) IS NULL
       AND json_extract(doc, '$.cleanup') = 'done'
       ORDER BY created_at DESC, id DESC`,
      )
      .all(group, event);
    return rows.map((row) => String(row.id));
  }

  agentVersionBlocker(
    group: string,
    agent: string,
    version: string,
    action: "install" | "uninstall",
  ): string | undefined {
    const row = this.db
      .prepare(
        `SELECT id FROM runs
         WHERE ${ACTIVE_OR_LEASED} AND (
           (COALESCE(grp, json_extract(doc, '$.spec.group')) = ?
            AND json_extract(doc, '$.spec.tags.agent') = ?
            AND json_extract(doc, '$.spec.tags.agentVersion') = ?)
           OR (? AND json_extract(doc, '$.spec.agentOptions.version') = ?)
         ) LIMIT 1`,
      )
      .get(group, agent, version, Number(action === "uninstall"), version);
    return row && String(row.id);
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

  /** Bound rows examined, even when nothing needs measuring. Never hold a cursor across I/O. */
  *unmeasuredRunPages(): Iterable<Pick<Run, "id" | "createdAt">[]> {
    let last = this.db.prepare("SELECT max(rowid) AS id FROM runs").get()?.id;
    const previous = this.db.prepare("SELECT max(rowid) AS id FROM runs WHERE rowid < ?");
    const page = this.db.prepare(
      `SELECT id, created_at AS createdAt FROM runs WHERE rowid BETWEEN ? AND ?
       AND json_extract(doc, '$.cleanup') = 'done'
       AND json_extract(doc, '$.sizeBytes') IS NULL
       AND (COALESCE(json_extract(doc, '$.remote'), 0) = 0 OR EXISTS (
         SELECT 1 FROM remote_sync WHERE run_id = runs.id AND done = 1
       ))
       ORDER BY rowid DESC`,
    );
    while (typeof last === "number") {
      const first = last - SIZE_SCAN_BATCH + 1;
      yield page.all(first, last) as Pick<Run, "id" | "createdAt">[];
      last = previous.get(first)?.id;
    }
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

  /** Keep the original folder labels without retaining plans or holding a cursor during file I/O. */
  folderMembers(folder: string) {
    const where = folder ? `WHERE ${IN_FOLDER}` : "";
    const args = folder ? [folder, folder, folder] : [];
    const members = (table: "runs" | "bench_jobs", order: "ASC" | "DESC") =>
      this.db
        .prepare(`SELECT id, created_at AS createdAt, ${FOLDER} AS folder FROM ${table} ${where}
          ORDER BY created_at ${order}, id ${order}`)
        .all(...args) as { id: string; createdAt: string; folder: string }[];
    return { runs: members("runs", "DESC"), jobs: members("bench_jobs", "ASC") };
  }

  /** Count local starts independently of the history page size. */
  localStartupRuns() {
    return this.fixed(
      `SELECT id, state FROM runs WHERE state IN ('starting', 'running')
         AND COALESCE(json_extract(doc, '$.remote'), 0) = 0
         AND (state = 'starting' OR json_type(doc, '$.spec.composeProjects') IS NOT NULL)`,
    ).all() as { id: string; state: "starting" | "running" }[];
  }

  /** Snapshot IDs only. Recovery awaits external work and must not hold a read cursor across it. */
  *recoveryRuns(): Iterable<Run> {
    const candidates = this.db
      .prepare(
        `SELECT id FROM runs WHERE state IN ('starting','running')
           OR (state = 'queued' AND json_extract(doc, '$.stopRequested') = 'cancel')
         ORDER BY created_at DESC, id DESC`,
      )
      .all();
    for (const { id } of candidates) {
      const run = this.getRun(String(id));
      if (run) yield run;
    }
  }

  /** Active legacy Warm runs that must stop before ordinary scheduling resumes. */
  legacyWarmRuns(): Run[] {
    const rows = this.db
      .prepare(`${RUN_VIEW} WHERE state IN ('queued', 'starting', 'running')
        AND json_type(doc, '$.spec.warm') = 'object'`)
      .all() as unknown as RunRow[];
    return rows.map(runOf);
  }

  /** Change one field on queued Runs and return independent snapshots for their events. */
  *markQueuedStops(ids: string[]): Iterable<Run> {
    const update = this.db.prepare(
      `UPDATE runs SET doc = json_set(doc, '$.stopRequested', 'cancel')
       WHERE id = ? AND state = 'queued' AND json_extract(doc, '$.stopRequested') IS NOT 'cancel'
       RETURNING doc`,
    );
    for (const id of ids) {
      const row = update.get(id);
      if (row) yield runOf({ doc: row.doc as string, sync_done: null });
    }
  }

  isDispatchCandidate(run: Run | string): boolean {
    if (typeof run !== "string")
      return Boolean(
        this.fixed(
          `SELECT 1 FROM runs INDEXED BY runs_dispatch
             WHERE state = 'queued' AND ${QUEUE_CANDIDATE} AND (${QUEUE_ORDER}) = (?, ?, ?)`,
        ).get(-run.spec.priority, run.createdAt, run.id),
      );
    return Boolean(
      this.fixed(`SELECT 1 FROM runs WHERE id = ? AND state = 'queued' AND ${QUEUE_CANDIDATE}`).get(
        run,
      ),
    );
  }

  /** Read the dispatch index once after probing, without parsing every Run again. */
  dispatchIds(): Set<string> {
    const rows = this.fixed(
      `SELECT id FROM runs WHERE state = 'queued' AND ${QUEUE_CANDIDATE} ORDER BY ${QUEUE_ORDER}`,
    );
    rows.setReturnArrays(true);
    return new Set(rows.all().map((row) => row[0] as string));
  }

  /** Queued runs, higher priority first, then in submission order. */
  *queuedRuns(scope: "all" | "dispatch" = "all"): Iterable<Run> {
    const filter = scope === "dispatch" ? ` AND ${QUEUE_CANDIDATE}` : "";
    // Finish the ordered query before yielding. The scheduler may await between rows.
    const rows = this.db
      .prepare(`SELECT doc FROM runs WHERE state = 'queued'${filter} ORDER BY ${QUEUE_ORDER}`)
      .all() as { doc: string }[];
    for (const row of rows) yield Run.parse(JSON.parse(row.doc));
  }

  queuedReasons(): Ledger["queued"] {
    const rows = this.db
      .prepare(
        `SELECT id AS runId, json_extract(doc, '$.reason') AS reason
         FROM runs WHERE state = 'queued' ORDER BY ${QUEUE_ORDER}`,
      )
      .all();
    return Ledger.shape.queued.parse(rows);
  }

  queuedCount(scope: "all" | "dispatch"): number {
    const filter = scope === "dispatch" ? ` AND ${QUEUE_CANDIDATE}` : "";
    return Number(
      this.db.prepare(`SELECT COUNT(*) AS n FROM runs WHERE state = 'queued'${filter}`).get()?.n,
    );
  }

  protectsCapacity(id: string, node: string): boolean {
    return Boolean(
      this.fixed(`SELECT 1 FROM runs WHERE id = ? AND ${QUEUE_PROTECTION}`).get(id, node),
    );
  }

  /** Published capacity protection ahead of this run, without materializing the entire queue. */
  queueProtection(node: string, before: Run): Run | null {
    const row = this.db
      .prepare(
        `SELECT doc FROM runs WHERE ${QUEUE_PROTECTION}
         AND (${QUEUE_ORDER}) < (?, ?, ?) ORDER BY ${QUEUE_ORDER} LIMIT 1`,
      )
      .get(node, -before.spec.priority, before.createdAt, before.id) as { doc: string } | undefined;
    return row ? Run.parse(JSON.parse(row.doc)) : null;
  }

  /** Terminal local runs whose container has not been confirmed removed. */
  pendingCleanup(): Run[] {
    const rows = this.db.prepare(`SELECT doc FROM runs WHERE ${PENDING_CLEANUP}`).all() as {
      doc: string;
    }[];
    return rows.map((r) => Run.parse(JSON.parse(r.doc)));
  }

  // leases

  putLease(lease: Lease): void {
    this.fixed(
      `INSERT INTO leases (id, run_id, state, doc) VALUES (?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET state = excluded.state, doc = excluded.doc`,
    ).run(lease.id, lease.runId, lease.state, JSON.stringify(lease));
  }

  activeLeases(): Lease[] {
    const rows = this.db.prepare("SELECT doc FROM leases WHERE state = 'active'").all() as {
      doc: string;
    }[];
    return rows.map((r) => Lease.parse(JSON.parse(r.doc)));
  }

  hasActiveLeaseFor(ids: string | ReadonlySet<string>): boolean {
    if (typeof ids === "string")
      return Boolean(
        this.fixed("SELECT 1 FROM leases WHERE state = 'active' AND run_id = ?").get(ids),
      );
    if (!ids.size) return false;
    const active = this.db.prepare("SELECT run_id FROM leases WHERE state = 'active'");
    for (const { run_id } of active.iterate()) if (ids.has(String(run_id))) return true;
    return false;
  }

  // events

  addEvent(runId: string, kind: string, message: string, at = nowIso()): RunEvent {
    const r = this.fixed("INSERT INTO events (run_id, at, kind, message) VALUES (?, ?, ?, ?)").run(
      runId,
      at,
      kind,
      message,
    );
    return { seq: Number(r.lastInsertRowid), runId, at, kind, message };
  }

  /** Keep the tuple projection and its decoder together for every event read. */
  private eventRows(where: string, ...values: (string | number)[]): RunEvent[] {
    const statement = this.fixed(
      `SELECT seq, run_id, at, kind, message FROM events WHERE ${where}`,
    );
    statement.setReturnArrays(true);
    return statement
      .all(...values)
      .map((r) => RunEvent.parse({ seq: r[0], runId: r[1], at: r[2], kind: r[3], message: r[4] }));
  }

  events(runId: string, afterSeq = 0): RunEvent[] {
    return this.eventRows("run_id = ? AND seq > ? ORDER BY seq", runId, afterSeq);
  }

  eventPage(runId: string, query: RunEventQuery): RunEvents {
    const { after = 0, offset = 0, limit, view } = query;
    const through =
      query.through ??
      Number(
        this.fixed("SELECT max(seq) AS last FROM events WHERE run_id = ? AND seq > ?").get(
          runId,
          after,
        )?.last ?? after,
      );
    const bounds = [runId, after, through] as const;
    const range = "run_id = ? AND seq > ? AND seq <= ?";
    const filter = view === "samples" ? " AND kind = 'resource_sample'" : "";
    const events = this.eventRows(
      `${range}${filter} ORDER BY seq LIMIT ? OFFSET ?`,
      ...bounds,
      limit + 1,
      offset,
    );
    const more = events.length > limit;
    if (more) events.pop();
    const next = more ? (events.at(-1)?.seq ?? null) : null;
    if (view !== "review") return { events, through, next };

    // The two counts use events_run and the sparse lifecycle index respectively.
    const total = Number(
      this.fixed(`SELECT count(*) AS n FROM events WHERE ${range}`).get(...bounds)?.n,
    );
    const other = `${range} AND kind <> 'resource_sample'`;
    const counts = this.fixed(
      `SELECT count(*) AS n, count(*) FILTER (WHERE kind <> 'note') AS steps FROM events WHERE ${other}`,
    ).get(...bounds);
    const steps = this.eventRows(
      `${other} AND kind <> 'note' ORDER BY seq DESC LIMIT ?`,
      ...bounds,
      limit,
    ).reverse();
    const review = {
      total,
      samples: total - Number(counts?.n),
      stepCount: Number(counts?.steps),
      steps,
    };
    return { events, through, next, review };
  }

  /** Timing uses phase and scheduling events. Resource samples remain in the full event log. */
  timingEvents(runId: string): RunEvent[] {
    return this.eventRows("run_id = ? AND kind <> 'resource_sample' ORDER BY seq", runId);
  }

  eventsPage(
    runId: string,
    filter: { kind?: string; message?: string; before?: number; limit: number },
  ): RunEvent[] {
    const where = ["run_id = ?"];
    const values: (string | number)[] = [runId];
    if (filter.kind !== undefined) {
      // SQLite needs the literal predicate to use the sparse lifecycle index.
      if (filter.kind !== "resource_sample") where.push("kind <> 'resource_sample'");
      where.push("kind = ?");
      values.push(filter.kind);
    }
    if (filter.message !== undefined) {
      where.push("message = ?");
      values.push(filter.message);
    }
    if (filter.before !== undefined) {
      where.push("seq < ?");
      values.push(filter.before);
    }
    return this.eventRows(
      `${where.join(" AND ")} ORDER BY seq DESC LIMIT ?`,
      ...values,
      filter.limit,
    );
  }

  // remote runs

  /** Invalidates a scheduling pass's view of unreported leases. A rollback may cause an extra read. */
  get remoteRevision(): number {
    return this.remoteWrites;
  }

  /** Include unconfirmed placements and lost workers until cleanup releases their leases. */
  activeRemoteLeases() {
    const rows = this.fixed(
      `SELECT r.id, r.state, json_extract(r.doc, '$.node') AS node,
                json_extract(r.doc, '$.lease') AS lease
         FROM remote_sync s JOIN runs r ON r.id = s.run_id
         WHERE s.done = 0 AND json_extract(r.doc, '$.remote') = 1
           AND json_extract(r.doc, '$.lease.state') = 'active'
         ORDER BY s.run_id`,
    ).all();
    return rows.map((row) => RemoteLease.parse({ ...row, lease: JSON.parse(row.lease as string) }));
  }

  putSync(s: RemoteSync): void {
    this.fixed(
      `INSERT INTO remote_sync (run_id, node, event_seq, confirmed, cancel, done)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(run_id) DO UPDATE SET node = excluded.node, event_seq = excluded.event_seq,
           confirmed = excluded.confirmed, cancel = excluded.cancel, done = excluded.done`,
    ).run(s.runId, s.node, s.eventSeq, s.confirmed ? 1 : 0, s.cancel ? 1 : 0, s.done ? 1 : 0);
    this.remoteWrites++;
  }

  getSync(runId: string): RemoteSync | null {
    const row = this.fixed("SELECT * FROM remote_sync WHERE run_id = ?").get(runId) as
      | SyncRow
      | undefined;
    return row ? syncOf(row) : null;
  }

  /** Delete all metadata before touching external artifacts, including for a Job with no Runs. */
  deleteRuns(ids: string[], jobId?: string): void {
    this.tx(() => {
      for (const id of ids) {
        this.fixed("DELETE FROM runs WHERE id = ?").run(id);
        this.fixed("DELETE FROM events WHERE run_id = ?").run(id);
        this.deleteSync(id);
      }
      // Only leases lack a run_id index. Match the whole set in one scan, including old lease IDs.
      if (ids.length === 1) this.fixed("DELETE FROM leases WHERE run_id = ?").run(ids[0] as string);
      else if (ids.length)
        this.fixed("DELETE FROM leases WHERE run_id IN (SELECT value FROM json_each(?))").run(
          JSON.stringify(ids),
        );
      if (jobId !== undefined) this.deleteJob(jobId);
    });
  }

  deleteSync(runId: string): void {
    if (this.fixed("DELETE FROM remote_sync WHERE run_id = ?").run(runId).changes)
      this.remoteWrites++;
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
    const result = this.fixed(
      `INSERT INTO bench_jobs (id, state, created_at, doc) VALUES (?, ?, ?, ?)
         ON CONFLICT(id) DO ${mode === "create" ? "NOTHING" : "UPDATE SET state = excluded.state, doc = excluded.doc"}`,
    ).run(job.id, job.state, job.createdAt, JSON.stringify(job));
    if (!result.changes) throw new IdCollision(`already exists: ${job.id}`);
    this.invalidateJob(job.id);
  }

  private invalidateJob(id: string): void {
    this.jobViews?.summaries.delete(id);
    this.jobViews?.plans.delete(id);
  }

  private readJob(id: string): TrialPlan | null {
    const row = this.fixed("SELECT doc FROM bench_jobs WHERE id = ?").get(id) as
      | { doc: string }
      | undefined;
    if (!row) return null;
    const job = BenchJob.parse(JSON.parse(row.doc));
    if (job.id !== id) throw new Error(`inconsistent job record: ${id}`);
    return { job, chars: row.doc.length };
  }

  getJob(id: string): BenchJob | null {
    return this.readJob(id)?.job ?? null;
  }

  /** Interleaved Trials share immutable plans. Writable callers still get an independent Job. */
  trialJob(id: string): Readonly<BenchJob> | null {
    const plans = this.db.isTransaction ? undefined : this.jobViews?.plans;
    const cached = plans?.get(id);
    if (plans && cached) {
      plans.delete(id);
      plans.set(id, cached);
      return cached.job;
    }
    const entry = this.readJob(id);
    if (!entry) return null;
    const { job } = entry;
    // Plans contain nested adapter options. Freeze iteratively so their depth cannot overflow the stack.
    const pending: object[] = [job];
    for (let part = pending.pop(); part; part = pending.pop()) {
      Object.freeze(part);
      for (const value of Object.values(part))
        if (value !== null && typeof value === "object") pending.push(value);
    }
    if (plans) {
      // Keep one oversized plan on its own so consecutive Trials can still reuse it.
      let chars = entry.chars;
      for (const other of plans.values()) chars += other.chars;
      for (const [key, other] of plans) {
        if (plans.size < TRIAL_PLAN_LIMIT && chars <= TRIAL_PLAN_CHARS) break;
        plans.delete(key);
        chars -= other.chars;
      }
      plans.set(id, entry);
    }
    return job;
  }

  jobFolder(id: string): string | null {
    const db = this.db;
    const cached = this.jobViews?.plans.get(id);
    if (cached) return cached.job.folder;
    const row = db.prepare(`SELECT ${FOLDER} AS folder FROM bench_jobs WHERE id = ?`).get(id);
    return row ? BenchJob.shape.folder.parse(row.folder) : null;
  }

  hasJob(id: string): boolean {
    return this.jobState(id) !== null;
  }

  jobState(id: string): BenchJob["state"] | null {
    const row = this.fixed("SELECT state FROM bench_jobs WHERE id = ?").get(id);
    return row ? BenchJob.shape.state.parse(row.state) : null;
  }

  jobBySubmission(requestId: string): BenchJob | null {
    const row = this.db
      .prepare("SELECT doc FROM bench_jobs WHERE json_extract(doc, '$.submission.requestId') = ?")
      .get(requestId) as { doc: string } | undefined;
    return row ? BenchJob.parse(JSON.parse(row.doc)) : null;
  }

  listJobs(limit = 200, filter: Omit<BenchJobFilter, "limit"> = {}): BenchJob[] {
    const rows = this.jobRows(limit, filter, "b.doc");
    return Array.from(rows, jobFromRow);
  }

  listJobKeys(limit: number, filter: Omit<BenchJobFilter, "limit">): BenchJobCursor[] {
    const rows = this.jobRows(limit, filter, "b.id, b.created_at");
    return Array.from(rows, (row) => ({
      id: row.id as string,
      createdAt: row.created_at as string,
    }));
  }

  /** Fetch only the selected methods in cursor order without decoding sample plans or Trials. */
  jobMethods(keys: BenchJobCursor[]): BenchJobMethods[] {
    if (!keys.length) return [];
    const rows = this.db
      .prepare(`SELECT b.id, json_extract(b.doc, '$.spec.name') AS name,
          json_extract(b.doc, '$.spec.benchmark') AS benchmark,
          json_extract(b.doc, '$.spec.methods') AS methods
        FROM json_each(?) AS page JOIN bench_jobs b ON b.id = page.value
        ORDER BY page.key`)
      .iterate(JSON.stringify(keys.map(({ id }) => id)));
    return Array.from(rows, ({ id, name, benchmark, methods }) =>
      BenchJobMethods.parse({
        id,
        spec: { name: name ?? undefined, benchmark, methods: JSON.parse(methods as string) },
      }),
    );
  }

  /** Newest first so a submission can stop as soon as all parent revisions are found. */
  *revisionHistory() {
    const rows = this.db
      .prepare(`SELECT doc -> '$.spec.methods' AS methods, doc -> '$.revisions' AS revisions
        FROM bench_jobs ORDER BY created_at DESC, id DESC`)
      .iterate();
    for (const { methods, revisions } of rows) {
      yield {
        spec: {
          methods: BenchJobMethods.shape.spec.shape.methods.parse(JSON.parse(methods as string)),
        },
        revisions: BenchJob.shape.revisions.parse(
          revisions === null ? undefined : JSON.parse(revisions as string),
        ),
      };
    }
  }

  private jobRows(
    limit: number,
    filter: Omit<BenchJobFilter, "limit">,
    fields: "b.doc" | "b.id, b.created_at",
  ) {
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (filter.before) {
      where.push("(b.created_at, b.id) < (?, ?)");
      args.push(filter.before.createdAt, filter.before.id);
    }
    const cached = this.jobViews?.summaries.size && !this.db.isTransaction;
    if (filter.search) {
      const scan = `COALESCE(json_extract(b.doc, '$.spec.name'), b.id) || ' ' || b.id || ' ' ||
        json_extract(b.doc, '$.spec.benchmark') || ' ' ||
        COALESCE((SELECT group_concat(json_extract(value, '$.name'), ' ')
          FROM json_each(json_extract(b.doc, '$.spec.methods'))), '')`;
      const text = cached ? `COALESCE(orbit_cached_search(b.id), ${scan})` : scan;
      where.push(`orbit_contains(${text}, ?) = 1`);
      args.push(filter.search.toLowerCase());
    }
    if (filter.state) {
      const scan = `EXISTS (SELECT 1 FROM trials t WHERE t.job_id = b.id
        AND json_extract(t.doc, '$.outcome.evaluation') IS NULL
        AND json_extract(t.doc, '$.method') IN (
          SELECT json_extract(value, '$.name') FROM json_each(b.doc, '$.spec.methods')))`;
      const pending = cached ? `COALESCE(orbit_cached_pending(b.id), ${scan})` : scan;
      if (filter.state === "verifying") where.push(`b.state != 'running' AND ${pending}`);
      else {
        where.push("b.state = ?");
        args.push(filter.state);
        if (filter.state !== "running") where.push(`NOT ${pending}`);
      }
    }
    return this.db
      .prepare(`SELECT ${fields} FROM bench_jobs b
      ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY b.created_at DESC, b.id DESC LIMIT ?`)
      .iterate(...args, limit);
  }

  /** Reuse unchanged rows and their pending status only on the writing connection. */
  summarizedJobs(keys: (BenchJobCursor | BenchJobHeader)[]): JobSummary[] {
    // Rollbacks may discard in-flight writes. Never cache an uncommitted view.
    const cache = this.db.isTransaction ? undefined : this.jobViews?.summaries;
    const page = new Map<string, JobSummary>();
    const missing: string[] = [];
    const jobs: BenchJobHeader[] = [];
    for (const key of keys) {
      const { id } = key;
      const hit = cache?.get(id);
      if (hit) {
        page.set(id, JSON.parse(hit.text) as JobSummary);
        cache?.delete(id);
        cache?.set(id, hit);
      } else if ("spec" in key) jobs.push(BenchJobHeader.parse(key));
      else missing.push(id);
    }
    if (missing.length) {
      const rows = this.db
        .prepare(
          `SELECT ${JOB_HEADER_DOC} AS doc
           FROM bench_jobs WHERE id IN (SELECT value FROM json_each(?))`,
        )
        .iterate(JSON.stringify(missing));
      for (const row of rows) jobs.push(BenchJobHeader.parse(JSON.parse(row.doc as string)));
    }
    if (jobs.length) {
      const summaries = this.jobSummaries(jobs);
      for (const job of jobs) {
        const entry = { ...job, summary: summaries.get(job.id) ?? [] };
        page.set(job.id, entry);
        if (!cache) continue;
        const text = JSON.stringify(entry);
        if (text.length > JOB_SUMMARY_MAX_CHARS) continue;
        const { id, spec } = job;
        const search = [
          spec.name ?? id,
          id,
          spec.benchmark,
          ...spec.methods.map((m) => m.name),
        ].join(" ");
        cache.set(id, {
          text,
          // Leave lone surrogates to SQLite's JSON decoder on both cold and warm searches.
          search: search.isWellFormed() ? search : null,
          pending: Number(entry.summary.some((s) => s.pending > 0)),
        });
        if (cache.size > JOB_SUMMARY_LIMIT) cache.delete(cache.keys().next().value as string);
      }
    }
    return keys.map(({ id }) => {
      const row = page.get(id);
      if (!row) throw new Error(`missing evaluation: ${id}`);
      return row;
    });
  }

  /** History is newest first. Only build list headers for Jobs that can stay in the cache. */
  historySummaries(jobs: BenchJobHeader[]): Map<string, MethodSummary[]> {
    const summaries = this.jobSummaries(jobs.slice(JOB_SUMMARY_LIMIT));
    for (const { id, summary } of this.summarizedJobs(jobs.slice(0, JOB_SUMMARY_LIMIT)))
      summaries.set(id, summary);
    return summaries;
  }

  /** Candidate method history; builders still distinguish CLI, policy and external evidence. */
  private methodRows(view: "full" | "header") {
    return this.db
      .prepare(
        `SELECT ${view === "full" ? "doc" : JOB_HEADER_DOC} AS doc FROM bench_jobs b
         WHERE json_type(b.doc, '$.spec.calibration') IS NULL
           AND EXISTS (SELECT 1 FROM json_each(json_extract(b.doc, '$.spec.methods')) m
             WHERE json_extract(m.value, '$.agent') NOT IN ('empty', 'oracle'))
         ORDER BY b.created_at DESC, b.id DESC`,
      )
      .iterate();
  }

  methodJobs(): BenchJob[] {
    return Array.from(this.methodRows("full"), jobFromRow);
  }

  agentJobs(): AgentUsageJob[] {
    return Array.from(this.methodRows("header"), (row) =>
      AgentUsageJob.parse(JSON.parse(row.doc as string)),
    );
  }

  /** Catalog evidence across the full retained history of the named registrations. */
  benchmarkJobs(names: string[]): BenchCatalogJob[] {
    if (!names.length) return [];
    const rows = this.db
      .prepare(
        `SELECT ${JOB_HEADER_DOC} AS doc FROM bench_jobs
         WHERE json_extract(doc, '$.spec.benchmark') IN (SELECT value FROM json_each(?))
         ORDER BY created_at DESC, id DESC`,
      )
      .iterate(JSON.stringify(names));
    return Array.from(rows, (row) => BenchCatalogJob.parse(JSON.parse(row.doc as string)));
  }

  /** Active jobs, calibration and cancellation recovery are independent of history page limits. */
  recoveryJobs(scope: "all" | "calibration"): BenchJob[] {
    const active = scope === "all" ? "state IN ('running', 'cancelled') OR " : "";
    const rows = this.db
      .prepare(
        `SELECT doc FROM bench_jobs
         WHERE ${active}json_type(doc, '$.spec.calibration') = 'object'
         ORDER BY created_at DESC, id DESC`,
      )
      .iterate();
    return Array.from(rows, jobFromRow);
  }

  jobSummaries(jobs: BenchJobHeader[]): Map<string, MethodSummary[]> {
    if (jobs.length === 0) return new Map();
    const rows = this.fixed(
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
    ).all(JSON.stringify(jobs.map((j) => j.id))) as unknown as {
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
    this.tx(() => this.removeJobs([id]));
  }

  private removeTrials(id: string): void {
    this.invalidateJob(id);
    this.fixed(
      "DELETE FROM trial_runs WHERE trial_id IN (SELECT id FROM trials WHERE job_id = ?)",
    ).run(id);
    this.fixed("DELETE FROM trials WHERE job_id = ?").run(id);
  }

  private removeJobs(ids: string[]): void {
    for (const id of ids) {
      this.removeTrials(id);
      this.fixed("DELETE FROM bench_reports WHERE job_id = ?").run(id);
      this.fixed("DELETE FROM bench_jobs WHERE id = ?").run(id);
    }
    if (ids.length) this.forgetReportVersions(ids);
  }

  /** Report revisions of a job, oldest first. Reports are immutable: only `addReport` writes. */
  reports(jobId: string): BenchReport[] {
    const rows = this.db
      .prepare("SELECT doc FROM bench_reports WHERE job_id = ? ORDER BY revision")
      .iterate(jobId);
    return Array.from(rows, (row) => BenchReportSchema.parse(JSON.parse(row.doc as string)));
  }

  private forgetReportVersions(ids: string[]): void {
    const removed = new Set(ids);
    if (this.jobViews?.pinned && removed.has(this.jobViews.pinned.jobId))
      delete this.jobViews.pinned;
    for (const [key, version] of this.versionSummaries)
      if (removed.has(version.jobId)) this.versionSummaries.delete(key);
  }

  /** Read the revision index first. Decode at most one uncached report at a time. */
  reportVersions(jobId: string, view: "all" | "latest" = "all"): BenchReportVersion[] {
    const order = view === "latest" ? "DESC LIMIT 1" : "ASC";
    const revisions = this.db
      .prepare(`SELECT revision FROM bench_reports WHERE job_id = ? ORDER BY revision ${order}`)
      .iterate(jobId);
    const load = this.db.prepare("SELECT doc FROM bench_reports WHERE job_id = ? AND revision = ?");
    const versions: BenchReportVersion[] = [];
    for (const { revision } of revisions) {
      if (typeof revision !== "number") throw new Error("Invalid stored report revision");
      const key = `${revision}:${jobId}`;
      let version = this.versionSummaries.get(key);
      if (!version) {
        const row = load.get(jobId, revision) as { doc: string };
        version = BenchReportVersion.parse(JSON.parse(row.doc));
        if (version.jobId !== jobId || version.revision !== revision)
          throw new Error("Report does not match its stored revision");
      }
      versions.push(version);
    }
    // Evict only after the scan, or the first misses can evict every subsequent hit.
    // Never keep a projection from a transaction that may still roll back.
    if (!this.db.isTransaction) {
      for (const version of versions.slice(-REPORT_VERSION_LIMIT)) {
        const key = `${version.revision}:${jobId}`;
        this.versionSummaries.delete(key);
        this.versionSummaries.set(key, version);
      }
      while (this.versionSummaries.size > REPORT_VERSION_LIMIT)
        this.versionSummaries.delete(this.versionSummaries.keys().next().value as string);
    }
    return structuredClone(versions);
  }

  /** Only immutable inspection views may share the last bounded revision. */
  report(jobId: string, revision: number, mode: "copy" | "view" = "copy"): BenchReport | null {
    const cache = mode === "view" && !this.db.isTransaction ? this.jobViews : undefined;
    const hit = cache?.pinned;
    if (hit?.jobId === jobId && hit.revision === revision && this.hasReport(jobId, revision, false))
      return hit;
    const row = this.fixed("SELECT doc FROM bench_reports WHERE job_id = ? AND revision = ?").get(
      jobId,
      revision,
    ) as { doc: string } | undefined;
    if (!row) return null;
    const report = BenchReportSchema.parse(JSON.parse(row.doc));
    if (cache && row.doc.length <= PINNED_REPORT_CHARS) cache.pinned = report;
    return report;
  }

  latestReportRevision(jobId: string): number | null {
    const row = this.fixed(
      "SELECT revision FROM bench_reports WHERE job_id = ? ORDER BY revision DESC LIMIT 1",
    ).get(jobId);
    if (!row) return null;
    if (typeof row.revision !== "number") throw new Error("Invalid stored report revision");
    return row.revision;
  }

  /** Check a cached immutable revision without loading the report document. */
  hasReport(jobId: string, revision: number, latest: boolean): boolean {
    if (latest) return this.latestReportRevision(jobId) === revision;
    return Boolean(
      this.fixed("SELECT 1 FROM bench_reports WHERE job_id = ? AND revision = ?").get(
        jobId,
        revision,
      ),
    );
  }

  latestReport(jobId: string): BenchReport | null {
    const row = this.db
      .prepare("SELECT doc FROM bench_reports WHERE job_id = ? ORDER BY revision DESC LIMIT 1")
      .get(jobId) as { doc: string } | undefined;
    return row ? BenchReportSchema.parse(JSON.parse(row.doc)) : null;
  }

  hasDueReport(id: string): boolean {
    return Boolean(
      this.fixed(
        `SELECT 1 FROM bench_jobs INDEXED BY bench_reports_due
         WHERE id = ? AND json_type(doc, '$.reportDue') = 'object'`,
      ).get(id),
    );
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
      this.removeTrials(job.id);
      this.removeJobs(sources);
      for (const t of trials) this.writeTrial(t, "create");
      for (const run of runs) this.putRun(run);
      this.putJob(job);
    });
  }

  createTrials(trials: Trial[]): void {
    this.tx(() => {
      for (const trial of trials) this.writeTrial(trial, "create");
    });
  }

  putTrial(t: Trial, mode: "upsert" | "create" = "upsert"): void {
    this.tx(() => this.writeTrial(t, mode));
  }

  private writeTrial(t: Trial, mode: "upsert" | "create"): void {
    const conflict =
      mode === "create"
        ? "NOTHING"
        : `UPDATE SET state = excluded.state, solve_run = excluded.solve_run,
         verify_run = excluded.verify_run, doc = excluded.doc WHERE trials.job_id = excluded.job_id`;
    const result = this.fixed(
      `INSERT INTO trials (id, job_id, state, solve_run, verify_run, doc) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO ${conflict}`,
    ).run(t.id, t.jobId, t.state, t.solveRunId, t.verifyRunId, JSON.stringify(t));
    if (!result.changes) throw new IdCollision(`already exists: ${t.id}`);
    this.jobViews?.summaries.delete(t.jobId);
    this.fixed("DELETE FROM trial_runs WHERE trial_id = ?").run(t.id);
    const link = this.fixed(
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

  getTrial(id: string, view?: "scoring"): Trial | null {
    const doc = view === "scoring" ? "json_remove(doc, '$.batch')" : "doc";
    const row = this.fixed(`SELECT job_id, ${doc} AS doc FROM trials WHERE id = ?`).get(id);
    return row ? trialOf(id, row.job_id as string, row.doc as string) : null;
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

  latestValidTrial(jobId: string, methods: string[]): Pick<Trial, "id" | "endedAt"> | null {
    const row = this.db
      .prepare(
        `SELECT id, json_extract(doc, '$.endedAt') AS endedAt FROM trials
         WHERE job_id = ? AND json_extract(doc, '$.method') IN (SELECT value FROM json_each(?))
           AND json_extract(doc, '$.outcome.evaluation') = 'valid'
         ORDER BY COALESCE(endedAt, '') DESC, id DESC LIMIT 1`,
      )
      .get(jobId, JSON.stringify(methods)) as Pick<Trial, "id" | "endedAt"> | undefined;
    return row ?? null;
  }

  trials(jobId: string, ids?: string[]): Trial[] {
    if (!ids?.length) return Array.from(this.trialRecords(jobId));
    const rows = this.db
      .prepare(
        `SELECT t.id, t.doc FROM (SELECT DISTINCT value FROM json_each(?)) AS ids
         JOIN trials t ON t.id = ids.value WHERE t.job_id = ? ORDER BY t.id`,
      )
      .iterate(JSON.stringify(ids), jobId);
    return Array.from(rows, (row) => trialOf(row.id as string, jobId, row.doc as string));
  }

  comparisonTrials(jobId: string): Trial[] {
    return Array.from(this.trialRecords(jobId, "comparison"));
  }

  *trialRecords(jobId: string, view?: "links" | "comparison"): Iterable<Trial> {
    // Both views skip large plans and reviews. Run links include every earlier verifier.
    const history = view === "comparison" ? ", '$.history'" : "";
    const doc = view
      ? `CASE WHEN octet_length(doc) <= 1024 THEN doc ELSE
           json_remove(doc, '$.batch', '$.outcome.review'${history}) END`
      : "doc";
    const rows = this.db.prepare(
      `SELECT id, ${doc} AS doc FROM trials WHERE job_id = ? ORDER BY id`,
    );
    for (const row of rows.iterate(jobId))
      yield trialOf(row.id as string, jobId, row.doc as string);
  }

  /** The trial that owns a run: its solve run, verify run or an earlier verify run. */
  trialByRun(runId: string): Trial | null {
    const trials = this.trialsByRun(runId);
    if (trials.length > 1) throw new Error("shared Run has multiple trials; use trialsByRun");
    return trials[0] ?? null;
  }

  jobIdByRun(runId: string, except?: string): string | null {
    const row = this.fixed(
      `SELECT t.job_id FROM trial_runs r JOIN trials t ON t.id = r.trial_id
       WHERE r.run_id = ? AND t.job_id IS NOT ? ORDER BY r.trial_id LIMIT 1`,
    ).get(runId, except ?? null);
    return row ? (row.job_id as string) : null;
  }

  /** Same owners as trialsByRun, without loading their plans or scoring histories. */
  trialIdsByRun(runId: string): string[] {
    return this.fixed(
      `SELECT DISTINCT r.trial_id FROM trial_runs r JOIN trials t ON t.id = r.trial_id
       WHERE r.run_id = ? ORDER BY r.trial_id`,
    )
      .all(runId)
      .map((row) => row.trial_id as string);
  }

  trialsByRun(runId: string, phase?: "solve" | "verify"): Trial[] {
    const rows = this.fixed(
      `SELECT DISTINCT t.doc, t.id FROM trial_runs r JOIN trials t ON t.id = r.trial_id
         WHERE r.run_id = ? ${phase ? "AND r.phase = ?" : ""} ORDER BY t.id`,
    ).all(...(phase ? [runId, phase] : [runId])) as { doc: string }[];
    return rows.map((row) => Trial.parse(JSON.parse(row.doc)));
  }

  openTrials(jobId?: string): Trial[] {
    const rows = this.db.prepare(
      `SELECT id, job_id, doc FROM trials INDEXED BY trials_open_job
       WHERE state != 'done' ${jobId === undefined ? "" : "AND job_id = ?"} ORDER BY id`,
    );
    return Array.from(rows.iterate(...(jobId === undefined ? [] : [jobId])), (r) =>
      trialOf(r.id as string, r.job_id as string, r.doc as string),
    );
  }

  /** Recovery reloads each Trial when advancing it. Avoid copying every batch plan here. */
  *recoveryTrials() {
    const rows = this.db.prepare(
      `SELECT id, job_id AS job,
         CASE WHEN state = 'pending' THEN json_extract(doc, '$.batch.plan.id') END AS batch,
         CASE WHEN state = 'pending' THEN json_extract(doc, '$.batch.plan.digest') END AS digest
       FROM trials INDEXED BY trials_open_job WHERE state != 'done' ORDER BY id`,
    );
    for (const row of rows.iterate())
      yield row as { id: string; job: string; batch: string | null; digest: string | null };
  }

  pendingBatchTrials(jobId: string, batchId: string): Trial[] {
    const rows = this.fixed(
      `SELECT id, doc FROM trials INDEXED BY trials_job
        WHERE job_id = ? AND state = 'pending' AND json_extract(doc, '$.batch.plan.id') = ?
        ORDER BY id`,
    ).all(jobId, batchId);
    return rows.map((row) => trialOf(row.id as string, jobId, row.doc as string));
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

function reportRunOf(doc: string | null | undefined): ReportRun | null {
  return doc == null ? null : ReportRun.parse(JSON.parse(doc));
}

function trialOf(id: string, jobId: string, doc: string): Trial {
  const trial = Trial.parse(JSON.parse(doc));
  if (trial.id !== id || trial.jobId !== jobId) throw new Error(`inconsistent trial record: ${id}`);
  return trial;
}

const RUN_FIELDS = "doc, remote_sync.done AS sync_done";
const RUN_VIEW = `SELECT ${RUN_FIELDS} FROM runs
  LEFT JOIN remote_sync ON remote_sync.run_id = runs.id`;
type RunRow = { doc: string; sync_done: number | null };
function runOf(row: RunRow): Run {
  const run = Run.parse(JSON.parse(row.doc));
  if (run.remote)
    run.recordSync = row.sync_done === null ? "unknown" : row.sync_done ? "complete" : "pending";
  else delete run.recordSync;
  return run;
}
