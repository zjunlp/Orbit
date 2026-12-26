import { BenchCompare, Run, type RunTokens, RunUsage } from "@zjunlp/orbit/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { formatResourceUsage, formatTokens, formatTokenUsage } from "../src/lib/format.ts";
import { useAsync } from "../src/lib/use.ts";
import { BenchComparePage } from "../src/pages/bench/Compare.tsx";
import { Overview } from "../src/pages/run/Overview.tsx";

vi.mock("../src/lib/use.ts", () => ({ useAsync: vi.fn(() => ({ data: undefined, error: null })) }));
vi.mock("../src/lib/runs-store.ts", () => ({
  upsertRun: vi.fn(),
  useRuns: () => [],
  useRunsState: () => ({}),
  useResuming: () => false,
}));
vi.mock("../src/lib/router.ts", () => ({
  useLocation: () => ({ query: new URLSearchParams("jobs=job") }),
  useHistoryEntry: () => ({ position: 0, scope: "0" }),
  useUnsavedChanges: vi.fn(),
  onLinkClick: vi.fn(),
  setQuery: vi.fn(),
}));
const tokens: RunTokens = {
  input: 0,
  cachedInput: null,
  cacheWrite: 0,
  output: 5,
  reasoning: null,
  calls: 1,
  source: "session",
};
const run = Run.parse({
  id: "tokens",
  spec: { backend: "process", command: ["true"] },
  state: "succeeded",
  reason: null,
  exitCode: 0,
  node: "fixture",
  image: null,
  containerId: null,
  lease: null,
  code: null,
  cleanup: "done",
  note: "",
  createdAt: "2026-11-13T00:00:00Z",
  startedAt: null,
  endedAt: "2026-11-13T00:01:00Z",
});
function renderRun(value: Run) {
  return renderToStaticMarkup(
    <Overview
      run={value}
      metrics={{ data: undefined, error: null, loading: false, reload: () => {} }}
      events={{ data: undefined, error: null, loading: false, reload: () => {} }}
      now={0}
      onTab={() => {}}
    />,
  );
}

const container = { image: "fixture" };
const host = { backend: "process" };
const project = "/linked-project";
it.each([
  [container, null, "/orbit"],
  [{ ...container, project, snapshot: false }, null, "/workspace"],
  [{ ...container, project }, "", "/workspace"],
  [{ ...container, project }, "resolved dir/model", "/workspace/resolved dir/model"],
  [{ ...container, project, workdir: "image" }, "src", "image default"],
  [{ ...container, project, workdir: "/opt/task" }, "src", "/opt/task"],
  [host, null, "Run directory"],
  [{ ...host, project, snapshot: false }, null, project],
  [{ ...host, project }, "src", "workspace/src (relative to Run directory)"],
  [{ ...host, project, cwd: "/opt/runtime" }, "src", "/opt/runtime"],
] as const)("shows the working directory for %j with snapshot %s", (spec, subdir, expected) => {
  const value = Run.parse({
    ...run,
    spec: { command: ["pwd"], ...spec },
    code:
      subdir === null
        ? null
        : {
            repo: "/repo",
            subdir,
            commit: null,
            branch: null,
            dirty: false,
            changedFiles: [],
            fileCount: 1,
            bytes: 1,
          },
  });
  const where = value.spec.backend === "process" ? "Host" : "Container";
  expect(renderRun(value)).toContain(`<dt>${where} workdir</dt><dd class="mono">${expected}</dd>`);
});

