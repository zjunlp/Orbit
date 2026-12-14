// Explicit aggregate measurements; no resource allocation, service or Docker execution.
import { describe, expect, it } from "vitest";
import { usageRow } from "../src/bench/usage.ts";
import { formatUsageTable, suggestFragment } from "../src/cli/bench-format.ts";
import { Run } from "../src/contracts/index.ts";

const requested = { gpus: 0, cpus: 0.25, memGB: 0.125, timeoutMin: 10 };
const usage = {
  samples: 3,
  peakMemGB: 0.25,
  peakCpus: 0.8,
  meanCpus: 0.7,
  peakGpuMemGB: null,
  oomKills: 0,
  oomKilled: false,
};
function measured(id: string, role?: "service") {
  return Run.parse({
    id,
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
    endedAt: "2026-12-02T00:01:00Z",
    spec: {
      image: "synthetic",
      command: ["true"],
      resources: { gpus: 0, cpus: 0.25, memGB: 0.125 },
      timeoutMin: 10,
      services: [{ name: "worker", image: "synthetic", cpus: 1, memGB: 1, role }],
    },
    usage,
  });
}
describe("service use and main-container resource advice", () => {
  it.each([undefined, "service"] as const)(
    "does not charge combined CPU/RAM peaks to main with role %s",
    (role) => {
      const row = usageRow("task", requested, [measured("a", role)]);
      expect(row).toMatchObject({ peakMemGB: 0.25, peakCpus: 0.8 });
      expect(row.suggest).toEqual({});
      expect(row.notes.join()).toContain("CPU/RAM peaks include services");
      expect(suggestFragment({ jobs: ["synthetic"], rows: [row] })).toEqual({ tasks: {} });
    },
  );
  it("withholds reductions without per-container attribution even after repeated successful runs", () => {
    const row = usageRow("task", { ...requested, memGB: 64 }, [measured("a"), measured("b")]);
    expect(row.suggest).toEqual({});
    expect(row.notes.join()).toContain("CPU/RAM peaks include services");
  });
  it("does not attribute service process OOM counters to the main memory limit", () => {
    const run = measured("a");
    run.usage = { ...usage, oomKills: 1 };
    expect(usageRow("task", requested, [run]).suggest).toEqual({});
    expect(usageRow("task", requested, [run]).notes.join()).toContain("memory kills");
  });
  it("retains a main-container OOM increase without using a large combined peak", () => {
    const run = measured("a");
    run.state = "failed";
    run.spec.resources.memGB = 2;
    for (const service of run.spec.services) service.memGB = 128;
    run.usage = { ...usage, peakMemGB: 80, oomKilled: true, oomKills: 1 };
    const row = usageRow("task", { ...requested, memGB: 2 }, [run]);
    expect(row.suggest).toEqual({ memGB: 4 });
    expect(row.notes.join()).toContain("main container");
  });
  it("keeps incomplete service attempts from borrowing another run's main-only evidence", () => {
    const main = measured("a");
    main.spec.services = [];
    const service = measured("b");
    service.usage = null;
    expect(usageRow("task", requested, [main, service]).suggest).toEqual({});
  });
  it("also respects recorded services when an older specification omits them", () => {
    const run = measured("legacy");
    run.spec.services = [];
    run.services = [{ name: "worker", containerId: null, failure: null, stopState: "done" }];
    expect(usageRow("task", requested, [run]).suggest).toEqual({});
  });
  it("still offers independent timeout advice for a service-backed solve", () => {
    const run = measured("a");
    run.state = "failed";
    run.reason = "timeout after 10 min";
    expect(usageRow("task", requested, [run]).suggest).toEqual({ timeoutMin: 60 });
  });
  it("retains normal standalone sizing and explains aggregate/main scope in CLI output", () => {
    const run = measured("a");
    run.spec.services = [];
    expect(usageRow("task", requested, [run]).suggest).toEqual({ memGB: 2, cpus: 1 });
    const row = usageRow("task", requested, [measured("b")]);
    const table = formatUsageTable({ jobs: ["synthetic"], rows: [row] });
    expect(table).toContain("include service containers");
    expect(table).toContain("main container");
    expect(table).not.toContain("cpus=1");
  });
});
