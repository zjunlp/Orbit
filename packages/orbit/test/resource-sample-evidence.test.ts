// Explicit Run records verify evidence handling; no Docker or GPU execution.
import { expect, it } from "vitest";
import { usageRow } from "../src/bench/usage.ts";
import { formatUsageTable, suggestFragment } from "../src/cli/bench-format.ts";
import { BenchUsageRow, Run } from "../src/contracts/index.ts";

const requested = { gpus: 1, cpus: 1, memGB: 4, gpuMemGB: 8, gpuReservationGB: 4, timeoutMin: 5 };
function run(
  id: string,
  samples: number | null,
  peaks: Partial<NonNullable<Run["usage"]>> = {},
): Run {
  return Run.parse({
    id,
    spec: { image: "fixture", command: ["true"], resources: requested, timeoutMin: 5 },
    state: "succeeded",
    node: "fixture",
    cleanup: "done",
    reason: null,
    exitCode: 0,
    image: null,
    containerId: null,
    lease: null,
    code: null,
    note: "",
    createdAt: "2026-12-02T00:00:00Z",
    startedAt: "2026-12-02T00:00:00Z",
    endedAt: "2026-12-02T00:01:00Z",
    usage:
      samples === null
        ? null
        : {
            samples,
            memorySamples: samples,
            gpuSamples: samples,
            peakMemGB: 1,
            peakCpus: 1,
            meanCpus: 0.5,
            peakGpuMemGB: 2,
            peakGpuMemPerCardGB: 2,
            ...peaks,
          },
  });
}

it("does not count unobserved resource records or use their initialized peaks for advice", () => {
  const row = usageRow("zero", requested, [
    run("zero", 0, { peakMemGB: 64, peakCpus: 8, peakGpuMemGB: 20, peakGpuMemPerCardGB: 20 }),
  ]);
  expect(row).toMatchObject({
    totalRuns: 1,
    runs: 0,
    peakMemGB: null,
    peakCpus: null,
    meanCpus: null,
    peakGpuMemGB: null,
    peakGpuMemPerCardGB: null,
    gpuMeasuredRuns: 0,
    suggest: {},
  });
  expect(row.notes).toContain("no measured runs");
  const quiet = usageRow("quiet", requested, [
    run("quiet", 0, { peakGpuMemGB: 0, peakGpuMemPerCardGB: 0 }),
  ]);
  expect(quiet.notes.join(" ")).not.toContain("hardly used");
});

it("preserves confirmed memory failures and their limits when no resource sample was collected", () => {
  const failed = run("oom", 0, { oomKilled: true, oomKills: 1 });
  failed.state = "failed";
  failed.exitCode = 137;
  const row = usageRow("oom", requested, [failed]);
  expect(row).toMatchObject({
    totalRuns: 1,
    runs: 0,
    peakMemGB: null,
    peakCpus: null,
    oomKilled: 1,
    oomKills: 1,
    suggest: { memGB: 8 },
  });
  expect(row.notes.join(" ")).toContain("largest affected main limit 4 GiB");
  expect(row.notes).toContain("no measured runs");
  expect(usageRow("larger", { ...requested, memGB: 8 }, [failed]).suggest).toEqual({});
});

it("keeps main OOM evidence distinct from unattributed service memory kills without samples", () => {
  const service = run("service-oom", 0, { oomKills: 1 });
  service.spec = Run.parse({
    ...service,
    spec: { ...service.spec, services: [{ name: "worker", image: "fixture", cpus: 1, memGB: 1 }] },
  }).spec;
  service.state = "failed";
  service.exitCode = 137;
  const unknown = usageRow("service", requested, [service]);
  expect(unknown).toMatchObject({ runs: 0, oomKills: 1, oomKilled: 0, suggest: {} });
  expect(unknown.notes.join(" ")).toContain("inspect main and service limits");
  if (!service.usage) throw new Error("Missing explicit usage fixture");
  service.usage.oomKilled = true;
  const main = usageRow("main", requested, [service]);
  expect(main.suggest).toEqual({ memGB: 8 });
  expect(main.notes.join(" ")).toContain("main container killed for memory");
});

