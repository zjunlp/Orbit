import type { Run } from "@zjunlp/orbit/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { Palette } from "../src/components/Palette.tsx";
import { useRuns } from "../src/lib/runs-store.ts";
import { useAsync } from "../src/lib/use.ts";
import { BenchJobs } from "../src/pages/bench/Jobs.tsx";
import { conversationRun } from "./fixtures/conversation.ts";

vi.mock("../src/lib/use.ts", () => ({ useAsync: vi.fn() }));
vi.mock("../src/lib/router.ts", () => ({
  useLocation: () => ({ query: new URLSearchParams() }),
  onLinkClick: vi.fn(),
}));
vi.mock("../src/lib/runs-store.ts", () => ({
  useRuns: vi.fn((): Run[] => []),
  useRunsState: () => ({ runs: new Map(), loaded: true, connected: true, error: null }),
}));
afterEach(() => vi.clearAllMocks());

it("waits for the registration list before offering a first evaluation", () => {
  const receivedAt = "2026-12-01T00:00:00Z";
  const loaded = { loading: false, error: null, reload: vi.fn() };
  function render(benchmarks: unknown[] | undefined, error: string | null = null) {
    vi.mocked(useAsync)
      .mockReturnValueOnce({ ...loaded, data: { receivedAt, jobs: [], next: null } })
      .mockReturnValueOnce({
        ...loaded,
        data: benchmarks && { receivedAt, benchmarks },
        loading: !error && !benchmarks,
        error,
      });
    return renderToStaticMarkup(<BenchJobs />);
  }
  const pending = render(undefined);
  expect(pending).toContain("Checking registered benchmarks");
  expect(pending).not.toContain('href="/bench/new"');
  expect(pending).not.toContain('href="/benchmarks?mode=add"');
  expect(render([])).toContain('href="/benchmarks?mode=add"');
  expect(render([{}])).toContain('href="/bench/new"');
  const stale = render([{}], "Synthetic read failure");
  expect(stale).toContain("Showing the last loaded registrations");
  expect(stale).toContain("Retry registrations");
  expect(stale).not.toContain('href="/bench/new"');
  expect(stale).toContain('href="/settings"');
});

it("bounds the initial quick jump list and offers each group once", () => {
  const run = conversationRun("synthetic");
  const runs = Array.from({ length: 100 }, (_, i) => ({
    ...run,
    id: `synthetic-run-${i}`,
    spec: { ...run.spec, group: "fixture-group" },
  }));
  vi.mocked(useRuns).mockReturnValueOnce(runs);
  const html = renderToStaticMarkup(<Palette onClose={vi.fn()} />);
  expect(html.match(/role="option"/g)).toHaveLength(60);
  expect(html.match(/aria-selected="true"/g)).toHaveLength(1);
  expect(html.match(/>fixture-group</g)).toHaveLength(1);
  expect(html).toContain("synthetic-run-0");
  expect(html).not.toContain("synthetic-run-99");
});
