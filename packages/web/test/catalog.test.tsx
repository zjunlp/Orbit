import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { CalibrationReport, CatalogEntry } from "../src/lib/api.ts";
import {
  BenchCatalogView,
  CalibrationCell,
  CalibrationDetail,
  SetupEvidence,
  TaskListingStatus,
} from "../src/pages/bench/Catalog.tsx";
import { calState } from "../src/pages/bench/common.tsx";

const state = vi.hoisted(() => ({ query: "", entries: [] as CatalogEntry[] }));
vi.mock("../src/lib/use.ts", async (original) => ({
  ...(await original<typeof import("../src/lib/use.ts")>()),
  useAsync: () => ({
    data: { entries: state.entries, receivedAt: "2026-12-02T00:00:00Z" },
    error: null,
    loading: false,
    reload: vi.fn(),
  }),
}));

vi.mock("../src/lib/router.ts", () => ({
  useLocation: () => ({ query: new URLSearchParams(state.query) }),
  setQuery: vi.fn(),
  onLinkClick: vi.fn(),
}));

const report = (over: Partial<CalibrationReport> = {}): CalibrationReport => ({
  benchmark: "b",
  job: "j1",
  tasks: ["t1", "t2"],
  methods: ["empty", "oracle"],
  seeds: 2,
  phase: "done",
  calibrated: true,
  checks: [
    { name: "evaluation valid", result: "passed", detail: "ok", trials: [] },
    { name: "empty score", result: "not_run", detail: "no expectation", trials: [] },
  ],
  createdAt: "2026-11-05T00:00:00.000Z",
  endedAt: "2026-11-05T00:10:00.000Z",
  source: null,
  ...over,
});
const entry = (calibrations: CalibrationReport[]) =>
  ({
    benchmark: { name: "b" },
    listing: null,
    capabilities: null,
    listingError: null,
    refreshing: false,
    calibrations,
    jobs: 1,
    methods: [],
  }) as unknown as CatalogEntry;

it("distinguishes an official Harbor bridge from a native adapter", () => {
  const setup = entry([]);
  state.entries = [
    {
      ...setup,
      benchmark: {
        ...setup.benchmark,
        adapter: "/fixture/adapter.ts",
        config: { runtime: "official", harborPython: "/fixture/python" },
      },
      identity: { id: "wandr", name: "WANDR" },
    } as CatalogEntry,
  ];
  try {
    expect(renderToStaticMarkup(<BenchCatalogView />)).toContain("Official Harbor via adapter");
  } finally {
    state.entries = [];
  }
});

it("tells passed, failed, running and missing calibrations apart", () => {
  expect(calState(entry([]))).toBe("none");
  expect(calState(entry([report()]))).toBe("passed");
  expect(calState(entry([report({ calibrated: false })]))).toBe("failed");
  expect(calState(entry([report({ phase: "rescoring", calibrated: false })]))).toBe("running");
  // Only the latest calibration counts; earlier ones are history.
  expect(calState(entry([report({ calibrated: false }), report()]))).toBe("failed");
});

it("shows skipped checks and links failing trials to their evidence", () => {
  const cell = renderToStaticMarkup(<CalibrationCell e={entry([report()])} />);
  expect(cell).toContain("Passed");
  expect(cell).toContain("1 not applicable");
  const failed = report({
    calibrated: false,
    checks: [
      {
        name: "cleanup confirmed",
        result: "failed",
        detail: "1/8: t1/oracle#1",
        trials: ["j1.00003"],
      },
    ],
  });
  const html = renderToStaticMarkup(<CalibrationDetail e={entry([failed])} />);
  expect(html).toContain("/bench/j1/trials/j1.00003");
  expect(html).toContain("cleanup confirmed");
  expect(renderToStaticMarkup(<CalibrationDetail e={entry([])} />)).toContain(
    "No calibration recorded",
  );
});

