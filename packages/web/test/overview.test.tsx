import { BenchJobSummaryList } from "@zjunlp/orbit/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import { api } from "../src/lib/api.ts";
import { matchesTaxonomy, readTaxonomyFilters } from "../src/lib/taxonomy.ts";
import { useAsync } from "../src/lib/use.ts";
import {
  Overview,
  OverviewTaxonomy,
  overviewDimensions,
  overviewJobs,
  taxonomyOverviewHref,
} from "../src/pages/Overview.tsx";
import { conversationJob } from "./fixtures/conversation.ts";

it("checks only remaining activity slots for running and verifying jobs beyond recent history", async () => {
  const job = { ...conversationJob().job, summary: [] };
  const recent = Array.from({ length: 4 }, (_, i) => ({
    ...job,
    id: `running-${i}`,
    state: "running" as const,
  }));
  const before = { id: "recent", createdAt: job.createdAt };
  const fetch = vi
    .spyOn(api, "benchJobSummaries")
    .mockResolvedValueOnce({ jobs: recent, next: before })
    .mockResolvedValueOnce({ jobs: [{ ...job, id: "old-running", state: "running" }], next: null })
    .mockResolvedValueOnce({ jobs: [], next: null });
  try {
    const signal = new AbortController().signal;
    const list = await overviewJobs(signal);
    expect(list.jobs.at(-1)?.id).toBe("old-running");
    expect(fetch.mock.calls.map(([filter]) => filter)).toEqual([
      {},
      { state: "running", before, limit: 1 },
      { state: "verifying", before, limit: 1 },
    ]);
    fetch.mockImplementation(async (_filter, _signal, previous) => {
      if (!previous) throw new Error("lost the previous summary page");
      return previous;
    });
    const same = await overviewJobs(signal, list);
    expect(same.jobs).toEqual(list.jobs);
    expect(fetch.mock.calls.slice(3).map(([, , previous]) => previous)).toEqual([
      list.page,
      ...(list.older ?? []),
    ]);
  } finally {
    fetch.mockRestore();
  }
});

vi.mock("../src/lib/use.ts", () => ({ useAsync: vi.fn(), usePageVisible: () => true }));
vi.mock("../src/lib/runs-store.ts", () => ({
  useRuns: () => [],
  useRunsState: () => ({ loaded: true, connected: true, refreshing: false, error: null }),
  reloadRuns: vi.fn(),
}));
vi.mock("../src/lib/router.ts", () => ({
  useLocation: () => ({ query: new URLSearchParams(), path: "/" }),
  setQuery: vi.fn(),
  navigate: vi.fn(),
  onLinkClick: vi.fn(),
}));
const loaded = (data: unknown, error: string | null = null, loading = false) => ({
  data,
  error,
  loading,
  reload: vi.fn(),
});
beforeEach(() => vi.mocked(useAsync).mockReset());
const emptyCatalog = { entries: [], supported: [] };
function render(
  catalog = loaded(emptyCatalog),
  methods = loaded({ methods: [] }),
  jobs = loaded({ jobs: [] }),
) {
  vi.mocked(useAsync)
    .mockReturnValueOnce(catalog)
    .mockReturnValueOnce(loaded({ agents: [], external: [] }))
    .mockReturnValueOnce(methods)
    .mockReturnValueOnce(jobs);
  return renderToStaticMarkup(<Overview />);
}
it("uses summary method types and excludes calibrations from evaluation progress and review", () => {
  const { job } = conversationJob();
  const summary = [
    { method: "test", trials: 1, invalid: 1, unknown: 0, valid: 0, pending: 0, metrics: {} },
  ];
  const spec = { ...job.spec, methods: [{ name: "test", agent: "custom" }] };
  const { jobs } = BenchJobSummaryList.parse({
    jobs: [
      { ...job, id: "calibration", spec: { ...spec, calibration: { noOracle: ["one"] } }, summary },
      { ...job, id: "evaluation", spec, summary },
    ],
  });
  const calibration = render(undefined, undefined, loaded({ jobs: jobs.slice(0, 1) }));
  expect(calibration).toContain("0/4 complete");
  expect(calibration).not.toContain("calibration?result=issues");
  const withEvaluation = render(undefined, undefined, loaded({ jobs }));
  expect(withEvaluation).toContain("1/4 complete");
  expect(withEvaluation).toContain("evaluation?result=issues");
});

it("keeps activity visible when the catalog fails without inventing an empty library", () => {
  const html = render(loaded(undefined, "Catalog unavailable"));
  expect(html).toContain("Catalog unavailable");
  expect(html).toContain("Retry");
  expect(html).toContain("Nothing running.");
  expect(html).not.toContain("0</b> local setups");
});
it("prevents duplicate retries while the catalog request is still in flight", () => {
  const html = render(loaded(undefined, "Catalog unavailable", true));
  expect(html).toContain('disabled=""');
  expect(html).toContain("Retrying…");
});
it("keeps loaded data visible with a stale-data warning on refresh failure", () => {
  const html = render(loaded(emptyCatalog, "Connection lost"));
  expect(html).toContain("Showing the last loaded data.");
  expect(html).toContain("Getting started");
});
it("does not present pending configurations as zero versions", () => {
  const html = render(loaded(emptyCatalog), { ...loaded(undefined), loading: true });
  expect(html).toContain("Activity on this node");
  expect(html).not.toContain("0 named configurations");
});

it("waits for evaluations before treating the workspace as idle or free of issues", () => {
  const html = render(undefined, undefined, { ...loaded(undefined), loading: true });
  expect(html).toContain("Loading evaluations");
  expect(html).not.toContain("Nothing running.");
  expect(html).not.toContain("No invalid or unknown trials");
});

