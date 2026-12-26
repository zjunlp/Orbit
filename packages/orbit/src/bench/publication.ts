import type { BenchJob } from "../contracts/index.ts";
import { UserError } from "../lib/errors.ts";
import { nowIso } from "../lib/ids.ts";
import type { Store } from "../store/index.ts";
import { adoptedCleanup, buildReport, sameResults } from "./summary.ts";

interface PublicationDeps {
  store: Store;
  deferCalibration: (id: string) => void;
  log?: (message: string) => void;
}

const POLL_MS = 2_000;
const MAX_RETRY_MS = 30_000;
const EXTRA_WAIT_JOBS = 64;
const WAIT_TRIALS = 64;

/** Only the Job's durable reportDue flag authorizes publication. Readers never drive it. */
export class ReportPublisher {
  private readonly deps: PublicationDeps;
  private timer?: NodeJS.Timeout;
  private scanDelay = 0;
  private readonly failures = new Map<string, { until: number; delay: number }>();
  private readonly blocked = new Map<string, { trials: string[]; checked: number }>();

  constructor(deps: PublicationDeps) {
    this.deps = deps;
  }

  start() {
    this.stop();
    this.drain("");
  }

  stop() {
    clearTimeout(this.timer);
    this.scanDelay = 0;
    this.failures.clear();
    this.blocked.clear();
  }

  // Yield between pages. An unavailable first job must not starve later ones.
  private drain(after: string) {
    const limit = 16;
    let cursor = "";
    try {
      const ids = this.deps.store.dueReportIds(after, limit);
      this.scanDelay = 0;
      const now = Date.now();
      for (const id of ids) if ((this.failures.get(id)?.until ?? 0) <= now) this.publish(id);
      if (ids.length === limit) cursor = ids[limit - 1] as string;
      // A Job can be deleted during a retry delay.
      if (!cursor) {
        for (const [id, failure] of this.failures)
          if (now - failure.until > MAX_RETRY_MS) this.failures.delete(id);
        for (const [id, wait] of this.blocked)
          if (now - wait.checked > MAX_RETRY_MS) this.blocked.delete(id);
      }
    } catch (error) {
      cursor = after;
      if (!this.scanDelay) this.deps.log?.(`bench reports: ${String(error)}. Retrying.`);
      this.scanDelay = Math.min(MAX_RETRY_MS, this.scanDelay * 2 || POLL_MS);
    }
    this.timer = setTimeout(() => this.drain(cursor), this.scanDelay || (cursor ? 0 : POLL_MS));
    this.timer.unref();
  }

  /** A new result must never overwrite one still awaiting publication. */
  beforeChange(job: BenchJob) {
    if (!job.reportDue) return;
    if (!this.publish(job.id))
      throw new UserError(
        `bench job ${job.id}: report publication pending, retry after publication`,
      );
    delete job.reportDue;
  }

  publish(id: string, pendingTrial?: string): boolean {
    try {
      const published = this.tryPublish(id, pendingTrial);
      this.failures.delete(id);
      return published;
    } catch (error) {
      const last = this.failures.get(id);
      if (!last) this.deps.log?.(`bench job ${id}: report: ${String(error)}. Retrying.`);
      const delay = last ? Math.min(MAX_RETRY_MS, last.delay * 2) : POLL_MS;
      this.failures.set(id, { delay, until: Date.now() + delay });
      return false;
    }
  }

  private tryPublish(id: string, pendingTrial?: string): boolean {
    const { store } = this.deps;
    const getRun = (runId: string) => store.reportRun(runId);
    // Hints can only block a write. Recheck current adoptions before building the full report.
    const waiting = pendingTrial ? [pendingTrial] : this.blocked.get(id)?.trials;
    while (waiting?.length) {
      const trial = store.getTrial(waiting[waiting.length - 1] as string);
      if (trial?.jobId === id && adoptedCleanup(trial, getRun) === "pending") {
        this.blocked.set(id, { trials: waiting, checked: Date.now() });
        return false;
      }
      waiting.pop();
    }
    this.blocked.delete(id);
    const job = store.getJob(id);
    if (!job?.reportDue || store.hasOpenTrials(id)) return false;
    const { reason } = job.reportDue;
    const trials = store.trials(id);
    if (!trials.length) return false;
    const last = store.latestReport(id);
    const next = buildReport(
      job,
      trials,
      reason,
      (last?.revision ?? 0) + 1,
      nowIso(),
      getRun,
      (ids) => store.reportRunPage(ids),
    );
    const pending: string[] = [];
    const limit = this.blocked.size < EXTRA_WAIT_JOBS ? WAIT_TRIALS : 1;
    // Cleanup often follows report order. Keep the last pending Trial as well as the first ones.
    for (const method of next.methods) {
      for (const entry of method.entries) {
        if (entry.cleanup !== "pending") continue;
        if (pending.length < limit) pending.push(entry.trial);
        else pending[limit - 1] = entry.trial;
      }
    }
    if (pending.length) {
      this.blocked.set(id, { trials: pending.reverse(), checked: Date.now() });
      return false;
    }
    store.tx(() => {
      if (!last || !sameResults(last, next)) store.addReport(next);
      delete job.reportDue;
      store.putJob(job);
    });
    if (job.spec.calibration) this.deps.deferCalibration(id);
    return true;
  }
}