it("shows model integration checks separately from benchmark calibration", () => {
  const policy = report({
    mode: "policy",
    policyRef: "groot",
    samples: 2,
    policyWarnings: ["The checkpoint recommends a different suite."],
    budget: { minutes: 20, deadlineAt: "2026-11-05T00:20:00.000Z" },
  });
  const e = { ...entry([]), policyChecks: [policy] };
  expect(calState(e)).toBe("none");
  const cell = renderToStaticMarkup(<CalibrationCell e={e} />);
  expect(cell).toContain("not calibrated");
  expect(cell).toContain("Policy integration passed");
  const detail = renderToStaticMarkup(<CalibrationDetail e={e} />);
  expect(detail).toContain("Policy integration checks");
  expect(detail).toContain("2 frozen episodes");
  expect(detail).toContain("20 minute total budget");
  expect(detail).toContain("The checkpoint recommends a different suite.");
  expect(detail).toContain("statistical equivalence remain separate");
});

it("offers ordinary evaluation and rescore for a policy registration without fixed batches", () => {
  const e = { ...entry([]), capabilities: { methods: ["policy"] } } as CatalogEntry;
  const detail = renderToStaticMarkup(<CalibrationDetail e={e} />);
  expect(detail).toContain("Policy calibration requires fixed batches");
  expect(detail).toContain(
    "orbit bench run b --method model=policy,policyRef=POLICY --sample-plan samples.json",
  );
  expect(detail).toContain("orbit bench rescore JOB --trial TRIAL");
});

it("keeps policy rescoring and cleanup distinct from acceptance", () => {
  const policy = report({
    mode: "policy",
    policyRef: "groot",
    samples: 2,
    phase: "rescoring",
    calibrated: false,
    budget: {
      minutes: 20,
      deadlineAt: "2026-11-05T00:20:00.000Z",
      executionEndedAt: "2026-11-05T00:01:00.000Z",
    },
  });
  const e = { ...entry([]), policyChecks: [policy] };
  expect(renderToStaticMarkup(<CalibrationCell e={e} />)).toContain("Policy check running");
  expect(renderToStaticMarkup(<CalibrationDetail e={e} />)).toContain(
    "waiting for rescoring or resource cleanup",
  );
});

it("exposes a setup-only URL condition so it can be cleared even with no matching entries", () => {
  state.query = "setup=missing-local";
  const html = renderToStaticMarkup(<BenchCatalogView />);
  expect(html).toContain("Setup: missing-local");
  expect(html).toContain("Clear all");
  state.query = "";
});

it("labels retained task data after a failed check without hiding its successful timestamp", () => {
  const listing = { at: "2026-12-01T00:00:00Z" } as NonNullable<CatalogEntry["listing"]>;
  const html = renderToStaticMarkup(
    <TaskListingStatus
      e={{ ...entry([]), listing, listingError: "Adapter unavailable", refreshing: true }}
    />,
  );
  expect(html).toContain("Updating task list");
  expect(html).toContain("Task refresh failed");
  expect(html).toContain("Adapter unavailable");
  expect(html).toContain("Showing saved tasks");
  expect(html).toContain('dateTime="2026-12-01T00:00:00Z"');
  expect(
    renderToStaticMarkup(<TaskListingStatus e={{ ...entry([]), listingError: "Unavailable" }} />),
  ).toContain("No task list loaded yet");
});

it("explains saved evaluations that cannot establish current setup evidence", () => {
  const html = renderToStaticMarkup(
    <SetupEvidence
      e={{
        ...entry([]),
        benchmark: { ...entry([]).benchmark, name: "setup/with spaces" },
        setupEvidence: { matchingJobs: 0, otherJobs: 2, unknownJobs: 1 },
      }}
    />,
  );
  expect(html).toContain("2 evaluations with other settings");
  expect(html).toContain("1 without a saved setup");
  expect(html).toContain("matching registered settings");
  expect(html).toContain("/bench?q=setup%2Fwith%20spaces");
  expect(renderToStaticMarkup(<SetupEvidence e={entry([])} />)).toBe("");
  expect(
    renderToStaticMarkup(
      <SetupEvidence
        e={{ ...entry([]), setupEvidence: { matchingJobs: 3, otherJobs: 0, unknownJobs: 0 } }}
      />,
    ),
  ).toBe("");
});
