import { Command } from "commander";
import { expect, it, vi } from "vitest";
import { scheduleTrace } from "../src/bench/schedule-trace.ts";
import { registerBenchJobs } from "../src/cli/bench-jobs.ts";
import { OrbitClient } from "../src/client/index.ts";
import { BenchJob, Run, type RunEvent, type RunFilter, Trial } from "../src/contracts/index.ts";

const base = Date.parse("2026-01-01T00:00:00Z");
const iso = (t: number) => new Date(base + t).toISOString();

function run(id: string, overrides: Partial<Run> = {}) {
  return Run.parse({
    id,
    spec: {
      image: "example",
      command: ["private command"],
      env: { TEST: "private value" },
      tags: { phase: "solve" },
      workload: { chain: "chain", batch: "batch" },
    },
    state: "succeeded",
    reason: null,
    exitCode: 0,
    node: "node",
    image: null,
    containerId: null,
    lease: null,
    code: null,
    cleanup: "done",
    note: "private note",
    createdAt: iso(1),
    startedAt: iso(6),
    endedAt: iso(12),
    ...overrides,
  });
}

function source(groups: Record<string, Run[]>, markers: Record<string, [number, string][]>) {
  return {
    store: {
      getJob: (id: string) =>
        !groups[id]
          ? null
          : BenchJob.parse({
              id,
              spec: { benchmark: "b", tasks: ["t"], methods: [{ name: "m", agent: "empty" }] },
              state: "done",
              createdAt: iso(0),
              endedAt: iso(13),
            }),
      trialsByRun: (id: string) =>
        id !== "r"
          ? []
          : [
              Trial.parse({
                id: "j.1",
                jobId: "j",
                task: "t",
                method: "m",
                seed: 1,
                state: "done",
                solveRunId: id,
                verifyRunId: null,
                outcome: null,
                createdAt: iso(1),
                endedAt: iso(13),
              }),
            ],
    },
    runs: {
      storeList: ({ group }: RunFilter) => groups[group?.slice("bench-".length) ?? ""] ?? [],
      events: (runId: string): RunEvent[] =>
        (markers[runId] ?? []).map(([t, kind], seq) => ({
          runId,
          seq,
          kind,
          at: iso(t),
          message: kind === "cleanup" ? "private lease released" : "private text",
        })),
    },
  };
}

it("exports paired jobs including same-lease verification and cleanup without raw diagnostics", () => {
  const r = run("r", {
    after: { state: "succeeded", startedAt: iso(9), endedAt: iso(11), exitCode: 0, reason: null },
    lease: {
      id: "l",
      runId: "r",
      node: "node",
      gpuIds: [],
      roles: [],
      cpus: 1,
      memGB: 1,
      state: "released",
      createdAt: iso(2),
      releasedAt: iso(15),
    },
  });
  const cancelled = run("c", {
    state: "cancelled",
    createdAt: iso(2),
    startedAt: null,
    endedAt: iso(3),
  });
  const trace = scheduleTrace(
    { jobIds: ["k", "j"], capacity: 36, maxStarting: 8 },
    source(
      { j: [r], k: [cancelled] },
      {
        r: [
          [3, "leased"],
          [4, "image_ready"],
          [5, "container_start"],
          [8, "command"],
          [16, "cleanup"],
        ],
      },
    ),
    base + 20,
  );
  expect(trace).toMatchObject({
    format: "orbit.schedule",
    version: 1,
    capacity: 36,
    maxStarting: 8,
    startMs: base,
    endMs: base + 15,
    runs: [
      {
        id: "r",
        jobId: "j",
        trialIds: ["j.1"],
        task: "t",
        chain: "chain",
        batch: "batch",
        node: "node",
        phase: "solve",
        state: "succeeded",
        submittedMs: base + 1,
        leasedMs: base + 2,
        releasedMs: base + 15,
      },
      { id: "c", jobId: "k", cancelledMs: base + 3, spans: [] },
    ],
  });
  expect(trace.runs[0]?.spans.map((s) => [s.kind, s.startMs - base, s.endMs - base])).toEqual([
    ["image", 2, 4],
    ["prepare", 4, 5],
    ["start", 5, 6],
    ["solve", 6, 8],
    ["finish", 8, 9],
    ["verify", 9, 11],
    ["finish", 11, 12],
    ["cleanup", 12, 15],
  ]);
  expect(JSON.stringify(trace)).not.toContain("private");
});