it("reports sampled and per-card coverage against every included finished attempt", () => {
  const row = usageRow("mixed", requested, [
    run("sampled", 3),
    run("missing", null),
    run("initialized", 0, { peakMemGB: 100, peakGpuMemPerCardGB: 100 }),
  ]);
  expect(row).toMatchObject({
    totalRuns: 3,
    runs: 1,
    memoryMeasuredRuns: 1,
    cpuMeasuredRuns: 1,
    gpuMeasuredRuns: 1,
    peakMemGB: 1,
    peakGpuMemPerCardGB: 2,
    suggest: {},
  });
  const usage = { jobs: ["fixture"], rows: [row] };
  const table = formatUsageTable(usage);
  expect(table).toContain("RUNS sampled/total");
  expect(table).toMatch(/mixed\s+1\/3\s+1\/3\s+1\/3/);
  const fragment = suggestFragment({ ...usage, rows: [{ ...row, suggest: { timeoutMin: 60 } }] });
  expect(fragment.tasks.mixed).toMatchObject({
    evidence: expect.stringContaining("1 sampled of 3 finished run(s)"),
  });
  const { totalRuns: _total, memoryMeasuredRuns: _memory, cpuMeasuredRuns: _cpu, ...legacy } = row;
  expect(BenchUsageRow.parse(legacy).totalRuns).toBeUndefined();
  expect(formatUsageTable({ ...usage, rows: [legacy] })).toContain("?/?");
});

it("keeps timeout evidence even when the only usage record has zero samples", () => {
  const timed = run("timed", 0);
  timed.state = "failed";
  timed.reason = "timeout after 5 min";
  const row = usageRow("timed", requested, [timed]);
  expect(row).toMatchObject({
    totalRuns: 1,
    runs: 0,
    timeouts: 1,
    maxMinutes: 1,
    suggest: { timeoutMin: 60 },
  });
  expect(row.peakMemGB).toBeNull();
});

it("retains RAM and GPU first readings without inventing a CPU rate", () => {
  const first = run("first", 0, { memorySamples: 1, gpuSamples: 1 });
  const row = usageRow("first", requested, [first]);
  expect(row).toMatchObject({
    totalRuns: 1,
    runs: 1,
    memoryMeasuredRuns: 1,
    cpuMeasuredRuns: 0,
    gpuMeasuredRuns: 1,
    peakMemGB: 1,
    peakCpus: null,
    meanCpus: null,
    peakGpuMemPerCardGB: 2,
  });
  const legacy = Run.parse(first);
  if (!legacy.usage) throw new Error("Missing explicit usage fixture");
  delete legacy.usage.memorySamples;
  delete legacy.usage.gpuSamples;
  expect(usageRow("legacy-first", requested, [legacy])).toMatchObject({
    runs: 1,
    peakMemGB: 1,
    peakCpus: null,
    peakGpuMemPerCardGB: 2,
  });
});

it("uses known RAM reads for reduction without requiring a CPU counter interval", () => {
  const first = run("first", 0, { memorySamples: 1, gpuSamples: 0, peakMemGB: 1 });
  const second = Run.parse({ ...first, id: "second" });
  expect(
    usageRow("two-first-reads", { ...requested, memGB: 64 }, [first, second]).suggest.memGB,
  ).toBe(2);
  if (!first.usage || !second.usage) throw new Error("Missing explicit usage fixture");
  delete first.usage.memorySamples;
  delete second.usage.memorySamples;
  expect(
    usageRow("legacy-unknown-count", { ...requested, memGB: 64 }, [first, second]).suggest.memGB,
  ).toBeUndefined();
});
