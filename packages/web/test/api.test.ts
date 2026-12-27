import { afterEach, expect, it, vi } from "vitest";
import { api } from "../src/lib/api.ts";
import { readRunFile } from "../src/lib/run-file.ts";

afterEach(() => vi.unstubAllGlobals());

it("reuses a full evaluation only with its matching ID and response validator", async () => {
  const headers = { ETag: 'W/"detail"' };
  const detail = { job: { id: "A" }, trials: [] };
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json(detail, { headers }))
    .mockResolvedValueOnce(new Response(null, { status: 304, headers }))
    .mockResolvedValueOnce(new Response(null, { status: 304, headers: { ETag: '"other"' } }))
    .mockResolvedValueOnce(Response.json(detail))
    .mockResolvedValueOnce(Response.json(detail, { headers: { ETag: "invalid" } }))
    .mockResolvedValueOnce(new Response(null, { status: 304 }));
  vi.stubGlobal("fetch", fetch);
  const signal = new AbortController().signal;
  const initial = await api.refreshJob("A", signal);
  expect(await api.refreshJob("A", signal, initial)).toBe(initial);
  await expect(api.refreshJob("A", signal, initial)).rejects.toMatchObject({ status: 304 });
  await expect(api.refreshJob("B", signal, initial)).rejects.toThrow(/selected evaluation/);
  const legacy = await api.refreshJob("A", signal, initial);
  expect(legacy.etag).toBeNull();
  await expect(api.refreshJob("A", signal, legacy)).rejects.toMatchObject({ status: 304 });
  expect(
    fetch.mock.calls.map(([, init]) => new Headers(init?.headers).get("If-None-Match")),
  ).toEqual([null, headers.ETag, headers.ETag, null, headers.ETag, null]);
});

it("does not fall back to unconditional deletion if the job changed or the route is unavailable", async () => {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json({ error: "Changed" }, { status: 409 }))
    .mockResolvedValueOnce(Response.json({ error: "Not found" }, { status: 404 }));
  vi.stubGlobal("fetch", fetch);
  const expected = { expectedRuns: ["first", "second"], expectedTrials: 1 };
  await expect(api.benchDeleteJob("a/b", expected)).rejects.toMatchObject({ status: 409 });
  await expect(api.benchDeleteJob("a/b", expected)).rejects.toMatchObject({ status: 404 });
  expect(fetch).toHaveBeenCalledTimes(2);
  for (const [url, init] of fetch.mock.calls) {
    expect(url).toBe("/api/v1/bench/jobs/a%2Fb/delete");
    expect(init).toMatchObject({ method: "POST", body: JSON.stringify(expected) });
  }
});

it("revalidates only the last successful comparison for the same ordered jobs", async () => {
  const tag = 'W/"first"';
  const columns = [{ jobId: "A" }, { jobId: "A" }, { jobId: "B" }];
  const headers = { ETag: tag };
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json({ columns }, { headers }))
    .mockResolvedValueOnce(new Response(null, { status: 304, headers }))
    .mockResolvedValueOnce(Response.json({ columns }, { headers: { ETag: '"second"' } }))
    .mockResolvedValueOnce(Response.json({ columns: columns.toReversed() }))
    .mockResolvedValueOnce(Response.json({ columns: columns.toReversed() }));
  vi.stubGlobal("fetch", fetch);
  const signal = new AbortController().signal;
  const first = await api.benchCompare(["A", "B"], signal);
  expect(first.etag).toBe(tag);
  const same = await api.benchCompare(["A", "B"], signal, first);
  expect(same.value).toBe(first.value);
  const next = await api.benchCompare(["A", "B"], signal, same);
  expect(next.value).not.toBe(first.value);
  expect(next.etag).toBe('"second"');
  const legacy = await api.benchCompare(["B", "A"], signal, next);
  expect(legacy.etag).toBeNull();
  await api.benchCompare(["B", "A"], signal, legacy);
  expect(
    fetch.mock.calls.map(([, init]) => new Headers(init?.headers).get("If-None-Match")),
  ).toEqual([null, tag, tag, null, null]);
  for (const [, init] of fetch.mock.calls) {
    expect(init?.cache).toBe("no-store");
    expect(init?.signal).toBe(signal);
  }
});