it("uses each comparison's metric unit and improvement direction", () => {
  const html = render(
    loaded(emptyCatalog),
    loaded({
      methods: [
        {
          name: "candidate",
          agents: ["codex"],
          revisions: [
            {
              revision: "bbbbbbbbbbbb",
              lineage: null,
              results: [
                {
                  job: "next",
                  benchmark: "latency-check",
                  at: "2026-11-06T00:00:00Z",
                  condition: "condition",
                  taskSet: "tasks",
                  metric: {
                    name: "latency",
                    label: "Latency",
                    unit: "s",
                    higherIsBetter: false,
                    primary: true,
                  },
                  versus: {
                    revision: "aaaaaaaaaaaa",
                    pairedTasks: 3,
                    subset: false,
                    diff: { mean: 2, ci: [1, 3] },
                  },
                },
              ],
            },
          ],
        },
      ],
    }),
  );
  expect(html).toContain("delta-down");
  expect(html).toContain("Latency");
  expect(html).toContain("+2 s");
  expect(html).toContain("metric=latency");
  expect(html).toContain("c=condition");
});

const robot = {
  id: "robot",
  taxonomyGroups: [
    {
      label: "Control",
      taxonomy: {
        domains: ["robotics"],
        taskTypes: ["manipulation"],
        targets: ["control"],
        modalities: ["image"],
        interfaces: ["physical-control"],
        platforms: ["simulation"],
        world: ["controlled"],
        feedback: ["step"],
        participants: [],
        scoringEvidence: ["final-state"],
        scoringMethods: ["rule-check"],
      },
    },
  ],
};
const mixed = {
  id: "mixed",
  taxonomyGroups: [
    {
      label: "Science",
      taxonomy: {
        domains: ["science"],
        taskTypes: ["analysis"],
        targets: ["reasoning"],
        modalities: ["text"],
        interfaces: ["terminal"],
        platforms: ["software-system"],
        world: ["controlled"],
        feedback: ["none"],
        participants: [],
        scoringEvidence: ["artifact"],
        scoringMethods: ["execution-test"],
      },
    },
    {
      label: "Browser",
      taxonomy: {
        domains: ["software"],
        taskTypes: ["repair"],
        targets: ["tool-use"],
        modalities: ["image"],
        interfaces: ["gui"],
        platforms: ["browser"],
        world: ["live"],
        feedback: ["step"],
        participants: ["simulated-user"],
        scoringEvidence: ["final-state"],
        scoringMethods: ["rule-check"],
      },
    },
  ],
};
const unknown = { id: "unknown", taxonomyGroups: [{ label: "Unannotated", taxonomy: {} }] };

it("shows product families independently from repeated local registrations", () => {
  const html = render(
    loaded({
      supported: [robot, mixed, robot],
      entries: Array.from({ length: 5 }, () => ({ calibrations: [], methods: [] })),
    }),
  );
  expect(html).toContain("<b>2</b><span>benchmark families</span>");
  expect(html).toContain("<b>5</b> local setups");
  expect(html).not.toMatch(/C[1-7] |\/7 categories|By category/);
  expect(html).toContain("mode=local");
  expect(html).toContain("dimension=domain");
});

it("counts known profile values once per family and keeps absent values explicit", () => {
  const dimensions = overviewDimensions([robot, robot, mixed, unknown]);
  expect(dimensions).toHaveLength(6);
  const domains = dimensions.find((g) => g.id === "domain")?.fields[0]?.values;
  expect(domains?.find((v) => v.value === "robotics")?.count).toBe(1);
  expect(domains?.find((v) => v.value === "science")?.count).toBe(1);
  expect(domains?.some((v) => v.value === "unlabeled")).toBe(false);
  const participants = dimensions
    .find((g) => g.id === "environment")
    ?.fields.find((f) => f.field === "participants")?.values;
  expect(participants?.find((v) => v.value === "__none__")?.count).toBe(2);
  expect(participants?.find((v) => v.value === "simulated-user")?.count).toBe(1);
  expect(
    overviewDimensions([unknown])
      .flatMap((g) => g.fields)
      .every((f) => !f.values.length),
  ).toBe(true);
});

it("links six dimensions and their values to the same product filters used by Benchmarks", () => {
  const products = [robot, robot, mixed, unknown];
  for (const group of overviewDimensions(products)) {
    const groupUrl = new URL(taxonomyOverviewHref(group.id), "http://orbit.local");
    expect(groupUrl.searchParams.get("dimension")).toBe(group.id);
    for (const field of group.fields)
      for (const value of field.values) {
        const url = new URL(
          taxonomyOverviewHref(group.id, field.field, value.value),
          "http://orbit.local",
        );
        expect(url.pathname).toBe("/benchmarks");
        expect(url.searchParams.has("mode")).toBe(false);
        expect(url.searchParams.has("category")).toBe(false);
        expect(url.searchParams.has("domain")).toBe(false);
        const shown = products.filter((p) =>
          matchesTaxonomy(p, readTaxonomyFilters(url.searchParams)),
        );
        expect(new Set(shown.map((p) => p.id)).size).toBe(value.count);
      }
  }
  const html = renderToStaticMarkup(<OverviewTaxonomy products={products} />);
  expect(html.match(/class="overview-dimension"/g)).toHaveLength(6);
  for (const label of [
    "Domain",
    "Task type",
    "Evaluation target",
    "Interface &amp; modality",
    "Environment &amp; interaction",
    "Scoring",
  ])
    expect(html).toContain(`<h3>${label}</h3>`);
  expect(html).toContain("GUI interaction");
  expect(html).toContain("scoringMethods=rule-check");
  expect(html).toContain("Counts describe the product library and may overlap");
});
