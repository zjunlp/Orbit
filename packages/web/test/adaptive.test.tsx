import type { AdaptiveConcurrency } from "@zjunlp/orbit/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { useAsync } from "../src/lib/use.ts";
import { JobTiming } from "../src/pages/bench/JobEvidence.tsx";
import { Resources } from "../src/pages/Resources.tsx";

vi.mock("../src/lib/use.ts", () => ({ useAsync: vi.fn() }));
vi.mock("../src/lib/router.ts", () => ({
  useLocation: () => ({ query: new URLSearchParams() }),
  setQuery: vi.fn(),
  onLinkClick: vi.fn(),
}));
vi.mock("../src/lib/runs-store.ts", () => ({
  useRuns: () => [],
  useRunsState: () => ({ loaded: true, error: null }),
}));

const adaptive: AdaptiveConcurrency = {
  version: 4,
  limit: 8,
  ceiling: 16,
  initial: 4,
  step: 2,
  windowSec: 120,
  inference: { limit: 2, ceiling: 6, initial: 3, cooldown: 2 },
  last: {
    at: "2026-12-13T00:00:00Z",
    elapsedMs: 120000,
    from: 8,
    to: 8,
    reason: "hold",
    backlogged: true,
    activeDockerRuns: 8,
    validTrials: 1,
    invalidTrials: 0,
    completedRuns: 1,
    ooms: 0,
    cpuPct: 50,
    memoryAvailablePct: 50,
    metric: "trials",
    ratePerMinute: 0.5,
    ioState: "isolated",
    ioPct: 32,
    ioAvg60Pct: 2.5,
    ioFullPct: 0,
    blockedMs: 4000,
    jointBlockedMs: 1200,
    inference: {
      from: 3,
      to: 2,
      active: 3,
      completedRuns: 1,
      reason: "rollback",
      blockedMs: 2300,
      drainingMs: 1000,
      pressure: ["inference-queue"],
    },
  },
};

function mockResponse(data: unknown) {
  vi.mocked(useAsync).mockReturnValueOnce({ data, loading: false, error: null, reload: vi.fn() });
}

function renderResources(adaptive: AdaptiveConcurrency) {
  mockResponse({
    resources: {
      node: "test",
      probedAt: "2026-12-13T00:00:00Z",
      gpus: [],
      cpu: { count: 16, busy: 8, load1: 5 },
      memory: { totalGB: 16, availableGB: 8 },
      disk: { freeGB: 40, totalGB: 50, path: "/" },
      admission: { starting: 0, maxStarting: 2, activeInferenceRuns: 0, adaptive },
    },
    leases: [],
    queued: [],
    nodes: [],
  });
  mockResponse(null); // No placement target is selected.
  return renderToStaticMarkup(<Resources />);
}

it("distinguishes current inference activity from the latest window on the resources page", () => {
  const html = renderResources(adaptive);
  expect(html).not.toContain("Queue ownership");
  expect(html).toContain("Adaptive Docker limit 8 · Ceiling 16");
  expect(html).toContain("Inference limit 2 · Ceiling 6 · 0 / 2 active");
  expect(html).toContain("Inference 3 → 2 · rollback · Inference pressure inference-queue");
  expect(html).toContain("I/O isolated · I/O avg60 2.5% · I/O full avg10 0.0%");
  expect(html).toContain(
    "Inference runs 3 active, 1 completed · Blocked 2.3 s · Draining 1.0 s · Jointly blocked 1.2 s",
  );
});

function renderTiming(adaptive: AdaptiveConcurrency) {
  const row = {
    runId: "solve",
    trials: ["t"],
    waitedFor: [],
    seconds: { queue: 1, start: 2, run: 3, cleanup: 4 },
    scheduling: { adaptive },
  };
  mockResponse({ timeline: { runs: [row] }, receivedAt: "2026-12-13T00:02:00Z" });
  return renderToStaticMarkup(<JobTiming id="j" active={false} generation={1} />);
}

it("shows the last controller actions alongside the limits observed at dispatch", () => {
  const html = renderTiming(adaptive);
  expect(html).not.toContain("Single-slot windows");
  expect(html).toContain("Docker limit at dispatch 8 · Ceiling 16");
  expect(html).toContain("Inference limit at dispatch 2 · Ceiling 6");
  expect(html).toContain(
    "Last window · Docker 8 → 8 (hold) · I/O isolated · Inference 3 → 2 (rollback)",
  );
});

it("preserves unknown ownership, explicit local zeros and bounded probes across both pages", () => {
  const last = adaptive.last;
  if (!last?.inference) throw new Error("missing split window");
  const unknown: AdaptiveConcurrency = {
    ...adaptive,
    version: 5,
    attributeQueue: true,
    recoverFloor: true,
    limit: 2,
    last: {
      ...last,
      from: 1,
      to: 2,
      activeDockerRuns: 1,
      floorWindows: 3,
      floorProbe: true,
      waiting: 0,
      queuePeak: 1,
      inference: { ...last.inference, queueState: "peak", queueScope: "unknown" },
    },
  };
  const known: AdaptiveConcurrency = {
    ...adaptive,
    version: 5,
    attributeQueue: true,
    recoverFloor: false,
    last: {
      ...last,
      waiting: 3,
      localWaiting: 1,
      queuedMs: 6500,
      localQueuedMs: 750,
      queueCoverageMs: 60000,
      localRequests: 0,
      inference: { ...last.inference, queueState: "waiting", queueScope: "mixed" },
    },
  };
  for (const render of [renderResources, renderTiming]) {
    const peak = render(unknown);
    expect(peak).toContain("Single-slot windows 3 · Single-slot probe");
    expect(peak).toContain("Queue state peak · Queue ownership unknown");
    expect(peak).not.toContain("Queue ownership external");
    expect(peak).not.toContain("Local waiting");
    const mixed = render(known);
    expect(mixed).toContain("Queue state waiting · Queue ownership mixed · Local waiting 1");
    expect(mixed).toContain(
      "Queue nonempty 6.5 s of 60 s observed · Local queue nonempty 0.75 s · Local requests 0",
    );
  }
  expect(renderResources(known)).toContain("Queue attribution on · Single-slot recovery off");
});
