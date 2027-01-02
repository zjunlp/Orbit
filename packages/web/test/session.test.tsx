import { AtifTrajectory, Run, type RunSessions } from "@zjunlp/orbit/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { SubmitterSession } from "../src/pages/run/Session.tsx";
import { TrajectoryTab } from "../src/pages/run/Trajectory.tsx";

const state = vi.hoisted(() => ({
  data: null as AtifTrajectory | null,
  error: null as string | null,
}));
vi.mock("../src/lib/use.ts", () => ({ useAsync: () => state }));
vi.mock("../src/lib/runs-store.ts", () => ({
  useRuns: () => [],
  useRunsState: () => ({ runs: new Map() }),
}));
vi.mock("../src/lib/router.ts", () => ({
  useLocation: () => ({ query: new URLSearchParams() }),
  onLinkClick: vi.fn(),
}));

const run = Run.parse({
  id: "trajectory-test",
  spec: { backend: "process", command: ["true"] },
  state: "succeeded",
  reason: null,
  exitCode: 0,
  node: "test",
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
it("shows recovered Agent steps and the partial evidence notice", () => {
  state.error = null;
  state.data = AtifTrajectory.parse({
    schema_version: "ATIF-v1.7",
    trajectory_id: "root",
    agent: { name: "codex", version: "fixture" },
    steps: [{ step_id: 1, source: "user", message: "Recovered trajectory message" }],
    extra: {
      orbit: {
        version: 1,
        importer: { name: "test", version: 1 },
        sources: [],
        completeness: "truncated",
      },
    },
  });
  const html = renderToStaticMarkup(<TrajectoryTab run={run} compact />);
  expect(html).toContain("Recovered trajectory message");
  expect(html).toContain("Partial trajectory");
});

it("distinguishes a trajectory read failure from missing Agent evidence", () => {
  state.data = null;
  state.error = "Native session is unreadable";
  const html = renderToStaticMarkup(<TrajectoryTab run={run} compact />);
  expect(html).toContain("Trajectory unavailable");
  expect(html).toContain("Native session is unreadable");
  state.error = null;
  expect(renderToStaticMarkup(<TrajectoryTab run={run} compact />)).toContain(
    "No Agent trajectory",
  );
});

it("shows the submitter's transcript and reports incomplete or missing sessions", () => {
  const data: RunSessions = {
    agent: null,
    submitterError: null,
    submitter: {
      harness: "codex",
      sessionId: "native",
      file: null,
      completeness: "truncated",
      messages: [{ role: "user", kind: "text", text: "Submit my run", at: null }],
    },
  };
  const session = { data, error: null, loading: false, reload: vi.fn() };
  const render = () => renderToStaticMarkup(<SubmitterSession run={run} session={session} />);
  const html = render();
  expect(html).toContain("Submitted by");
  expect(html).toContain("Submit my run");
  expect(html).toContain('id="submitter-m-0"');
  expect(html).toContain("This session is incomplete");
  data.submitter = null;
  expect(render()).toContain("No submitter session");
});
