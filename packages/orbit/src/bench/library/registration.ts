import { dataDirectoryIssue, type OrbitPaths } from "../../config/paths.ts";
import type { Run } from "../../contracts/index.ts";
import { shellQuote } from "../../contracts/naming.ts";
import { isStorageFailure, StorageUnavailable, UserError } from "../../lib/errors.ts";
import { BENCHMARK_PREPARATION_GROUP, DATASET_PULL_GROUP } from "../../lib/ids.ts";
import type { RunChange, RunService } from "../../runs/service.ts";
import type { Store } from "../../store/index.ts";

const directoryTags = {
  [DATASET_PULL_GROUP]: "datasetDirectory",
  [BENCHMARK_PREPARATION_GROUP]: "preparationDirectory",
} as const;

interface Options<T> {
  group: keyof typeof directoryTags;
  event: string;
  register: (run: Run, current: () => boolean) => Promise<T | undefined>;
}

/** Leave transient storage failures without a final event so a later status call can retry. */
export function registrationError(paths: OrbitPaths, error: unknown): string {
  if (error instanceof StorageUnavailable) throw error;
  const code = (error as NodeJS.ErrnoException)?.code;
  if (dataDirectoryIssue(paths, "runs") || isStorageFailure(error) || code === "EACCES")
    throw new StorageUnavailable(
      "Registration storage unavailable. Check the disk and retry status.",
    );
  return error instanceof Error ? error.message : "Registration failed.";
}

/** A Run's existing outcome event is the durable registration record. */
export class RunRegistration<T extends object> {
  private readonly runs: RunService;
  private readonly store: Store;
  private readonly options: Options<T>;
  private static readonly submitting = new Set<string>();
  private pending: Map<string, Promise<T | undefined>> | undefined = new Map();
  private readonly onChange = ({ run }: RunChange) => {
    if (this.pending && this.ready(run)) void this.background(run.id, run);
  };

  constructor(deps: { runs: RunService; store: Store }, options: Options<T>) {
    this.runs = deps.runs;
    this.store = deps.store;
    this.options = options;
    this.runs.on("change", this.onChange);
  }

  private ready(run: Run) {
    return (
      run.spec.group === this.options.group && run.state === "succeeded" && run.cleanup === "done"
    );
  }

  /** Cover the asynchronous admission gap until the Run is visible in SQLite. */
  async submit(directory: string, create: () => Promise<Run>): Promise<Run> {
    const submitting = RunRegistration.submitting;
    if (submitting.has(directory))
      throw new UserError(
        "A pull or preparation is already running in this directory. Wait for the first submission to return.",
      );
    for (const [group, tag] of Object.entries(directoryTags)) {
      const id = this.store.registrationDirectoryBlocker(group, tag, directory);
      if (id !== undefined)
        throw new UserError(
          `A pull or preparation is already running or awaiting cleanup in this directory.\nInspect it with ${shellQuote(["orbit", "show", id])}`,
        );
    }
    submitting.add(directory);
    try {
      return await create();
    } finally {
      submitting.delete(directory);
    }
  }

  recover(): void {
    if (!this.pending) {
      this.pending = new Map();
      this.runs.on("change", this.onChange);
    }
    const pending = this.pending;
    const ids = this.store.unregisteredRuns(this.options.group, this.options.event);
    const resume = async () => {
      for (const id of ids) {
        if (pending !== this.pending) return;
        await this.background(id);
      }
    };
    void resume();
  }

  stop(): void {
    this.pending = undefined;
    this.runs.off("change", this.onChange);
  }

  private async background(id: string, run?: Run) {
    const pending = this.pending;
    try {
      const candidate = run ?? this.store.getRun(id);
      if (candidate) await this.outcome(candidate);
    } catch {
      if (this.pending === pending)
        console.error(
          `orbit: ${this.options.group} Run ${id} could not register its result. Check storage and request status to retry.`,
        );
    }
  }

  async outcome(run: Run): Promise<T | undefined> {
    const pending = this.pending;
    const inFlight = pending?.get(run.id);
    if (inFlight) return inFlight;
    const { event, register } = this.options;
    const recorded = this.store.eventsPage(run.id, { kind: event, limit: 1 })[0];
    if (recorded) return JSON.parse(recorded.message) as T;
    if (!this.ready(run)) return;
    if (!pending) throw new UserError("Registration stopped. Retry after startup.");
    const current = () => this.pending === pending && this.store.getRun(run.id) !== null;
    const result = register(run, current)
      .then((outcome) => {
        if (!current()) throw new UserError("Registration interrupted. Retry status.");
        if (outcome) {
          try {
            this.store.addEvent(run.id, event, JSON.stringify(outcome));
          } catch {
            throw new StorageUnavailable(
              "Could not save the registration result. Check storage and retry status.",
            );
          }
        }
        return outcome;
      })
      .finally(() => pending.delete(run.id));
    pending.set(run.id, result);
    return result;
  }
}
