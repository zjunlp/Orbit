// Explicit records only; notification rendering is checked without sending messages.
import { expect, it } from "vitest";
import { classify } from "../src/bench/classify.ts";
import { formatUsage } from "../src/cli/format.ts";
import { Run, RunUsage } from "../src/contracts/index.ts";
import { resourceReadings } from "../src/contracts/metrics.ts";
import { runCard } from "../src/notify/feishu.ts";

const usage = RunUsage.parse({
  samples: 0,
  memorySamples: 0,
  gpuSamples: 0,
  peakMemGB: 0,
  peakCpus: 0,
  meanCpus: 0,
  peakGpuMemGB: null,
  peakGpuMemPerCardGB: null,
});
const run = Run.parse({
  id: "resource-display",
  state: "failed",
  cleanup: "done",
  node: "fixture",
  spec: { image: "fixture", command: ["true"], resources: { cpus: 1, memGB: 2, gpus: 0 } },
  reason: "out of memory (limit 2 GB)",
  exitCode: 137,
  image: null,
  containerId: null,
  lease: null,
  code: null,
  note: "",
  createdAt: "2026-12-02T00:00:00Z",
  startedAt: "2026-12-02T00:00:00Z",
  endedAt: "2026-12-02T00:00:01Z",
  usage,
});

it("keeps initialized readings unknown while preserving memory-failure evidence", () => {
  const failed = Run.parse({ ...run, usage: { ...usage, oomKilled: true, oomKills: 1 } });
  const text = formatUsage(failed);
  expect(text).toContain("RAM not measured");
  expect(text).toContain("CPU not measured");
  expect(text).toContain("OUT OF MEMORY");
  expect(text).not.toContain("memory 0");
  expect(
    classify(failed, { ...run, id: "verify", state: "succeeded", usage: null }, null).issues,
  ).toContain("ran out of memory (limit 2 GB, peak ? GB)");
  const card = JSON.stringify(runCard(failed, null));
  expect(card).not.toContain("**0 GB**");
  expect(card).not.toContain("**0**");
});

it("distinguishes missing resource readings from first readings and measured zero", () => {
  expect(resourceReadings(null)).toEqual({ memory: false, cpu: false, gpu: false });
  expect(resourceReadings(usage)).toEqual({ memory: false, cpu: false, gpu: false });
  const first = { ...usage, memorySamples: 1, gpuSamples: 1, peakMemGB: 2, peakGpuMemGB: 0 };
  expect(resourceReadings(first)).toEqual({ memory: true, cpu: false, gpu: true });
  expect(formatUsage({ ...run, usage: first })).toContain("CPU not measured");
  expect(formatUsage({ ...run, usage: first })).toContain("GPU memory 0 GiB total peak");
  const idle = { ...first, samples: 1, peakMemGB: 0 };
  expect(resourceReadings(idle)).toEqual({ memory: true, cpu: true, gpu: true });
  expect(formatUsage({ ...run, usage: idle })).not.toContain("not measured");
});

it("keeps legacy positive peaks without inventing CPU intervals or RAM observations", () => {
  const { memorySamples: _memory, gpuSamples: _gpu, ...legacy } = usage;
  expect(resourceReadings(legacy)).toEqual({ memory: false, cpu: false, gpu: false });
  expect(resourceReadings({ ...legacy, peakMemGB: 1, peakGpuMemGB: 0 })).toEqual({
    memory: true,
    cpu: false,
    gpu: true,
  });
  expect(resourceReadings({ ...legacy, samples: 1 })).toEqual({
    memory: true,
    cpu: true,
    gpu: false,
  });
});
