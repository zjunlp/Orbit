// Resource use of a running run, sampled every few seconds: memory and CPU from the cgroup of each
// container (cgroup v2) or from /proc for a process group, GPU memory from nvidia-smi matched to the
// run's host pids. Peaks are kept in memory and folded into `Run.usage` by RunService.
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { CPU_SAMPLE_MAX_MS } from "../config/sampling.ts";
import type { RunUsage } from "../contracts/index.ts";
import { exec } from "../lib/exec.ts";

const GIB = 1024 ** 3;
const CGROUP_ROOT = "/sys/fs/cgroup";
const round2 = (n: number) => Math.round(n * 100) / 100;
/** Memory in GB to the MB. */
const round3 = (n: number) => Math.round(n * 1000) / 1000;

const read = (f: string): string | null => {
  try {
    return readFileSync(f, "utf8");
  } catch {
    return null;
  }
};

/** cgroup v2 directory of a process (`0::/path` in /proc/<pid>/cgroup), or null. */
export function cgroupOf(pid: number, root = CGROUP_ROOT, proc = "/proc"): string | null {
  const text = read(join(proc, String(pid), "cgroup"));
  const line = text?.split("\n").find((l) => l.startsWith("0::"));
  return line ? join(root, line.slice(3).trim()) : null;
}

/** `key value` lines (memory.events, cpu.stat) as numbers. */
export function parseKeyed(text: string | null): Record<string, number> {
  const out: Record<string, number> = {};
  for (const line of (text ?? "").split("\n")) {
    const [k, v] = line.trim().split(/\s+/);
    if (k && v !== undefined && Number.isFinite(Number(v))) out[k] = Number(v);
  }
  return out;
}

export interface CgroupReading {
  memBytes: number;
  /** Peak since the cgroup was created (kernel ≥ 5.19), else the current value. */
  peakBytes: number;
  cpuUsec: number | null;
  oomKills: number;
  pids: number[];
}

export function readCgroup(dir: string): CgroupReading | null {
  const current = read(join(dir, "memory.current"));
  const memBytes = current?.trim() ? Number(current.trim()) : Number.NaN;
  if (!Number.isFinite(memBytes) || memBytes < 0) return null;
  const cpuUsec = parseKeyed(read(join(dir, "cpu.stat"))).usage_usec;
  const peak = Number(read(join(dir, "memory.peak"))?.trim());
  return {
    memBytes,
    peakBytes: Number.isFinite(peak) && peak > 0 ? peak : memBytes,
    cpuUsec: cpuUsec !== undefined && cpuUsec >= 0 ? cpuUsec : null,
    oomKills: parseKeyed(read(join(dir, "memory.events"))).oom_kill ?? 0,
    pids: (read(join(dir, "cgroup.procs")) ?? "")
      .split("\n")
      .map(Number)
      .filter((n) => n > 0),
  };
}

function cgroupRoots(cgroups: string[]): string[] {
  const dirs = [...new Set(cgroups.map((dir) => resolve(dir)))];
  return dirs.filter(
    (dir) => !dirs.some((other) => other !== dir && dir.startsWith(`${other}${sep}`)),
  );
}

/** Anonymous resident bytes only: filesystem cache is already reclaimable in MemAvailable. */
export function residentMemoryGB(cgroups: string[]): number | null {
  const roots = cgroupRoots(cgroups);
  let total = 0;
  let measured = false;
  for (const dir of roots) {
    const text = read(join(dir, "memory.current"));
    const current = text?.trim() ? Number(text.trim()) : Number.NaN;
    const anon = parseKeyed(read(join(dir, "memory.stat"))).anon;
    if (!Number.isFinite(current) || current < 0 || anon === undefined || anon < 0) continue;
    measured = true;
    total += Math.min(current, anon);
  }
  return measured ? total / GIB : null;
}

export interface ProcReading {
  rssBytes: number;
  /** utime + stime of the live members, in clock ticks. */
  cpuTicks: number;
  /** PID plus process start time prevents counter reuse when group membership changes. */
  cpuByProcess: Record<string, number>;
  pids: number[];
}

