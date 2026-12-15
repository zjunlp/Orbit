import type { BenchJob, Run } from "../contracts/index.ts";
import { UserError } from "../lib/errors.ts";
import { nowIso } from "../lib/ids.ts";
import type { Store } from "../store/index.ts";
import { buildReport, sameResults } from "./summary.ts";

interface PublicationDeps {
  store: Store;
  getRun: (id: string) => Run | null;
  calibration: (id: string) => void;
  log?: (message: string) => void;
}

/** Only the Job's durable reportDue flag authorizes publication. Readers never drive it. */
export class ReportPublisher {
  private readonly deps: PublicationDeps;
  private timer?: NodeJS.Timeout;

  constructor(deps: PublicationDeps) {
    this.deps = deps;
  }

  start() {
    this.stop();
    this.drain("");
  }

  stop() {
    clearTimeout(this.timer);
  }

  // Yield between pages. An unavailable first job must not starve later ones.
  private drain(after: string) {
    const limit = 16;
    let cursor = "";
    try {
      const ids = this.deps.store.dueReportIds(after, limit);
      for (const id of ids) this.publish(id);
      if (ids.length === limit) cursor = ids[limit - 1] as string;
    } catch (error) {
      this.deps.log?.(`bench reports: ${String(error)}`);
    }
    this.timer = setTimeout(() => this.drain(cursor), cursor ? 0 : 2000);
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

  publish(id: string): boolean {
    const { store } = this.deps;
    try {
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
        this.deps.getRun,
      );
      if (next.methods.some((m) => m.entries.some((e) => e.cleanup === "pending"))) return false;
      store.tx(() => {
        if (!last || !sameResults(last, next)) store.addReport(next);
        delete job.reportDue;
        store.putJob(job);
      });
      if (job.spec.calibration) setImmediate(() => this.deps.calibration(id));
      return true;
    } catch (error) {
      this.deps.log?.(`bench job ${id}: report: ${String(error)}`);
      return false;
    }
  }
}
