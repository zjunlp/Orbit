// Real Commander and OrbitClient, with synthetic paginated HTTP responses.
import { Command } from "commander";
import { afterEach, expect, it, vi } from "vitest";
import type { Print } from "../src/cli/auth.ts";
import { registerBench } from "../src/cli/bench.ts";
import * as confirmation from "../src/cli/confirm.ts";
import { compactTable } from "../src/cli/format.ts";
import { OrbitClient } from "../src/client/index.ts";
import { BenchJobDetail, BenchJobList, BenchJobSummaryList } from "../src/contracts/index.ts";

const createdAt = "2026-12-23T00:00:00Z";
const next = { id: "recent", createdAt };
const history = BenchJobList.parse({
  jobs: ["recent", "older"].map((id) => ({
    id,
    createdAt,
    endedAt: createdAt,
    state: "done",
    folder: id === "recent" ? "study-other" : "study/nested",
    spec: {
      benchmark: "demo",
      name: `example ${id}`,
      tasks: ["addition"],
      methods: [{ name: "empty", agent: "empty" }],
    },
    summary: [
      {
        method: "empty",
        trials: 2,
        valid: 2,
        invalid: 0,
        unknown: 0,
        pending: 0,
        metrics: { score: { mean: 0, se: null, ci: null, tasks: 1, trials: 2 } },
      },
    ],
  })),
});

const expectedTable = compactTable([
  ["ID", "STATE", "BENCHMARK", "NAME", "METRIC", "METHODS"],
  ["recent", "done", "demo", "example recent", "Score", "empty 0.0% (2/2 valid)"],
  ["older", "done", "demo", "example older", "Score", "empty 0.0% (2/2 valid)"],
]);

function fixture() {
  const client = new OrbitClient({ url: "http://orbit.test", token: "fixture", pid: 0 });
  const queries: URLSearchParams[] = [];
  vi.stubGlobal("fetch", async (input: string) => {
    const url = new URL(input);
    expect(url.pathname).toBe("/api/v1/bench/jobs");
    const query = url.searchParams;
    queries.push(query);
    const second = query.has("before");
    const page = { jobs: [history.jobs[second ? 1 : 0]], next: second ? null : next };
    return Response.json(query.get("view") === "summary" ? BenchJobSummaryList.parse(page) : page);
  });
  const run = async (...args: string[]) => {
    const print = vi.fn<Print>();
    const program = new Command().exitOverride();
    registerBench(program, async () => client, print);
    await program.parseAsync(["bench", ...args], { from: "user" });
    const call = print.mock.calls[0];
    if (!call) throw new Error("expected command output");
    return call[0] ? call[1] : call[2]();
  };
  return { client, queries, run };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("binds a typed deletion to the unique Runs shown, including shared and prior attempts", async () => {
  const { client, run } = fixture();
  const detail = BenchJobDetail.parse({
    job: history.jobs[0],
    summary: [],
    trials: [1, 2].map((seed) => ({
      id: `trial-${seed}`,
      jobId: "recent",
      task: "addition",
      method: "empty",
      seed,
      state: "done",
      createdAt,
      endedAt: createdAt,
      solveRunId: "shared",
      verifyRunId: `verify-${seed}`,
      outcome: null,
      priorAttempts: [{ solveRunId: "old", verifyRunId: "old-grader", history: [], outcome: null }],
    })),
  });
  const get = vi.spyOn(client, "benchJob").mockResolvedValue(detail);
  const remove = vi
    .spyOn(client, "benchDeleteJob")
    .mockResolvedValue({ deleted: [], leftovers: [] });
  const confirm = vi.spyOn(confirmation, "confirmTyped").mockResolvedValue();
  await run("rm-job", "recent");
  expect(confirm).toHaveBeenCalledWith(expect.stringContaining("2 trial(s), 5 run(s)"), "recent");
  expect(remove).toHaveBeenCalledWith("recent", {
    expectedTrials: 2,
    expectedRuns: ["shared", "verify-1", "old", "old-grader", "verify-2"],
  });
  await run("rm-job", "recent", "--yes");
  expect(get).toHaveBeenCalledTimes(1);
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(remove).toHaveBeenLastCalledWith("recent", undefined);
});

it("uses summaries for every text page without changing filters, cursors or the table", async () => {
  const { run, queries } = fixture();
  const output = await run("jobs", "--all", "--limit=1", "--search=example", "--state=done");
  expect(output).toBe(expectedTable);
  const params = { limit: "1", search: "example", state: "done", view: "summary" };
  expect(queries.map((query) => Object.fromEntries(query))).toEqual([
    params,
    { ...params, before: expect.any(String) },
  ]);
  expect(JSON.parse(queries[1]?.get("before") ?? "null")).toEqual(next);
});

it("keeps complete records for JSON, page envelopes and existing client calls", async () => {
  const { client, queries, run } = fixture();
  expect(await run("jobs", "--all", "--json")).toEqual(history.jobs);
  expect(await run("jobs", "--page")).toEqual({ jobs: [history.jobs[0]], next });
  const { benchJobsPage } = client;
  expect(() => benchJobsPage({ limit: -1 })).toThrow();
  expect((await benchJobsPage()).jobs[0]?.spec.tasks).toEqual(["addition"]);
  expect((await client.benchJobs())[0]?.spec.tasks).toEqual(["addition"]);
  expect(queries.every((query) => !query.has("view"))).toBe(true);
});

it("reads a full legacy response when the daemon ignores the summary view", async () => {
  const { run } = fixture();
  vi.stubGlobal("fetch", async () => Response.json(history));
  expect(await run("jobs")).toBe(expectedTable);
  await expect(run("jobs", "--all")).rejects.toThrow("cannot query evaluation history");
});

it("scans folder pages as summaries before requesting the selected configurations", async () => {
  const { client, queries, run } = fixture();
  const config = vi
    .spyOn(client, "benchExperimentConfig")
    .mockRejectedValue(new Error("fixture export failure"));
  await expect(run("export-config", "--folder", "study")).rejects.toThrow("fixture export failure");
  expect(config).toHaveBeenCalledWith(["older"]);
  expect(queries.map((q) => q.get("view"))).toEqual(["summary", "summary"]);
});