it("rejects unsolicited or mismatched comparison replies without caching a different job", async () => {
  const columns = [{ jobId: "A" }];
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json({ columns }, { headers: { ETag: "invalid" } }))
    .mockResolvedValueOnce(new Response(null, { status: 304 }))
    .mockResolvedValueOnce(Response.json({ columns }, { headers: { ETag: '"valid"' } }))
    .mockResolvedValueOnce(new Response(null, { status: 304, headers: { ETag: '"other"' } }))
    .mockResolvedValueOnce(new Response(null, { status: 304 }))
    .mockResolvedValueOnce(Response.json({ columns, jobs: [{ id: "B" }] }))
    .mockResolvedValueOnce(Response.json({ columns }));
  vi.stubGlobal("fetch", fetch);
  const invalid = await api.benchCompare(["A"]);
  expect(invalid.etag).toBeNull();
  await expect(api.benchCompare(["A"], undefined, invalid)).rejects.toMatchObject({ status: 304 });
  const valid = await api.benchCompare(["A"]);
  await expect(api.benchCompare(["A"], undefined, valid)).rejects.toMatchObject({ status: 304 });
  await expect(api.benchCompare(["B"], undefined, valid)).rejects.toMatchObject({ status: 304 });
  await expect(api.benchCompare(["A"])).rejects.toThrow(/selected evaluations/);
  await expect(api.benchCompare(["B"])).rejects.toThrow(/selected evaluations/);
});

it("uses older storage reads only on 404 or the Orbit entry page", async () => {
  const html = (body: string, status = 200) =>
    new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8" } });
  const entry = '<!doctype html><title>Orbit</title><div id="root"></div>';
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(html(entry))
    .mockResolvedValueOnce(html(entry, 503))
    .mockResolvedValueOnce(html("<title>Sign in</title>"))
    .mockResolvedValueOnce(Response.json(null))
    .mockResolvedValueOnce(Response.json({ error: "Access denied" }, { status: 403 }))
    .mockRejectedValueOnce(new Error("Disconnected"));
  vi.stubGlobal("fetch", fetch);
  const signal = new AbortController().signal;
  expect(await api.storage(signal)).toBeNull();
  expect(fetch.mock.calls[0]).toMatchObject(["/api/v1/storage", { signal, cache: "no-store" }]);
  expect(await api.storage()).toBeNull();
  await expect(api.storage()).rejects.toMatchObject({ status: 503 });
  await expect(api.storage()).rejects.toThrow(/unexpected page/);
  await expect(api.storage()).rejects.toThrow(/incomplete/);
  await expect(api.storage()).rejects.toThrow("Access denied");
  await expect(api.storage()).rejects.toThrow("Disconnected");
  expect(fetch).toHaveBeenCalledTimes(7);
});

