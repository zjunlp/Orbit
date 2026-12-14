// Explicit measurements exercise advice only; no resource allocation or experiment execution.
import { describe, expect, it } from "vitest";
import { usageRow } from "../src/bench/usage.ts";
import { suggestFragment } from "../src/cli/bench-format.ts";
import { type ResourceOverride, Run } from "../src/contracts/index.ts";

function measured(minutes = 1, peaks: Partial<NonNullable<Run["usage"]>> = {}): Run {
  return Run.parse({
    id: "synthetic-measured-run",
    spec: { image: "synthetic", command: ["true"], resources: { gpus: 1 } },
    state: "succeeded",
    node: "synthetic",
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
    endedAt: new Date(Date.parse("2026-12-02T00:00:00Z") + minutes * 60000).toISOString(),
    usage: {
      samples: 5,
      peakMemGB: 0.1,
      peakCpus: 0.1,
      meanCpus: 0.1,
      peakGpuMemGB: 0.1,
      peakGpuMemPerCardGB: 0.1,
      ...peaks,
    },
  });
}
const small = { gpus: 1, memGB: 1, cpus: 0.5, gpuMemGB: 1, gpuReservationGB: 1, timeoutMin: 10 };
const uneven = { gpus: 1, memGB: 10, cpus: 3, gpuMemGB: 3, gpuReservationGB: 3, timeoutMin: 90 };

describe("evidence before resource-size rounding", () => {
  it.each([
    ["below the first preferred size", small, measured()],
    [
      "between preferred sizes",
      uneven,
      measured(50, { peakMemGB: 8, peakCpus: 2.5, peakGpuMemGB: 2.4, peakGpuMemPerCardGB: 2.4 }),
    ],
  ] satisfies [string, ResourceOverride, Run][])(
    "retains sufficient budgets %s",
    (_label, requested, run) => {
      const row = usageRow("task", requested, [run]);
      expect(row.suggest).toEqual({});
      expect(suggestFragment({ jobs: ["synthetic"], rows: [row] })).toEqual({ tasks: {} });
    },
  );

  it("keeps preferred-size increases when measured demand and headroom exceed the request", () => {
    const row = usageRow("task", uneven, [
      measured(61, { peakMemGB: 8.5, peakCpus: 3.1, peakGpuMemGB: 2.6, peakGpuMemPerCardGB: 2.6 }),
    ]);
    expect(row.suggest).toEqual({
      memGB: 12,
      cpus: 4,
      gpuMemGB: 4,
      gpuReservationGB: 4,
      timeoutMin: 120,
    });
  });

  it("does not increase requests exactly meeting measured demand with headroom", () => {
    const row = usageRow(
      "task",
      { gpus: 1, memGB: 3, cpus: 3, gpuMemGB: 3, gpuReservationGB: 3, timeoutMin: 60 },
      [measured(40, { peakMemGB: 2.5, peakCpus: 3, peakGpuMemGB: 2.5, peakGpuMemPerCardGB: 2.5 })],
    );
    expect(row.suggest).toEqual({});
  });

  it.each(["oomKilled", "oomKills"] as const)(
    "still raises RAM after %s with a low sampled peak",
    (field) => {
      const run = measured(1, field === "oomKilled" ? { oomKilled: true } : { oomKills: 1 });
      run.state = "failed";
      run.spec.resources.memGB = 0.5;
      const row = usageRow("task", { gpus: 0, memGB: 0.5, cpus: 0.5 }, [run]);
      expect(row.suggest).toEqual({ memGB: 2 });
      expect(row.notes.join(" ")).toContain("killed for memory");
    },
  );

  it("still raises a timed-out request even when elapsed measurements are short", () => {
    const run = measured();
    run.state = "failed";
    run.reason = "timeout after 90 min";
    expect(usageRow("task", { gpus: 0, timeoutMin: 90 }, [run]).suggest).toEqual({
      timeoutMin: 180,
    });
  });

  it("uses full elapsed precision before deciding whether the timeout needs to grow", () => {
    const row = usageRow("task", { gpus: 0, timeoutMin: 1.25 }, [measured(0.84)]);
    expect(row.maxMinutes).toBe(0.8);
    expect(row.suggest.timeoutMin).toBe(60);
  });
});
