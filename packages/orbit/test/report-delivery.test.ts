import { Command } from "commander";
import { Hono } from "hono";
import { afterEach, expect, it, vi } from "vitest";
import { registerBenchJobs } from "../src/cli/bench-jobs.ts";
import { OrbitClient } from "../src/client/index.ts";
import { API_PREFIX, type BenchReport } from "../src/contracts/index.ts";
import type { AppDeps } from "../src/daemon/app.ts";
import { errorResponse } from "../src/daemon/http.ts";
import { registerBenchRoutes } from "../src/daemon/routes/bench.ts";

const first: BenchReport = {
  jobId: "job",
  revision: 1,
  reason: "finished",
  createdAt: "2026-12-15T00:00:00Z",
  planDigest: "digest",
  aggregator: "mean",
  metric: "score",
  official: null,
  methods: [],
};
const latest = { ...first, revision: 2, deliverable: true };
const client = new OrbitClient({ url: "http://orbit.test", token: "fixture", pid: 1 });
afterEach(() => vi.unstubAllGlobals());

async function report(...selector: string[]) {
  const program = new Command();
  const print = vi.fn();
  registerBenchJobs(program, async () => client, print);
  await program.parseAsync(["report", "job", ...selector, "--json"], { from: "user" });
  return print.mock.calls[0]?.[1];
}

it("reads current and explicit revisions without loading history or serving stale results", async () => {
  const bench = {
    reports: vi.fn(() => [first, latest]),
    report: vi.fn((_id: string, revision?: number) =>
      revision === undefined ? latest : revision === 1 ? first : null,
    ),
  };
  const api = new Hono().basePath(API_PREFIX);
  api.onError((err, c) => errorResponse(c, err));
  registerBenchRoutes(api, { bench } as unknown as AppDeps);
  vi.stubGlobal("fetch", (url: string) => api.request(url));
  expect(await report("--latest")).toEqual(latest);
  expect(bench.report).toHaveBeenCalledWith("job", undefined);
  expect(await report("-r", "1")).toEqual(first);
  expect(bench.report).toHaveBeenCalledWith("job", 1);
  await expect(report("--revision", "3")).rejects.toThrow("no revision 3");
  bench.report.mockReturnValueOnce(null);
  expect(await report("--latest")).toBeNull();
  expect(bench.reports).not.toHaveBeenCalled();
  expect(await report()).toEqual([first, latest]);
  expect(bench.reports).toHaveBeenCalledTimes(1);
  await expect(report("--latest", "-r", "1")).rejects.toThrow("mutually exclusive");
  await expect(client.benchReport("job", 0)).rejects.toThrow("positive integer");
});

it("selects the requested revision when an older daemon returns the whole list", async () => {
  vi.stubGlobal("fetch", () => Response.json({ reports: [first, latest] }));
  expect(await report("--latest")).toEqual(latest);
  expect(await report("--revision", "1")).toEqual(first);
  await expect(report("--revision", "3")).rejects.toThrow("no revision 3");
});