it("keeps method and evaluation validators local to a metric or filtered page", async () => {
  const headers = { ETag: 'W/"stored"' };
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json({ methods: [] }, { headers }))
    .mockResolvedValueOnce(new Response(null, { status: 304, headers }))
    .mockResolvedValueOnce(Response.json({ methods: [] }))
    .mockResolvedValueOnce(new Response(null, { status: 304 }))
    .mockResolvedValueOnce(Response.json({ jobs: [], next: null }, { headers }))
    .mockResolvedValueOnce(new Response(null, { status: 304 }))
    .mockResolvedValueOnce(new Response(null, { status: 304, headers: { ETag: '"other"' } }))
    .mockResolvedValueOnce(Response.json({ jobs: [], next: null }))
    .mockResolvedValueOnce(Response.json({ jobs: [], next: null }));
  vi.stubGlobal("fetch", fetch);
  const signal = new AbortController().signal;
  const first = await api.methods(undefined, signal);
  expect(await api.methods(undefined, signal, first)).toBe(first);
  const legacy = await api.methods("latency", signal, first);
  await expect(api.methods("latency", signal, legacy)).rejects.toMatchObject({ status: 304 });
  const filter = { search: "α & β", limit: 50 };
  const page = await api.benchJobSummaries(filter, signal);
  expect(await api.benchJobSummaries(filter, signal, page)).toBe(page);
  await expect(api.benchJobSummaries(filter, signal, page)).rejects.toMatchObject({ status: 304 });
  await api.benchJobSummaries({ ...filter, state: "running" }, signal, page);
  await api.benchJobSummaries({ ...filter, before: { id: "a", createdAt: "now" } }, signal, page);
  expect(
    fetch.mock.calls.map(([, init]) => new Headers(init?.headers).get("If-None-Match")),
  ).toEqual([null, headers.ETag, null, null, null, headers.ETag, headers.ETag, null, null]);
});

it("rejects malformed list responses even when the server offers a validator", async () => {
  const headers = { ETag: '"wrong-list"' };
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockResolvedValueOnce(Response.json({ jobs: [] }, { headers }))
      .mockResolvedValueOnce(Response.json({ jobs: null }, { headers })),
  );
  await expect(api.methods()).rejects.toThrow(/list is missing/);
  await expect(api.benchJobSummaries()).rejects.toThrow(/list is missing/);
});

it("paginates evaluation summaries and copyable methods with the same filters", async () => {
  const fetch = vi.fn(async (_path: string, _init: RequestInit) =>
    Response.json({ jobs: [], next: null }),
  );
  vi.stubGlobal("fetch", fetch);
  const signal = new AbortController().signal;
  const filter = {
    limit: 50,
    search: "évaluation 50% & retry",
    state: "verifying" as const,
    before: { createdAt: "2026-10-16T00:00:00Z", id: "job-1000" },
  };
  await api.benchJobSummaries(filter, signal);
  await api.benchJobMethods(filter, signal);
  expect(fetch).toHaveBeenCalledTimes(2);
  for (const [i, [path, init]] of fetch.mock.calls.entries()) {
    const url = new URL(path, "http://orbit.test");
    expect(url.pathname).toBe("/api/v1/bench/jobs");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      ...filter,
      limit: "50",
      before: JSON.stringify(filter.before),
      view: i === 0 ? "summary" : "methods",
    });
    expect(init.signal).toBe(signal);
    expect(init.cache).toBe("no-store");
  }
});

it("aborts a superseded version check before posting the old evaluation inputs", async () => {
  const controller = new AbortController();
  const supported = Promise.withResolvers<Response>();
  const fetch = vi.fn<typeof globalThis.fetch>().mockReturnValueOnce(supported.promise);
  vi.stubGlobal("fetch", fetch);
  const check = api.benchCheck(
    {
      benchmark: "demo",
      methods: [{ name: "a", agent: "codex", auth: "work", agentVersion: "1.2.3" }],
    },
    "",
    controller.signal,
  );
  expect(fetch.mock.calls[0]?.[1]?.signal).toBe(controller.signal);
  controller.abort();
  supported.resolve(Response.json({ checks: ["bench.agentVersion"] }));
  await expect(check).rejects.toMatchObject({ name: "AbortError" });
  expect(fetch).toHaveBeenCalledTimes(1);
});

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
  await api.logs("run", 0, 1, undefined, signal);
  await api.session("run", signal);
  await api.trajectory("run", signal);
  await api.environment("run", "conversation.json", "conversation", "solve", signal);
  expect(await readRunFile("run", "conversation.json", "the conversation", 1024, signal)).toBe(
    "null",
  );
  expect(fetch).toHaveBeenCalledTimes(8);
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

