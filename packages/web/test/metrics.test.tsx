import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { MetricSnapshot } from "../src/components/MetricControls.tsx";
import type { Async } from "../src/lib/use.ts";
import { MetricsTab } from "../src/pages/run/Metrics.tsx";

vi.mock("../src/lib/router.ts", () => ({ onLinkClick: vi.fn() }));
// Canvas/browser rendering is covered by test/browser/metrics.ts.
vi.mock("../src/components/Chart.tsx", () => ({ Chart: () => <span data-chart-fixture /> }));

const snapshot: MetricSnapshot = {
  metrics: {
    series: [
      {
        key: "train/loss",
        points: [
          [1, 0.5],
          [2, 0.25],
        ],
      },
    ],
    summary: { "train/loss": 0.25 },
    invalidLines: 0,
  },
  receivedAt: "2026-12-02T00:00:00Z",
};
const read = (patch: Partial<Async<MetricSnapshot>>): Async<MetricSnapshot> => ({
  data: undefined,
  error: null,
  loading: false,
  reload: () => {},
  ...patch,
});

it("keeps failed first reads distinct from genuinely empty metrics and offers retry", () => {
  const html = renderToStaticMarkup(
    <MetricsTab read={read({ error: "Synthetic metrics unavailable" })} active={false} />,
  );
  expect(html).toContain("Synthetic metrics unavailable");
  expect(html).toContain("Retry metrics");
  expect(html).toContain('role="alert"');
  expect(html).not.toContain("recorded no metrics");
  expect(html).not.toContain("No metrics yet");
});

it("keeps known values, charts and controls while explaining a failed refresh", () => {
  const html = renderToStaticMarkup(
    <MetricsTab
      read={read({ data: snapshot, error: "Synthetic metrics unavailable" })}
      active={false}
    />,
  );
  expect(html).toContain("Showing the last successful read");
  expect(html).toContain("Values may be out of date");
  expect(html).toContain("train/loss");
  expect(html).toContain("0.25");
  expect(html).toContain("Filter metrics");
  expect(html).toContain("Retry metrics");
  expect(html).toContain('class="plot"');
});

it("keeps the prior value and disables duplicate refresh while a new read is pending", () => {
  const html = renderToStaticMarkup(
    <MetricsTab read={read({ data: snapshot, loading: true })} active={true} />,
  );
  expect(html).toContain("0.25");
  expect(html).toContain("Refreshing metrics…");
  expect(html).toMatch(/disabled="" aria-busy="true"/);
  expect(html).not.toContain("recorded no metrics");
});

it.each([false, true])(
  "describes a successful empty read according to collection state (collecting: %s)",
  (active) => {
    const data = { ...snapshot, metrics: { series: [], summary: {}, invalidLines: 0 } };
    const html = renderToStaticMarkup(<MetricsTab read={read({ data })} active={active} />);
    expect(html).toContain(active ? "No metrics yet" : "This run recorded no metrics");
    expect(html).toContain("Refresh metrics");
    expect(html).not.toContain("Could not load metrics");
  },
);

it("shows malformed-file diagnostics even when every line was rejected", () => {
  const data: MetricSnapshot = {
    ...snapshot,
    metrics: {
      series: [],
      summary: {},
      invalidLines: 2,
      oversizedLines: 1,
      invalidSamples: [
        { line: 1, reason: "json" },
        { line: 4, reason: "size" },
      ],
      omittedValues: 3,
    },
  };
  const html = renderToStaticMarkup(<MetricsTab read={read({ data })} active={false} />);
  expect(html).toContain("Skipped 2 invalid line(s)");
  expect(html).toContain("Line 1: invalid JSON");
  expect(html).toContain("Line 4: line exceeds 1 MiB");
  expect(html).toContain("Omitted 3 numeric value(s)");
  expect(html).toContain("No usable metric values in this read");
  expect(html).not.toContain("recorded no metrics");
});

it("explains a pending line without reporting an empty experiment or a parse failure", () => {
  const data: MetricSnapshot = {
    ...snapshot,
    metrics: { series: [], summary: {}, invalidLines: 0, pendingLine: true },
  };
  const html = renderToStaticMarkup(<MetricsTab read={read({ data })} active={true} />);
  expect(html).toContain("Waiting for the last metrics line to finish");
  expect(html).toContain("Waiting for a complete metrics line");
  expect(html).not.toContain('role="alert"');
  expect(html).not.toContain("No metrics yet");
});

it("uses full-data extrema and counts when curves have been sampled", () => {
  const data: MetricSnapshot = {
    ...snapshot,
    metrics: {
      ...snapshot.metrics,
      series: [
        {
          key: "train/loss",
          points: [
            [1, 0.5],
            [2, 0.25],
          ],
          totalPoints: 12000,
          min: -9876,
          max: 9876,
        },
      ],
    },
  };
  const html = renderToStaticMarkup(<MetricsTab read={read({ data })} active={false} />);
  expect(html).toContain("Curves sampled for display");
  expect(html).toContain("-9,876");
  expect(html).toContain(">9,876<");
  expect(html).toContain("12000");
  expect(html).toContain("2 plotted");
  expect(html).toContain('aria-label="Metric statistics"');
});