it("renders unreported usage distinctly from reported zero on Run details", () => {
  expect(renderRun(run)).toContain("Not recorded");
  const html = renderRun({ ...run, tokens });
  expect(html).toContain("input 0");
  expect(html).toContain("cached input not recorded");
  expect(html).toContain("cache write 0");
  expect(html).not.toContain("$0.");
});
it("shows recorded coverage on comparisons without changing score statistics", () => {
  const tokenUsage = { runs: 3, recordedRuns: 2, tokens };
  const c = BenchCompare.parse({
    columns: [{ key: "m", jobId: "job", method: "m", benchmark: "fixture", tokenUsage }],
    rows: [],
    metrics: [{ name: "score", label: "Score", unit: "%", higherIsBetter: true, primary: true }],
    stats: {
      score: {
        pairedTasks: 0,
        pairedTaskIds: [],
        columns: { m: { all: null, paired: null, diff: null } },
      },
    },
  });
  vi.mocked(useAsync)
    .mockReturnValueOnce({
      data: { value: c, receivedAt: "2026-12-02T00:00:00Z" },
      error: null,
      loading: false,
      reload: vi.fn(),
    })
    .mockReturnValueOnce({ data: undefined, error: null, loading: true, reload: vi.fn() });
  const html = renderToStaticMarkup(<BenchComparePage />);
  expect(html).toContain("Tokens (all solve attempts)");
  expect(html).toContain("2/3 runs recorded");
  expect(html).toContain("input 0");
  expect(formatTokenUsage(undefined)).toBe("Not recorded");
  expect(formatTokenUsage({ runs: 3, recordedRuns: 0, tokens: null })).toContain("Not recorded");
  expect(formatTokens({ ...tokens, costUsd: 0.123 })).toContain("$0.123000 reported");
});

it("shows the original units without ranking incompatible values from an older daemon", () => {
  const metric = (unit: string) => ({
    name: "latency",
    label: "Latency",
    unit,
    higherIsBetter: false,
    primary: true,
  });
  const jobs = ["job", "other"].map((id, i) => ({
    id,
    spec: { benchmark: "fixture", methods: [{ name: "m", agent: "empty" }] },
    state: "done",
    createdAt: "",
    endedAt: null,
    metrics: [metric(i ? "ms" : "s")],
  }));
  const stat = (mean: number) => ({ mean, se: null, ci: null, tasks: 1, trials: 1 });
  const c = BenchCompare.parse({
    jobs,
    columns: jobs.map(({ id }) => ({ key: id, jobId: id, method: "m" })),
    rows: [
      {
        task: "a",
        counts: { job: "1/1", other: "1/1" },
        values: { latency: { job: 1, other: 1000 } },
      },
    ],
    metrics: [metric("s")],
    stats: {
      latency: {
        pairedTasks: 1,
        columns: {
          job: { all: stat(1), paired: stat(1), diff: null },
          other: { all: stat(1000), paired: stat(1000), diff: stat(999) },
        },
      },
    },
  });
  vi.mocked(useAsync)
    .mockReturnValueOnce({
      data: { value: c, receivedAt: "2026-12-02T00:00:00Z" },
      error: null,
      loading: false,
      reload: vi.fn(),
    })
    .mockReturnValueOnce({ data: undefined, error: null, loading: true, reload: vi.fn() });
  const html = renderToStaticMarkup(<BenchComparePage />);
  expect(html).toContain("1 s");
  expect(html).toContain("1000 ms");
  expect(html).toContain("Metric units differ");
  expect(html).not.toContain("999 s");
  expect(html).not.toContain("best in row");
  expect(html).not.toContain("Individual means");
});

it("keeps unmeasured resource fields unknown in Run details and retains OOM", () => {
  const usage = RunUsage.parse({
    samples: 0,
    memorySamples: 0,
    gpuSamples: 0,
    peakMemGB: 0,
    peakCpus: 0,
    meanCpus: 0,
    peakGpuMemGB: null,
    oomKilled: true,
  });
  const value = { ...run, usage };
  const html = renderRun(value);
  expect(html).toContain("RAM not measured");
  expect(html).toContain("CPU not measured");
  expect(html).toContain("out of memory");
  expect(html).not.toContain("0 GiB RAM peak");
  expect(
    formatResourceUsage({
      ...run,
      usage: { ...usage, memorySamples: 1, gpuSamples: 1, peakGpuMemGB: 0 },
    }),
  ).toBe("0 GiB RAM peak · CPU not measured · 0 GiB GPU total peak");
  expect(formatResourceUsage({ ...run, usage: { ...usage, memorySamples: 1, samples: 1 } })).toBe(
    "0 GiB RAM peak · CPU 0 peak / 0 mean",
  );
});
