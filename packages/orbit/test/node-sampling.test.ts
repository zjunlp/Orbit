// Synthetic /proc and nvidia-smi inputs, real bounded gateway reads.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { exec } from "../src/lib/exec.ts";
import { readPressure } from "../src/resources/pressure.ts";
import { createNodeSampler } from "../src/resources/sampling.ts";

vi.mock("node:fs/promises", async (original) => ({
  ...(await original<typeof import("node:fs/promises")>()),
  readFile: vi.fn(),
}));
vi.mock("../src/lib/exec.ts", () => ({ exec: vi.fn() }));

afterEach(() => vi.resetAllMocks());

it("returns interval CPU and whole disk changes only for continuous measurements", async () => {
  const files = new Map([
    ["/proc/stat", "cpu 10 1 3 80 6\n"],
    ["/proc/meminfo", "MemTotal: 8388608 kB\nMemAvailable: 2097152 kB\n"],
    ["/proc/pressure/io", "some avg10=3.50 avg60=1.50"],
    ["/proc/diskstats", "8 0 sda 1 0 20 0 0 0 30 0\n259 0 nvme0n1 1 0 10 0 0 0 50 0"],
  ]);
  vi.mocked(readFile).mockImplementation(async (path) => {
    const data = files.get(String(path));
    if (data === undefined) throw Error("missing");
    return data;
  });
  const sampler = createNodeSampler(null);
  const base = { memUsedGiB: 6, memAvailableGiB: 2, ioPct: 3.5 };
  expect(await sampler.host()).toEqual(base);
  files.set("/proc/stat", "cpu 15 1 3 85 16");
  files.set(
    "/proc/diskstats",
    [
      "8 0 sda 1 0 23 0 0 0 35 0",
      "259 0 nvme0n1 1 0 11 0 0 0 53 0",
      ...["sda1", "nvme0n1p1", "loop1", "dm-0", "md0"].map((n) => `8 1 ${n} 1 0 200 0 0 0 100 0`),
    ].join("\n"),
  );
  expect(await sampler.host()).toEqual({ ...base, cpuPct: 25, readBytes: 2048, writeBytes: 4096 });
  expect(await createNodeSampler(null).host()).toEqual(base);
  files.set("/proc/stat", "cpu 1 0 0 5 0");
  files.set("/proc/diskstats", "8 0 sda 1 0 1 0 0 0 1 0\n259 0 nvme0n1 1 0 100 0 0 0 100 0");
  expect(await sampler.host()).toEqual(base);
  files.set("/proc/diskstats", "8 0 sda 1 0 2 0 0 0 4 0");
  expect(await sampler.host()).toEqual(base);
  files.clear();
  files.set("/proc/meminfo", "MemTotal: 8388608 kB");
  expect(await sampler.host()).toEqual({});
  expect(exec).not.toHaveBeenCalled();
});

it("queries cards once, filters devices, and leaves unreliable signals absent", async () => {
  vi.mocked(exec).mockResolvedValue({
    code: 0,
    stderr: "",
    stdout:
      "0, GPU-a, Example, 10240, 0, 0\n1, GPU-b, Example, 10240, 1024, [N/A]\n2, GPU-c, Example, 10240, [N/A], 100\n3, GPU-d, Example, 10240, 100, 80",
  });
  expect(await createNodeSampler(["0", "GPU-b", "2"]).gpu()).toEqual({
    gpu0MemUsedMiB: 0,
    gpu0UtilPct: 0,
    gpu1MemUsedMiB: 1024,
    gpu2UtilPct: 100,
  });
  expect(exec).toHaveBeenCalledTimes(1);
  expect(vi.mocked(exec).mock.calls[0]?.[1]?.[0]).toMatch(/^--query-gpu=/);
  expect(readFile).not.toHaveBeenCalled();
});

it("keeps inference independent of local GPUs and the adaptive pressure protocol", async () => {
  vi.mocked(exec).mockResolvedValue({ code: 1, stdout: "", stderr: "unavailable" });
  const root = mkdtempSync(join(tmpdir(), "orbit-node-sampling-"));
  try {
    const path = join(root, "gateway");
    const sampler = createNodeSampler(null, path);
    const snapshot = {
      observedAtMs: Date.now(),
      waiting: 0,
      latencyMs: 2.5,
      running: 10,
      kvCachePct: 39.5,
      other: 123,
    };
    writeFileSync(path, JSON.stringify(snapshot));
    expect(await sampler.gpu()).toEqual({
      inferenceWaiting: 0,
      inferenceLatencyMs: 2.5,
      inferenceRunning: 10,
      inferenceKvCachePct: 39.5,
    });
    vi.mocked(readFile).mockRejectedValue(new Error("missing"));
    expect(await readPressure(Date.now(), path)).toEqual({ waiting: 0, latencyMs: 2.5 });
    writeFileSync(path, JSON.stringify({ ...snapshot, running: -3, kvCachePct: 140 }));
    expect(await sampler.gpu()).toEqual({ inferenceWaiting: 0, inferenceLatencyMs: 2.5 });
    writeFileSync(path, JSON.stringify({ ...snapshot, observedAtMs: Date.now() - 31_000 }));
    expect(await sampler.gpu()).toEqual({});
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