/** RSS and CPU time of the live processes in process group `pgid` (started at or after `since`). */
export function readProcessGroup(pgid: number, since: number, proc = "/proc"): ProcReading {
  const page = 4096;
  let rssBytes = 0;
  let cpuTicks = 0;
  const cpuByProcess: Record<string, number> = {};
  const pids: number[] = [];
  let names: string[] = [];
  try {
    names = readdirSync(proc);
  } catch {}
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    const stat = read(join(proc, name, "stat"));
    if (!stat) continue;
    const f = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    if (Number(f[2]) !== pgid || f[0] === "Z" || Number(f[19]) < since) continue;
    pids.push(Number(name));
    const ticks = Number(f[11]) + Number(f[12]);
    const started = Number(f[19]);
    if (Number.isFinite(ticks) && ticks >= 0 && Number.isFinite(started) && started >= since) {
      cpuByProcess[`${name}:${started}`] = ticks;
      cpuTicks += ticks;
    }
    rssBytes += (Number(f[21]) || 0) * page;
  }
  return { rssBytes, cpuTicks, cpuByProcess, pids };
}

export type GpuApps = Map<number, Map<string, number | null>>;

/** Unknown memory remains unknown; malformed rows invalidate the reading. */
export function parseGpuApps(csv: string): GpuApps | null {
  const out: GpuApps = new Map();
  for (const line of csv.split("\n")) {
    if (!line.trim()) continue;
    const fields = line.split(",").map((s) => s.trim());
    const [rawPid, uuid, rawMem] = fields;
    const pid = Number(rawPid);
    if (fields.length !== 3 || !Number.isSafeInteger(pid) || pid <= 0 || !uuid?.startsWith("GPU-"))
      return null;
    const mem = rawMem ? Number(rawMem) : Number.NaN;
    const cards = out.get(pid) ?? new Map<string, number | null>();
    if (cards.has(uuid)) return null;
    cards.set(uuid, Number.isFinite(mem) && mem >= 0 ? mem : null);
    out.set(pid, cards);
  }
  return out;
}

/** Sum our unique processes on each card before taking the busiest card. */
export function gpuMemory(
  apps: GpuApps,
  pids: number[],
): { total: number; perCard: number } | null {
  if (pids.length === 0) return null;
  const cards = new Map<string, number>();
  for (const pid of new Set(pids)) {
    for (const [uuid, mem] of apps.get(pid) ?? []) {
      if (mem === null) return null;
      cards.set(uuid, (cards.get(uuid) ?? 0) + mem);
    }
  }
  return {
    total: [...cards.values()].reduce((a, b) => a + b, 0) / 1024,
    perCard: Math.max(0, ...cards.values()) / 1024,
  };
}

let gpuCache: { at: number; apps: Promise<GpuApps | null> } | null = null;

function gpuApps(): Promise<GpuApps | null> {
  if (!gpuCache || Date.now() - gpuCache.at > 2000)
    gpuCache = {
      at: Date.now(),
      apps: exec("nvidia-smi", [
        "--query-compute-apps=pid,gpu_uuid,used_memory",
        "--format=csv,noheader,nounits",
      ]).then((r) => (r.code === 0 ? parseGpuApps(r.stdout) : null)),
    };
  return gpuCache.apps;
}

/** What a run consists of at one sampling moment. */
export interface Targets {
  /** cgroup directories of its containers. */
  cgroups: string[];
  /** Its host process group (process runs). */
  group: { pgid: number; since: number } | null;
  gpus: boolean;
  io?: boolean;
}

export type RunReading = {
  atMs: number;
  cpus?: number;
  memGiB: number;
  gpuMemGiB?: number;
  readBytes?: number;
  writeBytes?: number;
};

type IoCounters = Map<string, { readBytes: number; writeBytes: number }>;

function addIo(counters: IoCounters, key: string, r?: string, w?: string) {
  const readBytes = Number(r);
  const writeBytes = Number(w);
  if (Number.isSafeInteger(readBytes) && Number.isSafeInteger(writeBytes))
    counters.set(key, { readBytes, writeBytes });
}

/** One read serves per-device interval deltas and complete container totals. */
function readCgroupIo(dir: string, counters: IoCounters): boolean {
  if (dir === CGROUP_ROOT) return false;
  const text = read(join(dir, "io.stat"))?.trim();
  if (!text) return false;
  const rows: IoCounters = new Map();
  for (const row of text.split("\n")) {
    const [device, ...fields] = row.trim().split(/\s+/);
    if (!device || !/^\d+:\d+$/.test(device) || rows.has(device)) return false;
    const counter = (name: string) => {
      const values = fields.filter((part) => part.startsWith(name));
      const value = values[0]?.slice(name.length);
      return values.length === 1 && value && /^\d+$/.test(value) ? value : undefined;
    };
    addIo(rows, device, counter("rbytes="), counter("wbytes="));
    if (!rows.has(device)) return false;
  }
  for (const [device, value] of rows) counters.set(`cgroup:${dir}:${device}`, value);
  return true;
}

