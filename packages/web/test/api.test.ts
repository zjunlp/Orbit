import { afterEach, expect, it, vi } from "vitest";
import { api } from "../src/lib/api.ts";
import { readRunFile } from "../src/lib/run-file.ts";

afterEach(() => vi.unstubAllGlobals());

it("submits the reviewed evaluation with its folder and preserves adapter capabilities", async () => {
  const metadata = {
    tasks: [],
    metrics: [],
    capabilities: {
      kind: "browser",
      methods: ["empty"],
      conditions: { maxSteps: "20" },
      scoreKind: "binary",
      rescore: "evidence",
    },
  };
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(new Response(JSON.stringify(metadata)))
    .mockResolvedValueOnce(new Response(JSON.stringify({ id: "job-id" })));
  vi.stubGlobal("fetch", fetch);
  expect(await api.benchInfo("mini/wob")).toEqual(metadata);
  expect(fetch.mock.calls[0]?.[0]).toBe("/api/v1/benchmarks/mini%2Fwob/tasks");
  const spec = {
    benchmark: "miniwob",
    tasks: ["click"],
    methods: [{ name: "empty", agent: "empty" as const }],
    seeds: 3,
    options: {},
  };
  await api.benchSubmit(spec, "gui/checks");
  expect(fetch.mock.calls[1]?.[0]).toBe("/api/v1/bench/jobs?folder=gui%2Fchecks");
  expect(fetch.mock.calls[1]?.[1].method).toBe("POST");
  expect(JSON.parse(fetch.mock.calls[1]?.[1].body)).toEqual(spec);
});

it.each(["benchCheck", "benchSubmit"] as const)("guards Agent release pins in %s", async (op) => {
  const spec = {
    benchmark: "demo",
    tasks: ["task"],
    methods: [{ name: "coding", agent: "codex", auth: "work", agentVersion: "1.2.3" }],
  };
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ ok: true }))
    .mockResolvedValueOnce(Response.json({ checks: ["bench.agentVersion"] }))
    .mockResolvedValueOnce(Response.json({}));
  vi.stubGlobal("fetch", fetch);
  await expect(api[op](spec)).rejects.toThrow("Update the daemon");
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch.mock.calls[0]?.[0]).toBe("/api/v1/health");
  await api[op](spec);
  expect(JSON.parse(fetch.mock.calls[2]?.[1].body)).toEqual(spec);
});

it("carries the consolidation preview digest through the Web API", async () => {
  const plan = {
    digest: "a".repeat(64),
    dryRun: true,
    adopted: [],
    reclassified: [],
    removedJobs: [],
    removedRuns: [],
    leftovers: [],
  };
  const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify(plan)));
  vi.stubGlobal("fetch", fetch);
  const preview = await api.benchConsolidate("target", { sources: ["source"] });
  fetch.mockResolvedValue(new Response(JSON.stringify({ ...plan, dryRun: false })));
  await api.benchConsolidate("target", {
    sources: ["source"],
    dryRun: false,
    expect: preview.digest,
  });
  expect(JSON.parse(fetch.mock.calls[1]?.[1].body)).toEqual({
    sources: ["source"],
    dryRun: false,
    expect: plan.digest,
  });
});

it("loads every cursor page instead of silently capping the run list", async () => {
  const runs = Array.from({ length: 1125 }, (_, i) => ({ id: `run-${i}` }));
  const cursor = { id: "run-999", createdAt: "2026-10-16T00:00:00.000Z" };
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(
      new Response(JSON.stringify({ runs: runs.slice(0, 1000), next: cursor })),
    )
    .mockResolvedValueOnce(new Response(JSON.stringify({ runs: runs.slice(1000), next: null })));
  vi.stubGlobal("fetch", fetch);
  expect(await api.allRuns()).toEqual(runs);
  expect(fetch).toHaveBeenCalledTimes(2);
  const url = new URL(fetch.mock.calls[1]?.[0], "http://orbit.test");
  expect(JSON.parse(url.searchParams.get("before") ?? "")).toEqual(cursor);
});

it("passes cancellation through conversation and Trial reads, including raw files", async () => {
  const controller = new AbortController();
  const fetch = vi.fn().mockImplementation(async (_url: string, init: RequestInit) => {
    expect(init.signal).toBe(controller.signal);
    return new Response("null");
  });
  vi.stubGlobal("fetch", fetch);
  const signal = controller.signal;
  await api.run("run", signal);
  await api.benchJob("job", signal);
  await api.artifacts("run", signal);
  await api.session("run", signal);
  await api.trajectory("run", signal);
  await api.environment("run", "conversation.json", "conversation", "solve", signal);
  expect(await readRunFile("run", "conversation.json", "the conversation", 1024, signal)).toBe(
    "null",
  );
  expect(fetch).toHaveBeenCalledTimes(7);
});

it("encodes artifact directory scope while preserving cancellation", async () => {
  const fetch = vi
    .fn()
    .mockResolvedValue(new Response(JSON.stringify({ files: [], truncated: false })));
  vi.stubGlobal("fetch", fetch);
  const signal = new AbortController().signal;
  await api.artifacts("run/name", signal, "warm/0002/output/some folder");
  expect(fetch.mock.calls[0]?.[0]).toBe(
    "/api/v1/runs/run%2Fname/artifacts?path=warm%2F0002%2Foutput%2Fsome%20folder",
  );
  expect(fetch.mock.calls[0]?.[1].signal).toBe(signal);
});

