import type { SamplingConfig } from "../config/sampling.ts";
import type { RunReading } from "./usage.ts";

type Values = Record<string, number>;
type NodeSampler = Record<"host" | "gpu", () => Promise<Values>>;

class Window {
  readonly samples: Values = {};
  readonly totals: Values = {};

  private firstSampleMs?: number;
  private lastSampleMs?: number;

  add(point: Values, atMs: number) {
    if (!Object.keys(point).length) return;
    this.firstSampleMs ??= atMs;
    this.lastSampleMs = atMs;
    for (const [key, value] of Object.entries(point)) {
      if (!Number.isFinite(value)) continue;
      this.totals[key] = (this.totals[key] ?? 0) + value;
      this.samples[key] = (this.samples[key] ?? 0) + 1;
    }
  }

  summarize() {
    const values: Values = {};
    for (const [key, sum] of Object.entries(this.totals)) {
      const bytes = key === "readBytes" || key === "writeBytes";
      values[key] = bytes ? sum : sum / (this.samples[key] ?? 1);
    }
    if (Object.keys(values).length)
      return {
        values,
        samples: this.samples,
        firstSampleMs: this.firstSampleMs,
        lastSampleMs: this.lastSampleMs,
      };
  }
}

function bucket() {
  return {
    fromMs: Date.now(),
    run: new Window(),
    host: new Window(),
    gpu: new Window(),
  };
}

type Bucket = ReturnType<typeof bucket>;

/** A single pair of node polls serves all local Runs. No timers while idle. */
export class UsageHistory {
  private readonly active = new Map<string, Bucket>();
  private readonly timers: NodeJS.Timeout[] = [];
  private readonly config: SamplingConfig;
  private readonly create: () => NodeSampler;
  private readonly write: (id: string, message: string) => void;
  private readonly batch: (writes: () => void) => void;
  private lastIssue?: string;

  /** `batch` wraps the writes of one window (all active Runs), e.g. in a single transaction. */
  constructor(
    config: SamplingConfig,
    write: (id: string, message: string) => void,
    create: () => NodeSampler,
    batch: (writes: () => void) => void = (writes) => writes(),
  ) {
    this.config = config;
    this.write = write;
    this.create = create;
    this.batch = batch;
  }

  start(id: string) {
    this.active.set(id, bucket());
    if (this.timers.length) return;
    const node = this.create();
    this.timers.push(
      setInterval(() => {
        this.flush(this.active, this.batch);
        for (const key of this.active.keys()) this.active.set(key, bucket());
      }, this.config.historySec * 1000).unref(),
    );
    for (const source of ["host", "gpu"] as const) {
      let pending = false;
      const poll = async () => {
        if (pending) return;
        pending = true;
        const targets = [...this.active];
        const atMs = Date.now();
        try {
          const values = await node[source]();
          for (const [key, data] of targets) {
            if (this.active.get(key) === data) data[source].add(values, atMs);
          }
        } catch {
          // A failed probe is a missing reading, never an idle machine.
        } finally {
          pending = false;
        }
      };
      void poll();
      const interval = source === "host" ? this.config.hostSec : this.config.gpuSec;
      this.timers.push(setInterval(poll, interval * 1000).unref());
    }
  }

  record(id: string, reading: RunReading) {
    const { atMs, ...point } = reading;
    this.active.get(id)?.run.add(point, atMs);
  }

  private flush(entries: Iterable<[string, Bucket]>, batch?: UsageHistory["batch"]) {
    let written = false;
    let failed = false;
    const warn = (error: unknown) => {
      if (failed) return;
      failed = true;
      const issue = error instanceof Error ? error.message.slice(0, 512) : "write failed";
      if (this.lastIssue === issue) return;
      this.lastIssue = issue;
      console.error("orbit: could not record resource samples", error);
    };
    const write = () => {
      for (const [id, data] of entries) {
        const run = data.run.summarize();
        const host = data.host.summarize();
        const gpu = data.gpu.summarize();
        if (!run && !host && !gpu) continue;
        try {
          this.write(id, JSON.stringify({ fromMs: data.fromMs, toMs: Date.now(), run, host, gpu }));
          written = true;
        } catch (error) {
          // One rejected sample need not prevent the remaining Runs from recording theirs.
          warn(error);
        }
      }
    };
    try {
      if (batch) batch(write);
      else write();
      // A row can succeed and still roll back at commit. Empty windows prove nothing.
      if (written && !failed) this.lastIssue = undefined;
    } catch (error) {
      warn(error);
    }
  }

  finish(id: string) {
    const data = this.active.get(id);
    if (!data) return;
    this.flush([[id, data]]);
    this.active.delete(id);
    if (!this.active.size) this.stop();
  }

  stop() {
    if (this.active.size) this.flush(this.active);
    this.active.clear();
    for (const timer of this.timers) clearInterval(timer);
    this.timers.length = 0;
  }
}
