import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import { ArtifactsTab, artifactDirectoryHref, Csv } from "../src/pages/run/Artifacts.tsx";
import { conversationRun } from "./fixtures/conversation.ts";

const location = vi.hoisted(() => ({ query: new URLSearchParams(), hash: "" }));
vi.mock("../src/lib/router.ts", () => ({
  useLocation: () => location,
  safeDecode: decodeURIComponent,
  setHash: vi.fn(),
  onLinkClick: vi.fn(),
}));
beforeEach(() => {
  location.query = new URLSearchParams();
  location.hash = "";
});
const run = conversationRun("artifacts-fixture");
const file = (path: string) => ({ path, bytes: 12, mtime: run.createdAt });

it("bounds padded cells for ragged tables and identifies capped previews", () => {
  const text = `${"field,".repeat(2500)}last\n${"short\n".repeat(1000)}end`;
  const wide = renderToStaticMarkup(<Csv text={text} sep="," />);
  expect(wide).toContain("Showing the file as plain text");
  expect(wide).toContain("short\nend");
  expect(wide).not.toContain("<table");
  const long = renderToStaticMarkup(<Csv text={`field\n${"row\n".repeat(1000)}end`} sep="," />);
  expect(long).toContain("limited to the first 1,000 rows");
  expect(long).not.toContain(">end<");
});

it("keeps the exact file hash while navigating to ancestors and keeps root-relative downloads", () => {
  location.query = new URLSearchParams({ tab: "artifacts", path: "warm/0002/output" });
  location.hash = encodeURIComponent("warm/0002/output/result.txt");
  const html = renderToStaticMarkup(
    <ArtifactsTab
      run={run}
      artifacts={{
        files: [
          file("warm/0002/output/result.txt"),
          file("warm/0002/output/bundle/AGENTS.md"),
          file("warm/0001/output/old.txt"),
        ],
        truncated: false,
      }}
    />,
  );
  expect(html).toContain('aria-label="Artifact directory"');
  expect(html).toContain(
    'href="/runs/artifacts-fixture?tab=artifacts#warm%2F0002%2Foutput%2Fresult.txt"',
  );
  expect(html).toContain(
    'href="/runs/artifacts-fixture?tab=artifacts&amp;path=warm%2F0002%2Foutput%2Fbundle"',
  );
  expect(html).toContain(
    'href="/api/v1/runs/artifacts-fixture/files/warm/0002/output/result.txt?download=1"',
  );
  expect(html).not.toContain("old.txt");
});

it("distinguishes an empty or absent step directory from a truncated listing", () => {
  location.query = new URLSearchParams({ tab: "artifacts", path: "warm/0002/output" });
  const empty = renderToStaticMarkup(
    <ArtifactsTab run={run} artifacts={{ files: [], truncated: false }} />,
  );
  expect(empty).toContain("No outputs in this directory");
  expect(empty).toContain("empty or not created yet");
  expect(empty).toContain("All outputs");
  const truncated = renderToStaticMarkup(
    <ArtifactsTab run={run} artifacts={{ files: [], truncated: true }} />,
  );
  expect(truncated).toContain("No files shown in this directory");
  expect(truncated).toContain("a file missing here may still exist");
  expect(truncated).not.toContain("No outputs in this directory");
});

it("shows directory failures and an unavailable hash without silently selecting another file", () => {
  const failed = renderToStaticMarkup(
    <ArtifactsTab
      run={run}
      artifacts={undefined}
      error="Directory unavailable"
      reload={() => {}}
    />,
  );
  expect(failed).toContain("Directory unavailable");
  expect(failed).toContain("Retry listing");
  expect(failed).not.toContain("Loading artifacts");
  location.hash = encodeURIComponent("missing.txt");
  const missing = renderToStaticMarkup(
    <ArtifactsTab run={run} artifacts={{ files: [file("present.txt")], truncated: false }} />,
  );
  expect(missing).toContain("File not in this listing");
  expect(missing).not.toContain("?download=1");
});

it("recovers a truncated link without probing unlisted paths or losing the report", () => {
  const render = (path: string) => {
    location.hash = encodeURIComponent(path);
    return renderToStaticMarkup(
      <ArtifactsTab run={run} artifacts={{ files: [], truncated: true }} />,
    );
  };
  location.query = new URLSearchParams({ tab: "artifacts", report: "2" });
  expect(render("step/子目录/result.txt")).toContain(
    "report=2&amp;path=step%2F%E5%AD%90%E7%9B%AE%E5%BD%95#step%2F%E5%AD%90%E7%9B%AE%E5%BD%95%2Fresult.txt",
  );
  for (const path of [
    "../result.txt",
    "/other/file",
    "C:/other/file",
    "nested/../file",
    "a\\b/file",
  ]) {
    expect(render(path)).not.toContain("Open containing directory");
  }
  location.query.set("path", "step");
  expect(render("step/result.txt")).not.toContain("Open containing directory");
});

it("preserves other Run view parameters and encodes directory names without changing them", () => {
  expect(
    artifactDirectoryHref("run/name", new URLSearchParams("tab=logs&q=kept"), "some folder/子目录"),
  ).toBe("/runs/run%2Fname?tab=artifacts&q=kept&path=some+folder%2F%E5%AD%90%E7%9B%AE%E5%BD%95");
});
