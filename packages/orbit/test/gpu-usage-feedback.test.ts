// Synthetic Run records; no GPU/Docker/model. Advice consumes production measurement shapes.
import { describe, expect, it } from "vitest";
import { usageRow } from "../src/bench/usage.ts";
import { formatUsageTable, suggestFragment } from "../src/cli/bench-format.ts";
import { Run, RunUsage } from "../src/contracts/index.ts";

const run = (extra = {}, usage = {}) =>
  Run.parse({
    id: "fixture",
    spec: { image: "alpine:latest", command: ["true"], resources: { gpus: 2 }, ...extra },
    state: "succeeded",
    node: "synthetic",
    createdAt: "2026-12-02T00:00:00Z",
    startedAt: "2026-12-02T00:00:00Z",
    endedAt: "2026-12-02T00:01:00Z",
    cleanup: "done",
    reason: null,
    exitCode: 0,
    image: null,
    containerId: null,
    lease: null,
    code: null,
    note: "",
    usage: {
      samples: 5,
      peakMemGB: 1,
      peakCpus: 1,
      meanCpus: 1,
      peakGpuMemGB: 12,
      peakGpuMemPerCardGB: 6,
      ...usage,
    },
  });
const request = { gpus: 2, gpuMemGB: 8, gpuReservationGB: 4 };

describe("GPU sizing feedback", () => {
  it("uses per-card evidence for shared budgets and physical card size, not the summed peak", () => {
    const row = usageRow("two-cards", request, [run()]);
    expect(row).toMatchObject({ peakGpuMemGB: 12, peakGpuMemPerCardGB: 6, gpuMeasuredRuns: 1 });
    expect(row.suggest).toEqual({ gpuReservationGB: 8 });
    const high = usageRow("two-cards", request, [run({}, { peakGpuMemPerCardGB: 9 })]);
    expect(high.suggest).toEqual({ gpuMemGB: 12, gpuReservationGB: 12 });
  });

  it("does not turn sharing on or shrink a reservation based on quiet samples", () => {
    const quiet = run({}, { peakGpuMemGB: 0.1, peakGpuMemPerCardGB: 0.1 });
    expect(usageRow("t", { gpus: 2, gpuMemGB: 8 }, [run()]).suggest).toEqual({});
    expect(usageRow("t", request, [quiet, quiet]).suggest).toEqual({});
    expect(usageRow("t", request, [quiet]).notes.join()).toContain("hardly used");
  });

  it("can recover a historical single-card peak but never divides multi-card totals", () => {
    const old = run({}, { peakGpuMemPerCardGB: undefined });
    expect(RunUsage.parse(old.usage).peakGpuMemPerCardGB).toBeUndefined();
    expect(usageRow("t", request, [old])).toMatchObject({
      peakGpuMemPerCardGB: null,
      gpuMeasuredRuns: 0,
      suggest: {},
    });
    const single = run({ resources: { gpus: 1 } }, { peakGpuMemPerCardGB: undefined });
    expect(usageRow("t", { ...request, gpus: 1 }, [single]).suggest.gpuReservationGB).toBe(16);
    const mixed = usageRow("t", request, [old, run(), { ...run(), usage: null }]);
    expect(mixed).toMatchObject({ runs: 2, gpuMeasuredRuns: 1, peakGpuMemPerCardGB: 6 });
    expect(mixed.notes.join()).toContain("1/3 run(s)");
  });

  it("does not apply whole-Run GPU service use to the main role's reservation", () => {
    const service = run({ services: [{ name: "model", image: "alpine:latest", gpusOf: "main" }] });
    const row = usageRow("t", request, [service]);
    expect(row.suggest).toEqual({});
    expect(row.notes.join()).toContain("per-role GPU sizing advice unavailable");
    expect(usageRow("t", request, [run(), { ...service, usage: null }]).suggest).toEqual({});
    const old = run(
      { resources: { gpus: 1 }, services: service.spec.services },
      { peakGpuMemPerCardGB: undefined },
    );
    expect(usageRow("t", request, [old]).peakGpuMemPerCardGB).toBeNull();
  });

  it("prints distinct totals, card peaks and reservation evidence in the CLI", () => {
    const usage = { jobs: ["synthetic"], rows: [usageRow("two-cards", request, [run()])] };
    const table = formatUsageTable(usage);
    expect(table).toContain("GPU GiB total/card");
    expect(table).toContain("12/6");
    expect(table).toContain("4/8");
    expect(table).toContain("gpuReservationGB=8");
    expect(suggestFragment(usage).tasks["two-cards"]).toMatchObject({
      gpuReservationGB: 8,
      evidence: expect.stringContaining("per-card peak 6 GiB"),
    });
  });
});