/** Deltas only for devices or live processes observed on both sides of the interval. */
function ioDelta(before: IoCounters, after: IoCounters) {
  let readBytes = 0;
  let writeBytes = 0;
  let measured = false;
  for (const [id, io] of after) {
    const prev = before.get(id);
    if (!prev || io.readBytes < prev.readBytes || io.writeBytes < prev.writeBytes) continue;
    readBytes += io.readBytes - prev.readBytes;
    writeBytes += io.writeBytes - prev.writeBytes;
    measured = true;
  }
  return measured ? { readBytes, writeBytes } : undefined;
}

/** Peaks and means of one run. */
export class UsageMeter {
  usage: RunUsage;
  /** Readings that found anything of the run (it may end before the first one). */
  readings = 0;
  private lastCpu: { at: number; counters: Map<string, number> } | null = null;
  private lastIo?: { at: number; counters: IoCounters };
  private currentCpu: { at: number; cpus: number } | null = null;
  private cpuSum = 0;
  private readonly oomSeen = new Map<string, number>();

  private readonly readGpuApps: () => Promise<GpuApps | null>;

  constructor(prev: RunUsage | null, readGpuApps = gpuApps) {
    this.readGpuApps = readGpuApps;
    this.usage = prev
      ? { ...prev }
      : {
          samples: 0,
          memorySamples: 0,
          gpuSamples: 0,
          peakMemGB: 0,
          peakCpus: 0,
          meanCpus: 0,
          peakGpuMemGB: null,
          peakGpuMemPerCardGB: null,
          oomKills: 0,
          oomKilled: false,
        };
    this.cpuSum = this.usage.meanCpus * this.usage.samples;
  }

  /** A recent lower bound, independent of persisted peaks and means. */
  currentCpus(now = Date.now()): number | null {
    const reading = this.currentCpu;
    return reading && now >= reading.at && now - reading.at <= CPU_SAMPLE_MAX_MS
      ? reading.cpus
      : null;
  }

  private sampleCpu(counters: Map<string, number>, now: number): number | undefined {
    const last = this.lastCpu;
    if (last && now > last.at && now - last.at < 1000 && counters.size) return;
    this.lastCpu = { at: now, counters };
    this.currentCpu = null;
    if (!last || now <= last.at) return;
    let seconds = 0;
    let measured = false;
    for (const [id, counter] of counters) {
      const before = last.counters.get(id);
      if (before === undefined || counter < before) continue;
      measured = true;
      seconds += counter - before;
    }
    if (!measured) return;
    const cpus = seconds / ((now - last.at) / 1000);
    if (now - last.at <= CPU_SAMPLE_MAX_MS) this.currentCpu = { at: now, cpus };
    this.usage.peakCpus = round2(Math.max(this.usage.peakCpus, cpus));
    this.cpuSum += cpus;
    this.usage.samples += 1;
    this.usage.meanCpus = round2(this.cpuSum / this.usage.samples);
    return cpus;
  }

