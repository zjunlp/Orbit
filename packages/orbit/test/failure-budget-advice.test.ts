// Explicit historical Run evidence; these tests do not allocate or execute workloads.
import { describe, expect, it } from "vitest";
import { usageRow } from "../src/bench/usage.ts";
import { suggestFragment } from "../src/cli/bench-format.ts";
import { Run } from "../src/contracts/index.ts";

function attempt(
  id: string,
  memGB = 8,
  timeoutMin = 60,
  failure?: "oom" | "timeout",
  services = false,
) {
  return Run.parse({
    id,
    spec: {
      image: "synthetic",
      command: ["true"],
      resources: { gpus: 0, cpus: 1, memGB },
      timeoutMin,
      services: services ? [{ name: "worker", image: "synthetic", cpus: 1, memGB: 1 }] : [],
    },
    state: failure ? "failed" : "succeeded",
    node: "synthetic",
    cleanup: "done",
    reason: failure === "timeout" ? `timeout after ${timeoutMin} min` : null,
    exitCode: failure ? 137 : 0,
    image: null,
    containerId: null,
    lease: null,
    code: null,
    note: "",
    createdAt: "2026-12-02T00:00:00Z",
    startedAt: "2026-12-02T00:00:00Z",
    endedAt: "2026-12-02T00:00:03Z",
    usage: {
      samples: 2,
      peakMemGB: 0.1,
      peakCpus: 0.1,
      meanCpus: 0.1,
      peakGpuMemGB: null,
      oomKilled: failure === "oom",
      oomKills: failure === "oom" ? 1 : 0,
    },
  });
}
const request = { gpus: 0, cpus: 1, memGB: 8, timeoutMin: 240 };

describe("resource failures retain their original request", () => {
  it.each([false, true])(
    "does not enlarge an already increased RAM budget with services=%s",
    (services) => {
      const old = attempt("old", 1, 60, "oom", services);
      const latest = attempt("latest", 8, 240);
      const row = usageRow("task", request, [old, latest]);
      expect(row.suggest).toEqual({});
      expect(row.oomKilled).toBe(1);
      expect(row.notes.join()).toContain("largest affected main limit 1 GiB");
      expect(suggestFragment({ jobs: ["fixture"], rows: [row] })).toEqual({ tasks: {} });
      expect(usageRow("task", request, [latest, old])).toEqual(row);
    },
  );
  it("does not round an old memory failure into a new increase above its actual limit", () => {
    expect(
      usageRow("task", { ...request, memGB: 1.5 }, [attempt("old", 1, 60, "oom")]).suggest,
    ).toEqual({});
  });
  it.each([false, true])(
    "raises above a known larger failed memory limit with services=%s",
    (services) => {
      const old = attempt("old", 16, 60, "oom", services);
      expect(usageRow("task", request, [old, attempt("latest")]).suggest).toEqual({ memGB: 24 });
    },
  );
  it("keeps historical recovered process OOMs from enabling a RAM reduction", () => {
    const old = attempt("recovered", 1);
    old.usage = {
      ...old.usage,
      samples: 2,
      peakMemGB: 0.1,
      peakCpus: 0.1,
      meanCpus: 0.1,
      peakGpuMemGB: null,
      oomKilled: false,
      oomKills: 1,
    };
    const row = usageRow("task", request, [old, attempt("latest")]);
    expect(row.suggest).toEqual({});
    expect(row.notes.join()).toContain("RAM reduction withheld");
  });
  it("does not multiply the latest timeout because of a shorter historical timeout", () => {
    const row = usageRow("task", request, [
      attempt("old", 8, 60, "timeout"),
      attempt("latest", 8, 240),
    ]);
    expect(row.suggest).toEqual({});
    expect(row.timeouts).toBe(1);
    expect(row.notes.join()).toContain("largest affected timeout 60 min");
  });
  it("uses the larger historical timeout when the latest request was reduced", () => {
    const row = usageRow("task", { gpus: 0, timeoutMin: 60 }, [
      attempt("old", 8, 240, "timeout"),
      attempt("latest", 8, 60),
    ]);
    expect(row.suggest).toEqual({ timeoutMin: 360 });
  });
  it("uses timeout evidence without resource samples or elapsed timestamps", () => {
    const old = attempt("unsampled", 8, 90, "timeout");
    old.usage = null;
    old.startedAt = null;
    old.endedAt = null;
    const row = usageRow("task", { gpus: 0, timeoutMin: 90 }, [old]);
    expect(row.suggest).toEqual({ timeoutMin: 180 });
    expect(row.peakMemGB).toBeNull();
    expect(row.notes).toContain("no measured runs");
  });
  it("recovers a missing historical timeout from the exact scheduler reason", () => {
    const old = attempt("legacy", 8, 90, "timeout");
    old.spec.timeoutMin = undefined;
    expect(usageRow("task", { gpus: 0, timeoutMin: 90 }, [old]).suggest).toEqual({
      timeoutMin: 180,
    });
  });
  it("keeps timing evidence independent from CPU/RAM sampling", () => {
    const old = attempt("duration");
    old.usage = null;
    old.endedAt = "2026-12-02T00:50:00Z";
    expect(usageRow("task", { gpus: 0, timeoutMin: 60 }, [old]).suggest).toEqual({
      timeoutMin: 120,
    });
  });
  it("still withholds per-episode advice for an unsampled shared solve", () => {
    const shared = attempt("shared", 8, 60, "timeout");
    shared.usage = null;
    shared.spec.tags = { batch_size: "2" };
    const row = usageRow("task", { gpus: 0, timeoutMin: 60 }, [shared]);
    expect(row.suggest).toEqual({});
    expect(row.notes.join()).toContain("per-episode timeout advice unavailable");
  });
});