it("counts streamed preview bytes before decoding split UTF-8 characters", async () => {
  const source = new TextEncoder().encode("测🪐");
  const response = () =>
    new Response(
      new ReadableStream({
        start(controller) {
          for (const byte of source) controller.enqueue(Uint8Array.of(byte));
          controller.close();
        },
      }),
    );
  vi.stubGlobal("fetch", vi.fn().mockImplementation(response));
  expect(await readRunFile("run", "results.txt", "the file", source.length)).toBe("测🪐");
  await expect(readRunFile("run", "results.txt", "the file", source.length - 1)).rejects.toThrow(
    /preview limit/,
  );
});

it("rejects a short transfer without treating compressed size as decoded bytes", async () => {
  const headers = { "content-length": "8" };
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockResolvedValueOnce(new Response("part", { headers }))
      .mockResolvedValueOnce(
        new Response("full", { headers: { ...headers, "content-encoding": "gzip" } }),
      ),
  );
  await expect(readRunFile("run", "a.txt", "the file", 8)).rejects.toThrow(/Incomplete transfer/);
  expect(await readRunFile("run", "a.txt", "the file", 4)).toBe("full");
});

it.each([true, false])(
  "cancels oversized preview transfers (content length: %s)",
  async (declared) => {
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        if (!declared) controller.enqueue(new Uint8Array(5));
      },
      cancel,
    });
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          new Response(body, declared ? { headers: { "content-length": "5" } } : undefined),
        ),
    );
    await expect(readRunFile("run", "results.txt", "the file", 4)).rejects.toThrow(/preview limit/);
    expect(cancel).toHaveBeenCalledTimes(1);
  },
);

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

it("reads just the requested Job, including from legacy detail responses", async () => {
  const job = { id: "a/b?view=x&x=2#3", spec: { tasks: ["one"] } };
  const detail = { job, trials: [{ id: "sample" }], summary: [] };
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ job }))
    .mockResolvedValueOnce(Response.json(detail))
    .mockResolvedValueOnce(Response.json({ job: { id: "different" } }))
    .mockResolvedValueOnce(Response.json(detail));
  vi.stubGlobal("fetch", fetch);
  const signal = new AbortController().signal;
  expect(await api.benchJobOnly(job.id, signal)).toEqual(job);
  expect(await api.benchJobOnly(job.id, signal)).toEqual(job);
  await expect(api.benchJobOnly(job.id, signal)).rejects.toThrow(/does not match the link/);
  const path = "/api/v1/bench/jobs/a%2Fb%3Fview%3Dx%26x%3D2%233";
  for (const [url, init] of fetch.mock.calls) {
    expect(url).toBe(`${path}?view=job`);
    expect(init.signal).toBe(signal);
    expect(init.cache).toBe("no-store");
  }
  expect(await api.benchJob(job.id, signal)).toEqual(detail);
  expect(fetch).toHaveBeenNthCalledWith(4, path, expect.objectContaining({ signal }));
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

it("requests version summaries and drops full documents returned by older daemons", async () => {
  const method = { method: "fixture", valid: 5, planned: 6, missing: 1 };
  const version = {
    jobId: "test/job",
    revision: 7,
    reason: "rescore",
    createdAt: "2026-12-01T00:00:00Z",
    planDigest: "fixture",
    deliverable: false,
    methods: [method],
  };
  const legacy = {
    ...version,
    metric: "score",
    methods: [{ ...method, entries: [{ trial: "large" }], costs: [] }],
  };
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ reports: [version] }))
    .mockResolvedValueOnce(Response.json({ reports: [legacy] }));
  vi.stubGlobal("fetch", fetch);
  const signal = new AbortController().signal;
  expect(await api.benchReportVersions("test/job", signal)).toEqual([version]);
  expect(await api.benchReportVersions("test/job", signal)).toEqual([version]);
  expect(fetch).toHaveBeenCalledWith(
    "/api/v1/bench/jobs/test%2Fjob/reports?view=versions",
    expect.objectContaining({ signal, cache: "no-store" }),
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
