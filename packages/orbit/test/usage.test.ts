// Resource sampling from cgroup v2 files, /proc and nvidia-smi output (fixtures, no live system).
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { RunUsage } from "../src/contracts/index.ts";
import {
  cgroupOf,
  gpuMemory,
  parseGpuApps,
  parseKeyed,
  type RunReading,
  readCgroup,
  readProcessGroup,
  residentMemoryGB,
  UsageMeter,
  UsageSampler,
} from "../src/executor/usage.ts";

const tmp = mkdtempSync(join(tmpdir(), "orbit-usage-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
const put = (file: string, text: string) => {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, text);
};
const GIB = 1024 ** 3;

const validApps = (csv: string) => {
  const result = parseGpuApps(csv);
  if (!result) throw new Error("Invalid synthetic GPU telemetry");
  return result;
};

/** A container cgroup with memory, CPU and OOM counters. */
function cgroup(name: string, cur: number, peak: number, usec: number, kills = 0, pids = "7\n") {
  const d = join(tmp, "cg", name);
  put(join(d, "memory.current"), `${cur}\n`);
  put(join(d, "memory.peak"), `${peak}\n`);
  put(join(d, "cpu.stat"), `usage_usec ${usec}\nuser_usec 1\n`);
  put(join(d, "memory.events"), `low 0\nhigh 0\nmax 2\noom ${kills}\noom_kill ${kills}\n`);
  put(join(d, "cgroup.procs"), pids);
  return d;
}

/** /proc/<pid>/stat with pgrp, start time and rss (pages) at their field positions. */
function procStat(pid: number, pgrp: number, start: number, rss: number, utime = 0, state = "S") {
  const f = Array(40).fill("0");
  f[0] = state;
  f[2] = String(pgrp);
  f[11] = String(utime);
  f[12] = "0";
  f[19] = String(start);
  f[21] = String(rss);
  put(join(tmp, "proc", String(pid), "stat"), `${pid} (py (x)) ${f.join(" ")}\n`);
}

describe("usage sampling", () => {
  it("parses cgroup files, process groups and nvidia-smi", () => {
    expect(parseKeyed("usage_usec 10\nbad\noom_kill 2\n")).toEqual({ usage_usec: 10, oom_kill: 2 });
    put(join(tmp, "p", "42", "cgroup"), "0::/system.slice/docker-abc.scope\n");
    expect(cgroupOf(42, "/sys/fs/cgroup", join(tmp, "p"))).toBe(
      "/sys/fs/cgroup/system.slice/docker-abc.scope",
    );
    expect(cgroupOf(43, "/r", join(tmp, "p"))).toBeNull();
    const d = cgroup("a", 2 * GIB, 3 * GIB, 5e6, 1, "7\n8\n");
    expect(readCgroup(d)).toEqual({
      memBytes: 2 * GIB,
      peakBytes: 3 * GIB,
      cpuUsec: 5e6,
      oomKills: 1,
      pids: [7, 8],
    });
    expect(readCgroup(join(tmp, "missing"))).toBeNull();
    procStat(100, 100, 500, 1000, 50);
    procStat(101, 100, 600, 3000, 20);
    procStat(102, 100, 400, 9999); // started before the leader: a reused group id, not ours
    procStat(103, 999, 600, 9999);
    procStat(104, 100, 600, 9999, 0, "Z");
    expect(readProcessGroup(100, 500, join(tmp, "proc"))).toEqual({
      rssBytes: 4000 * 4096,
      cpuTicks: 70,
      cpuByProcess: { "100:500": 50, "101:600": 20 },
      pids: [100, 101],
    });
    expect(gpuMemory(validApps("7, GPU-a, 1320\n8, GPU-a, 100\n7, GPU-b, 10\n"), [7, 8])).toEqual({
      total: 1430 / 1024,
      perCard: 1420 / 1024,
    });
  });

  it("does not count malformed memory counters as successful zero readings", async () => {
    const d = cgroup("invalid-memory", 0, 0, 0);
    const meter = new UsageMeter(null);
    const targets = { cgroups: [d], group: null, gpus: false };
    for (const text of ["", " ", "invalid", "Infinity", "-1"]) {
      put(join(d, "memory.current"), text);
      expect(readCgroup(d)).toBeNull();
      await meter.sample(targets, 0);
    }
    expect(meter.usage.memorySamples).toBe(0);
    put(join(d, "memory.current"), "0\n");
    await meter.sample(targets, 0);
    expect(meter.usage).toMatchObject({ memorySamples: 1, peakMemGB: 0, samples: 0 });
  });

  it("keeps peaks, CPU rate from deltas and OOM kills without double counting", async () => {
    const d = cgroup("b", 1 * GIB, 1 * GIB, 0);
    const m = new UsageMeter(null);
    const t = { cgroups: [d], group: null, gpus: false };
    await m.sample(t, 0);
    expect(m.usage).toMatchObject({ samples: 0, memorySamples: 1, gpuSamples: 0, peakMemGB: 1 });
    expect(m.readings).toBe(1);
    const gone = new UsageMeter(null);
    expect(
      await gone.sample({ cgroups: [join(tmp, "removed")], group: null, gpus: false }, 0),
    ).toBeUndefined();
    expect(gone.readings).toBe(0);
    expect(gone.usage).toMatchObject({ memorySamples: 0, gpuSamples: 0 });
    cgroup("b", 0.5 * GIB, 6 * GIB, 4e6, 1);
    await m.sample(t, 2000);
    expect(m.usage).toMatchObject({
      samples: 1,
      peakMemGB: 6,
      peakCpus: 2,
      meanCpus: 2,
      oomKills: 1,
    });
    cgroup("b", 0.5 * GIB, 6 * GIB, 5e6, 1);
    await m.sample(t, 4000);
    expect(m.usage).toMatchObject({ samples: 2, peakCpus: 2, meanCpus: 1.25, oomKills: 1 });
    // After a daemon restart the same counters are read again by a meter seeded with the old usage.
    const again = new UsageMeter(m.usage);
    await again.sample(t, 10_000);
    expect(again.usage).toMatchObject({ oomKills: 1, samples: 2, memorySamples: 4, peakMemGB: 6 });
    const { memorySamples: _memory, gpuSamples: _gpu, ...legacy } = m.usage;
    const old = new UsageMeter(legacy);
    await old.sample(t, 10_000);
    expect(old.usage.memorySamples).toBeUndefined();
    expect(old.usage.gpuSamples).toBeUndefined();
  });
});

describe("interval readings", () => {
  it("returns current counters without reusing historical peaks or nested device I/O", async () => {
    const d = cgroup("io", GIB, 4 * GIB, 0);
    const nested = cgroup("io/child", GIB, GIB, 0);
    const targets = { cgroups: [d, nested, d], group: null, gpus: false };
    const meter = new UsageMeter(null);
    const disk = (r: number, w: number) => `8:0 rbytes=${r} wbytes=${w} rios=1 wios=1\n`;
    put(join(d, "io.stat"), `${disk(100, 50)}8:16 wbytes=5 rbytes=10\n`);
    put(join(nested, "io.stat"), disk(100, 50));
    expect(await meter.sample(targets, 0)).toEqual({ atMs: 0, memGiB: 1 });
    cgroup("io", GIB / 2, 4 * GIB, 5e6);
    put(join(nested, "io.stat"), disk(200, 120));
    put(
      join(d, "io.stat"),
      `${disk(200, 120)}8:16 rbytes=25 wbytes=6\n8:32 rbytes=999 wbytes=999\n`,
    );
    expect(await meter.sample(targets, 10_000)).toEqual({
      atMs: 10_000,
      memGiB: 0.5,
      cpus: 0.5,
      readBytes: 115,
      writeBytes: 71,
    });
    expect(meter.usage.peakMemGB).toBe(4);
    expect(await meter.sample(targets, 10_001)).toEqual({
      atMs: 10_001,
      memGiB: 0.5,
      readBytes: 0,
      writeBytes: 0,
    });
    const resumed = new UsageMeter(meter.usage);
    expect(await resumed.sample(targets, 20_000)).toEqual({ atMs: 20_000, memGiB: 0.5 });
  });

  it("discards missing, malformed and reset I/O counters until a new interval completes", async () => {
    const dir = cgroup("io-reset", 0, 0, 0);
    const meter = new UsageMeter(null);
    const targets = { cgroups: [dir], group: null, gpus: false };
    let at = 0;
    for (const value of [
      "",
      "rbytes=100 wbytes=100",
      "rbytes=2 wbytes=4",
      "rbytes=9",
      "rbytes=20 wbytes=1",
      "rbytes=21x wbytes=5",
      "rbytes=22 wbytes=7",
    ]) {
      put(join(dir, "io.stat"), `8:0 ${value}\n`);
      at += 10_000;
      const point = await meter.sample(targets, at);
      expect(point).not.toHaveProperty("readBytes");
      expect(point).not.toHaveProperty("writeBytes");
    }
    put(join(dir, "io.stat"), "8:0 rbytes=25 wbytes=17\n");
    expect(await meter.sample(targets, at + 10_000)).toMatchObject({
      readBytes: 3,
      writeBytes: 10,
    });
  });

  it("uses process storage bytes and ignores other groups and reused process IDs", async () => {
    const proc = join(tmp, "proc");
    const meter = new UsageMeter(null);
    const targets = { cgroups: [], group: { pgid: 700, since: 1000 }, gpus: false };
    function processIo(pid: number, pgid: number, start: number, n: number) {
      procStat(pid, pgid, start, 1);
      put(
        join(proc, String(pid), "io"),
        `rchar: 1400\nread_bytes: ${n}\nwrite_bytes: ${n * 2}\ncancelled_write_bytes: 17\n`,
      );
    }
    processIo(700, 700, 1000, 10);
    processIo(701, 701, 1000, 5);
    await meter.sample(targets, 0, 100, proc);
    processIo(700, 700, 1000, 20);
    processIo(701, 701, 1000, 55);
    expect(await meter.sample(targets, 10_000, 100, proc)).toMatchObject({
      readBytes: 10,
      writeBytes: 20,
    });
    processIo(700, 700, 2000, 99);
    expect(await meter.sample(targets, 20_000, 100, proc)).not.toHaveProperty("readBytes");
  });
});

describe("cgroup block I/O", () => {
  it("counts distinct roots and devices once across samples, resets and restarts", async () => {
    const first = cgroup("io", 1, 1, 0);
    const child = cgroup("io/child", 1, 1, 0);
    const second = cgroup("io-service", 1, 1, 0);
    put(join(first, "io.stat"), "8:1 rbytes=100 wbytes=80 rios=3\n8:2 wbytes=20 rbytes=60\n");
    put(join(child, "io.stat"), "8:1 rbytes=99 wbytes=11");
    put(join(second, "io.stat"), "8:1 rbytes=40 wbytes=20");
    const targets = { cgroups: [first, child, first, second], group: null, gpus: false };
    const meter = new UsageMeter(null);
    await meter.sample(targets, 0);
    expect(meter.usage).toMatchObject({ ioSamples: 1, ioReadBytes: 200, ioWriteBytes: 120 });
    const resumed = new UsageMeter(RunUsage.parse(meter.usage));
    await resumed.sample(targets, 5000);
    expect(resumed.usage).toMatchObject({ ioSamples: 2, ioReadBytes: 200, ioWriteBytes: 120 });
    put(join(first, "io.stat"), "8:1 rbytes=0 wbytes=240");
    await resumed.sample(targets, 10000);
    expect(resumed.usage).toMatchObject({ ioSamples: 3, ioReadBytes: 200, ioWriteBytes: 260 });
    rmSync(second, { recursive: true });
    await resumed.sample(targets, 15000);
    expect(resumed.usage).toMatchObject({ ioSamples: 3, ioReadBytes: 200, ioWriteBytes: 260 });
  });

  it("omits missing, partial, malformed and process-group I/O without losing other telemetry", async () => {
    const dir = cgroup("io-incomplete", 1, 1, 0);
    const other = cgroup("io-missing", 1, 1, 0);
    const targets = { cgroups: [dir], group: null, gpus: false };
    const meter = new UsageMeter(null);
    for (const text of [
      "",
      "8:0 wbytes=68",
      "8:0 wbytes=-2 rbytes=42",
      "8:0 wbytes=22 rbytes=33 rbytes=42",
      "8:0 wbytes=22 rbytes=9007199254740992",
      "8:0 wbytes=12 rbytes=42\n8:0 wbytes=12 rbytes=42",
    ]) {
      put(join(dir, "io.stat"), text);
      await meter.sample(targets, 0);
    }
    put(join(dir, "io.stat"), "8:0 wbytes=0 rbytes=0");
    await meter.sample({ ...targets, cgroups: [dir, other] }, 0);
    await meter.sample({ ...targets, group: { pgid: 800, since: 1 } }, 0, 100, join(tmp, "proc"));
    expect(meter.usage.memorySamples).toBeGreaterThan(0);
    expect(meter.usage.ioSamples).toBeUndefined();
    expect(meter.usage.ioWriteBytes).toBeUndefined();
    expect(meter.usage.ioReadBytes).toBeUndefined();
    await meter.sample(targets, 1000);
    expect(meter.usage).toMatchObject({ ioSamples: 1, ioReadBytes: 0, ioWriteBytes: 0 });
  });
});

describe("per-card GPU measurement", () => {
  it("sums unique Run processes on each card and excludes unrelated processes", () => {
    const apps = validApps("7, GPU-a, 4096\n7, GPU-b, 6144\n8, GPU-a, 3072\n9, GPU-a, 9999\n");
    expect(gpuMemory(apps, [7, 8, 7])).toEqual({ total: 13, perCard: 7 });
    expect(gpuMemory(apps, [])).toBeNull();
    expect(gpuMemory(validApps(""), [7])).toEqual({ total: 0, perCard: 0 });
  });

  it("keeps unknown telemetry distinct from zero and rejects malformed/duplicate rows", () => {
    for (const memory of ["[N/A]", "", "Infinity", "-1"]) {
      const apps = validApps(`7, GPU-a, ${memory}\n8, GPU-b, 1024`);
      expect(gpuMemory(apps, [7, 8])).toBeNull();
      expect(gpuMemory(apps, [8])).toEqual({ total: 1, perCard: 1 });
    }
    for (const csv of [
      "bad",
      "0, GPU-a, 10",
      "7, unknown, 10",
      "7, GPU-a, 10, extra",
      "7, GPU-a, 10\n7, GPU-a, 20",
    ])
      expect(parseGpuApps(csv)).toBeNull();
  });

  it("retains independent total/card peaks through restart and failed reads", async () => {
    const d = cgroup("gpu", GIB, GIB, 0, 0, "7\n8\n");
    let csv = "7, GPU-a, 4096\n7, GPU-b, 5120\n8, GPU-a, 3072";
    const read = async () => parseGpuApps(csv);
    const t = { cgroups: [d], group: null, gpus: true };
    const meter = new UsageMeter(null, read);
    await meter.sample(t, 0);
    expect(meter.usage).toMatchObject({
      samples: 0,
      memorySamples: 1,
      gpuSamples: 1,
      peakGpuMemGB: 12,
      peakGpuMemPerCardGB: 7,
    });
    csv = "7, GPU-b, 8192";
    expect(await meter.sample(t, 2000)).toMatchObject({ gpuMemGiB: 8 });
    expect(meter.usage).toMatchObject({ peakGpuMemGB: 12, peakGpuMemPerCardGB: 8 });
    const restored = new UsageMeter(meter.usage, read);
    csv = "7, GPU-b, [N/A]";
    expect(await restored.sample(t, 4000)).not.toHaveProperty("gpuMemGiB");
    expect(restored.usage).toMatchObject({
      memorySamples: 3,
      gpuSamples: 2,
      peakGpuMemGB: 12,
      peakGpuMemPerCardGB: 8,
    });
    const unknown = new UsageMeter(null, read);
    await unknown.sample(t, 4000);
    expect(unknown.usage).toMatchObject({
      memorySamples: 1,
      gpuSamples: 0,
      peakGpuMemGB: null,
      peakGpuMemPerCardGB: null,
    });
  });
});

it("credits current anonymous memory rather than peaks or reclaimable filesystem cache", () => {
  const root = cgroup("resident", 2 * GIB, 9 * GIB, 0);
  put(join(root, "memory.stat"), `anon ${GIB}\nfile ${GIB}\n`);
  expect(residentMemoryGB([root, root])).toBe(1);
  const child = cgroup("resident/child", GIB, GIB, 0);
  put(join(child, "memory.stat"), `anon ${GIB}\n`);
  expect(residentMemoryGB([root, child])).toBe(1);
  put(join(root, "memory.stat"), `anon 0\nfile ${2 * GIB}\n`);
  expect(residentMemoryGB([root])).toBe(0);
  put(join(root, "memory.stat"), "anon -1\n");
  expect(residentMemoryGB([root])).toBeNull();
  put(join(root, "memory.stat"), `anon ${3 * GIB}\n`);
  expect(residentMemoryGB([root])).toBe(2);
  expect(residentMemoryGB([join(tmp, "unreadable")])).toBeNull();
});

it("reuses sampler target discovery while reading current admission memory without GPU calls", async () => {
  const dir = cgroup("fresh-resident", 2 * GIB, 9 * GIB, 0);
  put(join(dir, "memory.stat"), `anon ${GIB}\n`);
  let discoveries = 0;
  const points: RunReading[] = [];
  const sampler = new UsageSampler(
    null,
    async () => {
      discoveries++;
      return { cgroups: [dir], group: null, gpus: false };
    },
    (_, point) => {
      if (point) points.push(point);
    },
    60_000,
  );
  try {
    await sampler.tick();
    expect(points).toEqual([{ atMs: expect.any(Number), memGiB: 2 }]);
    const before = discoveries;
    expect(sampler.residentMemoryGB()).toBe(1);
    put(join(dir, "memory.stat"), `anon ${GIB / 2}\n`);
    expect(sampler.residentMemoryGB()).toBe(0.5);
    expect(discoveries).toBe(before);
    expect(sampler.meter.usage.peakMemGB).toBe(9);
  } finally {
    sampler.halt();
  }
});

it("uses recent CPU deltas while idle warm containers retain historical peaks", async () => {
  const dir = cgroup("cpu-warm", 0, 0, 0);
  const targets = { cgroups: [dir], group: null, gpus: false };
  const meter = new UsageMeter(null);
  await meter.sample(targets, 0);
  expect(meter.currentCpus(0)).toBeNull();
  cgroup("cpu-warm", 0, 0, 4e6);
  await meter.sample(targets, 2000);
  expect(meter.currentCpus(2000)).toBe(2);
  expect(meter.currentCpus(17001)).toBeNull();
  expect(meter.currentCpus(1999)).toBeNull();
  await meter.sample(targets, 4000);
  expect(meter.currentCpus(4000)).toBe(0);
  expect(meter.usage.peakCpus).toBe(2);
  const resumed = new UsageMeter(meter.usage);
  await resumed.sample(targets, 6000);
  expect(resumed.currentCpus(6000)).toBeNull();
  await meter.sample({ ...targets, cgroups: [] }, 6000);
  expect(meter.currentCpus(6000)).toBeNull();
  await meter.sample(targets, 8000);
  expect(meter.currentCpus(8000)).toBeNull();
  await meter.sample(targets, 24_000);
  expect(meter.currentCpus(24_000)).toBeNull();
});

it("does not turn new, nested, missing or reset cgroup counters into CPU credit", async () => {
  const a = cgroup("cpu-sources", 0, 0, 0);
  const child = cgroup("cpu-sources/child", 0, 0, 0);
  const b = cgroup("cpu-added", 0, 0, 900e6);
  const meter = new UsageMeter(null);
  const targets = { cgroups: [a, a, child], group: null, gpus: false };
  await meter.sample(targets, 0);
  cgroup("cpu-sources", 0, 0, 2e6);
  cgroup("cpu-sources/child", 0, 0, 2e6);
  await meter.sample({ ...targets, cgroups: [...targets.cgroups, b] }, 2000);
  expect(meter.currentCpus(2000)).toBe(1);
  expect(meter.usage.peakCpus).toBe(1);
  cgroup("cpu-sources", 0, 0, 0);
  await meter.sample(targets, 4000);
  expect(meter.currentCpus(4000)).toBeNull();
  for (const value of ["", "usage_usec -1", "usage_usec NaN", "usage_usec Infinity"]) {
    put(join(a, "cpu.stat"), value);
    expect(readCgroup(a)?.cpuUsec).toBeNull();
    await meter.sample(targets, 6000);
    expect(meter.currentCpus(6000)).toBeNull();
  }
  cgroup("cpu-sources", 0, 0, 900e6);
  await meter.sample(targets, 8000);
  expect(meter.currentCpus(8000)).toBeNull();
  cgroup("cpu-sources", 0, 0, 902e6);
  await meter.sample(targets, 10_000);
  expect(meter.currentCpus(10_000)).toBe(1);
});

it("follows process identities rather than changing group CPU totals", async () => {
  const proc = join(tmp, "proc");
  const targets = { cgroups: [], group: { pgid: 500, since: 1000 }, gpus: false };
  const meter = new UsageMeter(null);
  procStat(500, 500, 1000, 1, 100);
  await meter.sample(targets, 0, 100, proc);
  procStat(500, 500, 1000, 1, 300);
  procStat(501, 500, 1001, 1, 90_000);
  await meter.sample(targets, 2000, 100, proc);
  expect(meter.currentCpus(2000)).toBe(1);
  procStat(500, 500, 1000, 1, 500);
  procStat(501, 500, 1002, 1, 99_000);
  await meter.sample(targets, 4000, 100, proc);
  expect(meter.currentCpus(4000)).toBe(1);
  rmSync(join(proc, "501"), { recursive: true });
  procStat(500, 500, 1000, 1, 700);
  await meter.sample(targets, 6000, 100, proc);
  expect(meter.currentCpus(6000)).toBe(1);
  expect(meter.usage.peakCpus).toBe(1);
});

it("does not add process CPU with unknown cgroup membership to container CPU", async () => {
  const dir = cgroup("cpu-overlap", 0, 0, 0);
  const targets = { cgroups: [dir], group: { pgid: 600, since: 1000 }, gpus: false };
  const meter = new UsageMeter(null);
  procStat(600, 600, 1000, 1, 0);
  await meter.sample(targets, 0, 100, join(tmp, "proc"));
  procStat(600, 600, 1000, 1, 200);
  cgroup("cpu-overlap", 0, 0, 2e6);
  await meter.sample(targets, 2000, 100, join(tmp, "proc"));
  expect(meter.currentCpus(2000)).toBe(1);
});

it("retains nested cgroup GPU process identities while deduplicating CPU and RAM", async () => {
  const parent = cgroup("cpu-gpu-tree", GIB, GIB, 0, 0, "7\n");
  const child = cgroup("cpu-gpu-tree/child", GIB, GIB, 0, 0, "8\n");
  const meter = new UsageMeter(null, async () => validApps("7, GPU-a, 1024\n8, GPU-a, 2048"));
  const targets = { cgroups: [parent, child, child], group: null, gpus: true };
  await meter.sample(targets, 0);
  cgroup("cpu-gpu-tree", GIB, GIB, 2e6, 0, "7\n");
  cgroup("cpu-gpu-tree/child", GIB, GIB, 2e6, 0, "8\n");
  await meter.sample(targets, 2000);
  expect(meter.currentCpus(2000)).toBe(1);
  expect(meter.usage).toMatchObject({ peakMemGB: 1, peakGpuMemGB: 3, peakGpuMemPerCardGB: 3 });
});
