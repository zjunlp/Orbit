import { expect, it, vi } from "vitest";
import { api, type MethodLine, type MethodRevisionEntry } from "../src/lib/api.ts";
import { linkedMethods } from "../src/pages/bench/conditions.ts";
import { benchmarkSeries, compareHref, resultHref } from "../src/pages/Configurations.tsx";

vi.mock("../src/lib/router.ts", () => ({
  useLocation: () => ({ query: new URLSearchParams(), path: "/configurations" }),
  setQuery: vi.fn(),
  onLinkClick: vi.fn(),
}));

it("keeps changed benchmark conditions and regression subsets out of the full-set trend", () => {
  const results = [
    { job: "old-full", benchmark: "b", condition: "v1", taskSet: "full", at: "01" },
    { job: "new-full", benchmark: "b", condition: "v1", taskSet: "full", at: "04" },
    { job: "subset", benchmark: "b", condition: "v1", taskSet: "subset", at: "02" },
    { job: "new-benchmark", benchmark: "b", condition: "v2", taskSet: "full", at: "03" },
    { job: "other", benchmark: "other", condition: "v1", taskSet: "full", at: "05" },
  ];
  const line = { revisions: [{ revision: "r", results }] } as unknown as MethodLine;
  expect(benchmarkSeries(line, "b", "v1", "full").map(({ x }) => x.job)).toEqual([
    "old-full",
    "new-full",
  ]);
  expect(benchmarkSeries(line, "b", "v1", "subset").map(({ x }) => x.job)).toEqual(["subset"]);
});

it("links frozen results to their saved report and live results to the evaluation", () => {
  const result = { job: "j-a", reportRevision: 2 } as MethodRevisionEntry["results"][number];
  expect(resultHref(result)).toBe("/bench/j-a?report=2");
  expect(resultHref({ ...result, reportRevision: null })).toBe("/bench/j-a");
});

it("requests just the two configurations from a history link in evaluation order", async () => {
  const result = {
    job: "new",
    method: "candidate",
    versus: { job: "old", method: "baseline" },
  } as MethodRevisionEntry["results"][number];
  const q = new URL(compareHref(result, true), "http://localhost").searchParams;
  expect(q.get("change")).toBe("regressed");
  const ids = ["new", "old"];
  const methods = linkedMethods(ids, q);
  expect(methods).toEqual(["candidate", "baseline"]);
  const columns = ids.map((jobId, i) => ({ jobId, method: methods?.[i] }));
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ columns }))
    .mockResolvedValueOnce(
      Response.json({ columns: [...columns, { jobId: "new", method: "other" }] }),
    )
    .mockResolvedValueOnce(
      Response.json({ columns: [columns[1], { jobId: "new", method: "other" }] }),
    );
  vi.stubGlobal("fetch", fetch);
  try {
    await api.benchCompare(ids, undefined, methods ?? undefined);
    const url = new URL(fetch.mock.calls[0]?.[0], "http://localhost");
    expect(url.searchParams.get("jobs")).toBe("new,old");
    expect(url.searchParams.getAll("method")).toEqual(["candidate", "baseline"]);
    for (let i = 0; i < 2; i++)
      await expect(api.benchCompare(ids, undefined, methods ?? undefined)).rejects.toThrow(
        /selected configurations/,
      );
  } finally {
    vi.unstubAllGlobals();
  }
});

it("distinguishes ordinary comparisons from broken configuration links", () => {
  const q = new URLSearchParams("jobs=old,new&baseline=a&target=b");
  expect(linkedMethods(["old", "new"], q)).toBeUndefined();
  q.set("baselineJob", "old");
  expect(linkedMethods(["old", "new"], q)).toBeNull();
  q.set("baselineMethod", "same");
  q.set("targetJob", "new");
  q.set("targetMethod", "same");
  expect(linkedMethods(["old", "new"], q)).toEqual(["same", "same"]);
  expect(linkedMethods(["old", "other"], q)).toBeNull();
  expect(linkedMethods(["old", "new", "other"], q)).toBeNull();
  q.append("targetMethod", "other");
  expect(linkedMethods(["old", "new"], q)).toBeNull();
});