  async sample(
    t: Targets,
    now = Date.now(),
    ticksPerSec = 100,
    proc = "/proc",
  ): Promise<RunReading | undefined> {
    let mem = 0;
    let peak = 0;
    const counters = new Map<string, number>();
    const io: IoCounters = new Map();
    const dirs = [...new Set(t.cgroups.map((dir) => resolve(dir)))];
    const roots = cgroupRoots(dirs);
    const pids: number[] = [];
    let completeIo = !t.group && roots.length > 0;
    let found = 0;
    for (const dir of dirs) {
      const r = readCgroup(dir);
      if (!r) {
        if (roots.includes(dir)) completeIo = false;
        continue;
      }
      found += 1;
      pids.push(...r.pids);
      if (!roots.includes(dir)) continue;
      if ((!t.group || t.io !== false) && !readCgroupIo(dir, io)) completeIo = false;
      mem += r.memBytes;
      peak += r.peakBytes;
      if (r.cpuUsec !== null) counters.set(`cgroup:${dir}`, r.cpuUsec / 1e6);
      // Counters are per container since its start; containers that are gone keep their last count.
      this.oomSeen.set(dir, Math.max(this.oomSeen.get(dir) ?? 0, r.oomKills));
    }
    // After a daemon restart the same counters are read again: never add them twice.
    const kills = [...this.oomSeen.values()].reduce((a, b) => a + b, 0);
    this.usage.oomKills = Math.max(this.usage.oomKills, kills);
    if (t.group) {
      const g = readProcessGroup(t.group.pgid, t.group.since, proc);
      mem += g.rssBytes;
      peak += g.rssBytes;
      for (const [id, ticks] of Object.entries(g.cpuByProcess)) {
        const pid = Number(id.split(":")[0]);
        const dir = roots.length ? cgroupOf(pid, CGROUP_ROOT, proc) : null;
        // Cgroup counters include descendants. Unknown membership cannot safely add another credit.
        if (
          roots.length &&
          (!dir || roots.some((root) => dir === root || dir.startsWith(`${root}${sep}`)))
        )
          continue;
        if (ticksPerSec > 0 && Number.isFinite(ticksPerSec))
          counters.set(`process:${id}`, ticks / ticksPerSec);
        if (t.io === false) continue;
        const text = read(join(proc, String(pid), "io"));
        if (text)
          addIo(
            io,
            `process:${id}`,
            /^read_bytes:[ \t]+(\d+)$/m.exec(text)?.[1],
            /^write_bytes:[ \t]+(\d+)$/m.exec(text)?.[1],
          );
      }
      pids.push(...g.pids);
      found += g.pids.length;
    }
    const cpus = this.sampleCpu(counters, now);
    const previous = this.lastIo;
    this.lastIo = t.io === false ? undefined : { at: now, counters: io };
    if (found === 0) return;
    const point: RunReading = { atMs: now, memGiB: mem / GIB };
    if (cpus !== undefined) point.cpus = cpus;
    if (previous && now > previous.at) Object.assign(point, ioDelta(previous.counters, io));
    this.readings += 1;
    const u = this.usage;
    if (u.memorySamples !== undefined) u.memorySamples += 1;
    u.peakMemGB = round3(Math.max(u.peakMemGB, peak / GIB, mem / GIB));
    // Never add cumulative counters across ticks or daemon restarts. A disappearing
    // container can only leave a lower bound on this Run's I/O.
    if (completeIo) {
      let readBytes = 0;
      let writeBytes = 0;
      for (const device of io.values()) {
        readBytes += device.readBytes;
        writeBytes += device.writeBytes;
      }
      if (Number.isSafeInteger(readBytes) && Number.isSafeInteger(writeBytes)) {
        u.ioSamples = (u.ioSamples ?? 0) + 1;
        u.ioReadBytes = Math.max(u.ioReadBytes ?? 0, readBytes);
        u.ioWriteBytes = Math.max(u.ioWriteBytes ?? 0, writeBytes);
      }
    }
    if (t.gpus) {
      const apps = await this.readGpuApps();
      const memory = apps ? gpuMemory(apps, pids) : null;
      if (memory) {
        point.gpuMemGiB = memory.total;
        if (u.gpuSamples !== undefined) u.gpuSamples += 1;
        u.peakGpuMemGB = round3(Math.max(u.peakGpuMemGB ?? 0, memory.total));
        u.peakGpuMemPerCardGB = round3(Math.max(u.peakGpuMemPerCardGB ?? 0, memory.perCard));
      }
    }
    return point;
  }
}

/**
 * Samples a run until stopped. `targets` is re-read every time (containers come and go in process
 * runs); a failing read only skips that sample.
 */
export class UsageSampler {
  readonly meter: UsageMeter;
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;
  private readonly targets: () => Promise<Targets>;
  private cgroups: string[] = [];
  private readonly onSample: (u: RunUsage, reading?: RunReading) => void;

  constructor(
    prev: RunUsage | null,
    targets: () => Promise<Targets>,
    onSample: (u: RunUsage, reading?: RunReading) => void,
    everyMs: number,
  ) {
    this.meter = new UsageMeter(prev);
    this.targets = targets;
    this.onSample = onSample;
    this.timer = setInterval(() => void this.tick(), everyMs);
    this.timer.unref();
    void this.tick();
  }

  /** A fresh lower bound for admission, using this Run's existing container targets. */
  residentMemoryGB(): number | null {
    return residentMemoryGB(this.cgroups);
  }

  /** Take a sample now (unless one is in progress); resolves when it is done. */
  tick(): Promise<void> {
    this.running ??= (async () => {
      try {
        const targets = await this.targets();
        this.cgroups = targets.cgroups;
        const reading = await this.meter.sample(targets);
        this.onSample(this.meter.usage, reading);
      } catch {
      } finally {
        this.running = null;
      }
    })();
    return this.running;
  }

  /** One last sample (short runs may end between ticks), then stop. */
  async stop(): Promise<RunUsage> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.tick();
    return this.meter.usage;
  }

  /** Stop without sampling (daemon shutdown). */
  halt(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