it("propagates aborted response-body reads without wrapping them as HTTP failures", async () => {
  const aborted = new DOMException("Cancelled body", "AbortError");
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.reject(aborted),
      text: () => Promise.reject(aborted),
    }),
  );
  await expect(api.session("run")).rejects.toBe(aborted);
  await expect(readRunFile("run", "conversation.json", "the conversation")).rejects.toBe(aborted);
});

it("reads exact task files without cache and requests generated partition contents explicitly", async () => {
  const input = { content: "\uFEFFclick\r\n", sha256: "a".repeat(64) };
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(new Response(JSON.stringify(input)))
    .mockResolvedValueOnce(new Response(JSON.stringify({ out: "/tmp/split" })));
  vi.stubGlobal("fetch", fetch);
  expect(await api.benchTaskFile("job/name")).toEqual(input);
  expect(fetch.mock.calls[0]?.[0]).toBe("/api/v1/bench/jobs/job%2Fname/tasks-file");
  expect(fetch.mock.calls[0]?.[1].cache).toBe("no-store");
  await api.benchSplit("fixture", {
    evolve: 0.6,
    gate: 0.2,
    final: 0.2,
    seed: 42,
    out: "/tmp/split",
    includeContent: true,
  });
  expect(JSON.parse(fetch.mock.calls[1]?.[1].body).includeContent).toBe(true);
});

it("can fetch one saved report revision without loading the full history", async () => {
  const fetch = vi.fn(() => Promise.resolve(Response.json({ reports: [] })));
  vi.stubGlobal("fetch", fetch);
  expect(await api.benchReports("sample", undefined, "3")).toEqual([]);
  expect(fetch).toHaveBeenCalledWith(
    "/api/v1/bench/jobs/sample/reports?revision=3",
    expect.anything(),
  );
});

it("reads the ATIF pinned by each report for the same solve and never falls back to the live Run", async () => {
  const ref = { job: "job", trial: "trial", report: 1 };
  const page = (reportRevision: number, pinned = true) =>
    Response.json({
      job: ref.job,
      reportRevision,
      samples: [
        {
          trial: ref.trial,
          evidence: {
            agent_trajectory: {
              run: "solve",
              pinned,
              status: "available",
              content: { session_id: `version-${reportRevision}` },
            },
          },
        },
      ],
    });
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(page(1))
    .mockResolvedValueOnce(page(2))
    .mockResolvedValueOnce(page(1, false))
    .mockResolvedValueOnce(page(2));
  vi.stubGlobal("fetch", fetch);
  for (const report of [1, 2]) {
    const trace = await api.trajectory("solve", undefined, { ...ref, report });
    expect(trace?.session_id).toBe(`version-${report}`);
    expect(JSON.parse(fetch.mock.calls[report - 1]?.[1].body)).toMatchObject({
      job: ref.job,
      reportRevision: report,
      trials: [ref.trial],
      include: ["agent_trajectory"],
      content: true,
    });
  }
  await expect(api.trajectory("solve", undefined, ref)).rejects.toThrow("did not pin");
  await expect(api.trajectory("solve", undefined, ref)).rejects.toThrow(
    "report sample is unavailable",
  );
  expect(fetch.mock.calls.map(([url]) => url)).toEqual(Array(4).fill("/api/v1/evidence/query"));
});

it("picks the report recording by Run, path and kind when phases share a filename", async () => {
  const ref = { job: "job", trial: "trial", report: 1 };
  const fetch = vi.fn().mockResolvedValueOnce(
    Response.json({
      job: ref.job,
      reportRevision: ref.report,
      samples: [
        {
          trial: ref.trial,
          evidence: {
            environment_trajectory: {
              files: ["solve", "verify"].map((run) => ({
                run,
                path: "trace.json",
                kind: "gui",
                status: "available",
                content: { steps: [run] },
              })),
            },
          },
        },
      ],
    }),
  );
  vi.stubGlobal("fetch", fetch);
  const trace = await api.environment("verify", "trace.json", "gui", "solve", undefined, ref);
  expect(trace.steps).toEqual(["verify"]);
  expect(JSON.parse(fetch.mock.calls[0]?.[1].body)).toMatchObject({
    reportRevision: 1,
    trials: ["trial"],
    include: ["environment_trajectory"],
    content: true,
  });
});

it("sends SSH aliases and uses identical assignment bodies for previews and updates", async () => {
  const fetch = vi.fn().mockImplementation(async () => new Response("{}"));
  vi.stubGlobal("fetch", fetch);
  const target = { mode: "target" as const, node: "worker", gpuIds: ["GPU-0", "GPU-1"] };
  const signal = new AbortController().signal;
  await api.nodeAdd("worker");
  await api.nodeAdd("observer", true);
  await api.previewPlacement("task+1", target, signal);
  await api.place("task+1", target);
  expect(
    fetch.mock.calls.map(([url, options]) => [url, options.method, JSON.parse(options.body)]),
  ).toEqual([
    ["/api/v1/cluster/nodes", "POST", { host: "worker" }],
    ["/api/v1/cluster/nodes", "POST", { host: "observer", observeOnly: true }],
    ["/api/v1/runs/task%2B1/placement/check", "POST", target],
    ["/api/v1/runs/task%2B1/placement", "PUT", target],
  ]);
  expect(fetch.mock.calls[2]?.[1].signal).toBe(signal);
});