it("clips active starts, bundled process execution and pending cleanup at one snapshot", () => {
  const process = run("process", { state: "running", endedAt: null });
  process.spec.backend = "process";
  process.spec.tags.verification = "runner:shared";
  const trace = scheduleTrace(
    { jobIds: ["j"] },
    source(
      {
        j: [
          process,
          run("queued", { state: "queued", startedAt: null, endedAt: null }),
          run("starting", { state: "starting", startedAt: null, endedAt: null }),
          run("cleanup", { cleanup: "failed" }),
          run("partial", { startedAt: null }),
          run("failed", { state: "failed", startedAt: null, endedAt: iso(6) }),
        ],
      },
      {
        starting: [
          [2, "leased"],
          [5, "image_ready"],
        ],
        process: [[2, "leased"]],
        cleanup: [[2, "leased"]],
        partial: [
          [2, "leased"],
          [13, "cleanup"],
        ],
        failed: [
          [2, "leased"],
          [6, "cleanup"],
        ],
      },
    ),
    base + 20,
  );
  expect(trace.endMs).toBe(base + 20);
  expect(trace.capacity).toBeUndefined();
  const rows = Object.fromEntries(trace.runs.map((r) => [r.id, r]));
  expect(rows.queued).toMatchObject({ spans: [] });
  expect(rows.queued?.cancelledMs).toBeUndefined();
  expect(rows.starting?.spans.at(-1)).toEqual({
    kind: "prepare",
    startMs: base + 5,
    endMs: base + 20,
  });
  expect(rows.process?.spans).toMatchObject([
    { kind: "start", label: "Process launch" },
    { kind: "solve", label: "Runner (includes verification)", endMs: base + 20 },
  ]);
  expect(rows.cleanup?.spans.at(-1)).toEqual({
    kind: "cleanup",
    startMs: base + 12,
    endMs: base + 20,
  });
  expect(rows.cleanup?.releasedMs).toBeUndefined();
  expect(rows.partial?.spans[0]).toEqual({ kind: "unknown", startMs: base + 2, endMs: base + 12 });
  expect(rows.failed).toMatchObject({
    releasedMs: base + 6,
    spans: [{ kind: "start", startMs: base + 2, endMs: base + 6 }],
  });
});

it("keeps every queued Run across pages even for identical submission times", () => {
  const queued = run("q", { state: "queued", startedAt: null, endedAt: null });
  const records = Array.from({ length: 1100 }, (_, i) => ({ ...queued, id: String(3000 - i) }));
  const fixture = source({ j: records }, {});
  fixture.runs.storeList = ({ before, limit }) =>
    records.filter((r) => !before || r.id < before.id).slice(0, limit);
  const trace = scheduleTrace({ jobIds: ["j"] }, fixture, base + 20);
  expect(trace.runs.map((r) => r.id)).toEqual(records.map((r) => r.id).sort());
});

it("rejects missing jobs and impossible lifecycle boundaries instead of fabricating times", () => {
  const input = { jobIds: ["j"] };
  expect(() => scheduleTrace(input, source({}, {}))).toThrow(/not found/);
  expect(() => scheduleTrace(input, source({ j: [run("r")] }, {}))).toThrow(/no recorded lease/);
  expect(() => scheduleTrace(input, source({ j: [run("r")] }, { r: [[7, "leased"]] }))).toThrow(
    /inconsistent/,
  );
});

it("bench trace prints JSON by default, passes optional C and S, and validates before contacting the daemon", async () => {
  const client = new OrbitClient({ url: "http://127.0.0.1:7717", token: "fixture", pid: 1 });
  const data = scheduleTrace({ jobIds: ["j"] }, source({ j: [] }, {}));
  const read = vi.spyOn(client, "benchScheduleTrace").mockResolvedValue(data);
  async function invoke(...args: string[]) {
    const cli = new Command();
    let output: unknown;
    registerBenchJobs(
      cli,
      async () => client,
      (json, value, text) => {
        output = json ? value : JSON.parse(text());
      },
    );
    await cli.parseAsync(["trace", ...args], { from: "user" });
    return output;
  }
  expect(await invoke("j")).toEqual(data);
  expect(
    await invoke(
      "j",
      "k",
      "--json",
      "--title",
      "Example",
      "--capacity",
      "36",
      "--max-starting",
      "8",
    ),
  ).toEqual(data);
  expect(read).toHaveBeenLastCalledWith({
    jobIds: ["j", "k"],
    title: "Example",
    capacity: 36,
    maxStarting: 8,
  });
  await expect(invoke("j", "j")).rejects.toThrow(/duplicate/);
  await expect(invoke("j", "--capacity", "1.5")).rejects.toThrow();
  expect(read).toHaveBeenCalledTimes(2);
});
