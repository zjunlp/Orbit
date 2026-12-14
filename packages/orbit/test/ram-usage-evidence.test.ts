// Explicit synthetic Run records; no resource allocation or execution.
import { describe, expect, it } from "vitest";
import { usageRow } from "../src/bench/usage.ts";
import { formatUsageTable, suggestFragment } from "../src/cli/bench-format.ts";
import { Run } from "../src/contracts/index.ts";

const measured = (id: string, changes: Partial<Run> = {}) =>
  Run.parse({
    id,
    spec: { image: "synthetic", command: ["true"], resources: { gpus: 0, memGB: 64 } },
    state: "succeeded",
    node: "synthetic",
    createdAt: "2026-12-02T00:00:00Z",
    startedAt: "2026-12-02T00:00:00Z",
    endedAt: "2026-12-02T00:00:03Z",
    cleanup: "done",
    reason: null,
    exitCode: 0,
    image: null,
    containerId: null,
    lease: null,
    code: null,
    note: "",
    usage: { samples: 3, peakMemGB: 3, peakCpus: 1, meanCpus: 1, peakGpuMemGB: null },
    ...changes,
  });
const request = { memGB: 64, gpus: 0 };
const zero = {
  samples: 0,
  peakMemGB: 0,
  peakCpus: 0,
  meanCpus: 0,
  peakGpuMemGB: null,
  oomKills: 0,
  oomKilled: false,
};

describe("RAM reduction evidence", () => {
  it.each(["failed", "cancelled", "lost"] as const)(
    "does not reduce memory from %s executions",
    (state) => {
      const row = usageRow("task", request, [measured("a", { state }), measured("b", { state })]);
      expect(row.peakMemGB).toBe(3);
      expect(row.suggest.memGB).toBeUndefined();
      expect(row.notes.join(" ")).toContain("RAM reduction withheld");
    },
  );
  it.each([
    ["missing", { usage: null }],
    ["zero samples", { usage: zero }],
    ["zero memory", { usage: { ...zero, samples: 2 } }],
  ] as const)(
    "retains the budget with %s measurements, even alongside successful samples",
    (_name, change) => {
      const row = usageRow("task", request, [measured("a"), measured("b"), measured("c", change)]);
      expect(row.suggest.memGB).toBeUndefined();
      expect(row.notes.join(" ")).toContain("RAM reduction withheld");
    },
  );
  it("does not count duplicate records as repeated execution evidence", () => {
    const run = measured("one-run");
    expect(usageRow("task", request, [run, run]).suggest.memGB).toBeUndefined();
  });
  it("keeps safe reviewable reductions after distinct successful sampled executions", () => {
    const row = usageRow("task", request, [measured("a"), measured("b")]);
    expect(row.suggest.memGB).toBe(4);
    expect(row.notes.join(" ")).not.toContain("RAM reduction withheld");
  });
  it("keeps increases and OOM guidance even when a solve failed", () => {
    const high = measured("high");
    high.state = "failed";
    high.usage = { ...zero, samples: 2, peakMemGB: 60 };
    expect(usageRow("task", request, [high]).suggest.memGB).toBe(96);
    high.usage = { ...high.usage, peakMemGB: 1, oomKilled: true };
    expect(usageRow("task", request, [high]).suggest.memGB).toBe(96);
  });
  it("excludes unreliable reductions from CLI suggestions and explains the retained budget", () => {
    const row = usageRow("task", request, [measured("a", { state: "failed" }), measured("b")]);
    const usage = { jobs: ["synthetic"], rows: [row] };
    expect(formatUsageTable(usage)).toContain("RAM reduction withheld");
    expect(suggestFragment(usage).tasks.task ?? {}).not.toHaveProperty("memGB");
  });
});
