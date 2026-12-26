import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { expect, it, vi } from "vitest";
import { scheduleTrace } from "../src/bench/schedule-trace.ts";
import { registerBenchJobs } from "../src/cli/bench-jobs.ts";
import { OrbitClient } from "../src/client/index.ts";
import { BenchJob, Run, type RunEvent, Trial } from "../src/contracts/index.ts";
import { Store } from "../src/store/index.ts";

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
      listRuns: ({ group }: { group?: string | string[] }) =>
        [group].flat().flatMap((name) =>
          (groups[name?.slice("bench-".length) ?? ""] ?? []).map((run) => ({
            ...run,
            spec: { ...run.spec, group: name },
          })),
        ),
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
      dirs: (_id: string) => ({ agent: "unused" }),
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

it("exports paired jobs including same-lease verification and cleanup without raw diagnostics", async () => {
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
  const trace = await scheduleTrace(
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
    version: 3,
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

it("clips active starts, bundled process execution and pending cleanup at one snapshot", async () => {
  const process = run("process", { state: "running", endedAt: null });
  process.spec.backend = "process";
  process.spec.tags.verification = "runner:shared";
  const trace = await scheduleTrace(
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

it("keeps the owning Job and sort order across groups with identical submission times", async () => {
  const queued = run("q", { state: "queued", startedAt: null, endedAt: null });
  const records = Array.from(
    { length: 1100 },
    (_, i) => [String(3000 - i), i % 2 ? "j" : "k"] as const,
  );
  const fixture = source({ j: [], k: [] }, {});
  const store = new Store(":memory:");
  try {
    for (const id of ["j", "k"]) store.putJob(fixture.store.getJob(id) as BenchJob);
    for (const [id, job] of records)
      store.putRun({ ...queued, id, spec: { ...queued.spec, group: `bench-${job}` } });
    store.putRun({ ...queued, spec: { ...queued.spec, group: "bench-other" } });
    const trace = await scheduleTrace({ jobIds: ["j", "k"] }, { ...fixture, store }, base + 20);
    expect(trace.runs.map((r) => [r.id, r.jobId])).toEqual(records.reverse());
  } finally {
    store.close();
  }
});

it("rejects missing jobs and impossible lifecycle boundaries instead of fabricating times", async () => {
  const input = { jobIds: ["j"] };
  await expect(scheduleTrace(input, source({}, {}))).rejects.toThrow(/not found/);
  await expect(scheduleTrace(input, source({ j: [run("r")] }, {}))).rejects.toThrow(
    /no recorded lease/,
  );
  await expect(
    scheduleTrace(input, source({ j: [run("r")] }, { r: [[7, "leased"]] })),
  ).rejects.toThrow(/inconsistent/);
});

it("correlates only this solve's agent measurements and preserves overlaps without changing the lease", async () => {
  const baseDir = mkdtempSync(join(tmpdir(), "orbit-schedule-timing-"));
  try {
    const agentDir = join(baseDir, "agent");
    const home = join(agentDir, "loop");
    mkdirSync(home, { recursive: true });
    const solve = run("r", {
      transcript: {
        agent: "orbit-loop",
        home: "loop",
        source: { format: "atif", glob: "orbit-trajectory.json" },
      },
    });
    const fixture = source(
      { j: [solve] },
      {
        r: [
          [2, "leased"],
          [13, "cleanup"],
        ],
      },
    );
    fixture.runs.dirs = () => ({ agent: agentDir });
    const read = () => scheduleTrace({ jobIds: ["j"] }, fixture, base + 15);
    const original = await read();
    expect(original.version).toBe(3);
    expect(original.runs[0]?.timingIssue).toBe("No timing file");
    const path = join(home, "orbit-timing.jsonl");
    const call = {
      kind: "model",
      startMs: base + 6,
      endMs: base + 11,
      callId: "a".repeat(32),
      durationMs: 5.201,
      gatewayMs: 4,
      attempt: 2,
      outcome: "ok",
    };
    const tool = {
      kind: "tool",
      startMs: base + 8,
      endMs: base + 8,
      callId: "b".repeat(32),
      durationMs: 0.02,
      outcome: "timeout",
    };
    const lines = (...entries: unknown[]) =>
      `${entries.map((x) => JSON.stringify(x)).join("\n")}\n`;
    const begin = { kind: "begin", activity: "model", callId: call.callId, startMs: call.startMs };
    const backoff = { ...tool, kind: "backoff", endMs: base + 9, durationMs: 1, outcome: "ok" };
    const extended = { ...call, endpoint: "gpu-0", waiting: 0, inputTokens: 25, outputTokens: 2 };
    writeFileSync(
      path,
      lines(
        begin,
        extended,
        { kind: "begin", activity: "backoff", callId: tool.callId, startMs: tool.startMs },
        backoff,
        { kind: "complete", count: 2 },
      ),
    );
    expect((await read()).runs[0]).toMatchObject({
      timing: "complete",
      calls: [extended, backoff],
    });
    writeFileSync(path, lines(begin, tool));
    expect((await read()).runs[0]).toMatchObject({
      timing: "partial",
      timingIssue: "Interrupted calls",
      calls: [tool],
      pending: [{ kind: "model", callId: call.callId, startMs: call.startMs }],
    });
    writeFileSync(
      path,
      lines(
        begin,
        { ...extended, startMs: base + 7, durationMs: 4 },
        { kind: "complete", count: 1 },
      ),
    );
    expect((await read()).runs[0]).toMatchObject({
      timing: "partial",
      calls: [],
      pending: [{ kind: "model" }],
    });
    writeFileSync(path, lines({ ...begin, headers: "sensitive" }, tool));
    const safe = await read();
    expect(safe.runs[0]?.pending).toBeUndefined();
    expect(JSON.stringify(safe)).not.toContain("sensitive");
    writeFileSync(path, lines(begin));
    solve.state = "running";
    solve.endedAt = null;
    expect((await read()).runs[0]).toMatchObject({ timingIssue: "Open calls" });
    solve.state = "succeeded";
    solve.endedAt = iso(12);
    writeFileSync(path, lines(tool, call, { kind: "complete", count: 2 }));
    const full = await read();
    expect(full.version).toBe(3);
    expect(full.runs[0]?.timingIssue).toBeUndefined();
    expect(full.runs[0]).toEqual({
      ...original.runs[0],
      timingIssue: undefined,
      timing: "complete",
      calls: [call, tool],
    });
    writeFileSync(
      path,
      lines(
        call,
        call,
        { ...tool, startMs: base + 1 },
        { ...tool, command: "private text" },
        { kind: "complete", count: 1 },
      ),
    );
    const partial = await read();
    expect(partial.runs[0]).toEqual({
      ...original.runs[0],
      timingIssue: "Invalid records",
      timing: "partial",
      calls: [call],
    });
    expect(JSON.stringify(partial)).not.toContain("private");
    writeFileSync(path, `${lines(tool)}{`);
    expect((await read()).runs[0]).toMatchObject({ timing: "partial", calls: [tool] });
    writeFileSync(path, lines({ kind: "complete", count: 0 }));
    expect((await read()).runs[0]).toMatchObject({ timing: "complete", calls: [] });
    writeFileSync(path, " ".repeat(2 * 1024 * 1024 + 1));
    expect((await read()).runs[0]).toMatchObject({ timing: "partial", calls: [] });
    const foreign = join(baseDir, "outside");
    writeFileSync(foreign, lines(call));
    unlinkSync(path);
    symlinkSync(foreign, path);
    expect(await read()).toEqual(original);
  } finally {
    rmSync(baseDir, { recursive: true, force: true });
  }
});

it("bench trace prints JSON by default, passes optional C and S, and validates before contacting the daemon", async () => {
  const client = new OrbitClient({ url: "http://127.0.0.1:7717", token: "fixture", pid: 1 });
  const data = await scheduleTrace({ jobIds: ["j"] }, source({ j: [] }, {}));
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
  expect(await invoke("j", "--from-ms", "1", "--to-ms", "300")).toEqual(data);
  expect(read).toHaveBeenLastCalledWith({ jobIds: ["j"], fromMs: 1, toMs: 300 });
  await expect(invoke("j", "--json", "--gzip")).rejects.toThrow();
  await expect(invoke("j", "--from-ms", "300", "--to-ms", "300")).rejects.toThrow();
  expect(read).toHaveBeenCalledTimes(3);
});

it("keeps intersecting runs whole and respects exclusive window bounds", async () => {
  const fixture = source(
    {
      j: [
        run("r"),
        run("next", { state: "queued", createdAt: iso(14), startedAt: null, endedAt: null }),
      ],
    },
    {
      r: [
        [2, "leased"],
        [13, "cleanup"],
      ],
    },
  );
  const first = await scheduleTrace(
    { jobIds: ["j"], fromMs: base + 5, toMs: base + 14 },
    fixture,
    base + 20,
  );
  expect(first.runs.map((r) => [r.id, r.submittedMs, r.releasedMs])).toEqual([
    ["r", base + 1, base + 13],
  ]);
  const second = await scheduleTrace({ jobIds: ["j"], fromMs: base + 13 }, fixture, base + 20);
  expect(second.runs.map((r) => r.id)).toEqual(["next"]);
});

it("reads the first Compose start marker without moving the process launch", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "orbit-compose-snapshot-"));
  try {
    const r = run("r");
    r.spec.backend = "process";
    r.spec.composeProjects = "sequential";
    const fixture = source({ j: [r] }, { r: [[2, "leased"]] });
    fixture.runs.dirs = () => ({ agent: join(tmp, "agent"), root: tmp });
    mkdirSync(join(tmp, "compose"));
    const before = Date.now();
    writeFileSync(join(tmp, "compose", "started"), "");
    r.endedAt = new Date(Date.now() + 100).toISOString();
    const trace = await scheduleTrace({ jobIds: ["j"] }, fixture, Date.parse(r.endedAt) + 1);
    expect(trace.runs[0]?.startingUntilMs).toBeGreaterThanOrEqual(before - 200);
    expect(trace.runs[0]?.spans[0]?.endMs).toBe(base + 6);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
