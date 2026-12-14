import { expect, it } from "vitest";
import { timelineRun } from "../src/bench/timeline.ts";
import { Run, type RunEvent, Trial } from "../src/contracts/index.ts";

it("derives queueing, start, run and cleanup times from a Run's own records", () => {
  const run = Run.parse({
    id: "r",
    spec: {
      image: "x",
      command: ["true"],
      tags: { phase: "solve" },
      resources: { cpus: 2, memGB: 4 },
    },
    state: "succeeded",
    reason: null,
    exitCode: 0,
    node: "n",
    image: null,
    containerId: null,
    lease: null,
    code: null,
    cleanup: "done",
    note: "",
    createdAt: "2026-12-13T00:00:00.000Z",
    startedAt: "2026-12-13T00:00:12.000Z",
    endedAt: "2026-12-13T00:01:12.000Z",
    usage: { samples: 3, peakMemGB: 0.5, peakCpus: 1.5, meanCpus: 0.5, peakGpuMemGB: null },
  });
  const ev = (seq: number, at: string, kind: string, message: string): RunEvent => ({
    seq,
    runId: "r",
    at: `2026-12-13T00:${at}.000Z`,
    kind,
    message,
  });
  const events = [
    ev(1, "00:00", "submitted", "no snapshot"),
    ev(2, "00:01", "waiting", "waiting for 2 starting run(s)"),
    ev(3, "00:05", "waiting", "waiting for 2 starting run(s)"),
    ev(4, "00:10", "leased", "no GPUs"),
    ev(5, "01:15", "cleanup", "removed 1 service container(s)"),
    ev(6, "01:20", "cleanup", "process and child Docker resources gone, lease released"),
  ];
  const trial = Trial.parse({
    id: "j.1",
    jobId: "j",
    task: "t",
    method: "m",
    seed: 1,
    state: "done",
    solveRunId: "r",
    verifyRunId: null,
    outcome: null,
    createdAt: "2026-12-13T00:00:00.000Z",
    endedAt: null,
  });
  expect(timelineRun(run, events, [trial])).toMatchObject({
    phase: "solve",
    trials: ["j.1"],
    tasks: ["t"],
    requested: { cpus: 2, memGB: 4, gpus: 0 },
    usage: { peakCpus: 1.5, peakMemGB: 0.5 },
    seconds: { queue: 10, start: 2, run: 60, cleanup: 8 },
    waitedFor: ["waiting for 2 starting run(s)"],
  });
});
