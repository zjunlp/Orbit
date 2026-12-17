import type { PreparationRecipe, PreparationStatus } from "@zjunlp/orbit/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { Markdown } from "../src/components/Markdown.tsx";
import { PreparationForm, PreparationResult } from "../src/pages/bench/Preparation.tsx";
import { guideLink } from "../src/pages/bench/PreparationGuide.tsx";

vi.mock("../src/lib/router.ts", () => ({
  useLocation: () => ({ query: new URLSearchParams() }),
  setQuery: vi.fn(),
  onLinkClick: vi.fn(),
}));

it("explains gated access and existing-file reuse before starting a download", () => {
  const recipe: PreparationRecipe = {
    id: "fixture",
    name: "Fixture benchmark",
    description: "Explicit UI fixture",
    guide: "https://example.invalid/setup",
    resources: [
      {
        id: "data",
        label: "Original data",
        kind: "file",
        url: "https://example.invalid/data",
        access: "authorization",
        authorizationUrl: "https://example.invalid/access",
        instructions: "Accept the original terms before downloading.",
      },
    ],
    fields: [],
    steps: ["Validate task listing and register with Orbit"],
    registrationNames: [],
  };
  const html = renderToStaticMarkup(<PreparationForm recipe={recipe} directory="/tmp/resources" />);
  expect(html).toContain('href="https://example.invalid/access"');
  expect(html).toContain("I have completed the official access requirements");
  expect(html).toContain("Reuse an existing local path");
  expect(html).toContain("Token environment variable name");
  expect(html).toContain("never the token");
});

it("distinguishes the Harbor Hub revision from the release version", () => {
  const recipe: PreparationRecipe = {
    id: "terminal-bench-4",
    name: "Terminal-Bench 4",
    description: "Fixture",
    guide: "https://example.invalid/setup",
    resources: [
      {
        id: "hub",
        kind: "harbor",
        label: "Terminal-Bench 4.1.1",
        url: "https://example.invalid/hub",
        revision: "6",
        access: "public",
        instructions: "Reuse the complete export.",
      },
    ],
    fields: [],
    steps: [],
    registrationNames: [],
  };
  const html = renderToStaticMarkup(<PreparationForm recipe={recipe} directory="/tmp/resources" />);
  expect(html).toContain("Terminal-Bench 4.1.1");
  expect(html).toContain("Hub revision: <code>6</code>");
});

it("shows required actions and does not describe registration as calibration", () => {
  const fixture = {
    run: { id: "fixture-run" },
    family: "fixture",
    state: "needs_input",
    pending: ["Obtain official access"],
    registrations: [],
    resources: {},
  } as unknown as PreparationStatus;
  const pending = renderToStaticMarkup(<PreparationResult status={fixture} />);
  expect(pending).toContain("Obtain official access");
  expect(pending).toContain("Completed downloads, if any, are retained");
  expect(pending).toContain("/runs/fixture-run");
  const registered = renderToStaticMarkup(
    <PreparationResult
      status={{ ...fixture, state: "registered", pending: [], registrations: ["prepared-fixture"] }}
    />,
  );
  expect(registered).toContain("benchmark calibration");
  expect(registered).toContain("remain separate checks");
  expect(registered).toContain("setup=prepared-fixture");
});

it("resolves guide links against their online source and rejects executable targets", () => {
  const source = "https://github.com/zjunlp/Orbit/blob/main/docs/guides/textarena.md";
  expect(guideLink(source, "benchmark-resources.md")).toBe(
    "https://github.com/zjunlp/Orbit/blob/main/docs/guides/benchmark-resources.md",
  );
  expect(guideLink(source, "#setup")).toBe(`${source}#setup`);
  for (const path of [
    "javascript:alert(1)",
    "data:text/html,test",
    "file:///tmp/config",
    " JAVASCRIPT:alert(1)",
  ])
    expect(guideLink(source, path)).toBeNull();
  const html = renderToStaticMarkup(
    <Markdown
      text={"> [Setup](#setup) ![Figure](image.png) [Unsafe](javascript:test)"}
      resolve={(path) => guideLink(source, path)}
      resolveFragments
      imageLinks
    />,
  );
  expect(html).toContain(`href="${source}#setup"`);
  expect(html).toContain('href="https://github.com/zjunlp/Orbit/blob/main/docs/guides/image.png"');
  expect(html).not.toContain("<img");
  expect(html).not.toContain("javascript:");
});

it("preserves default Run Markdown image and fragment handling", () => {
  const html = renderToStaticMarkup(
    <Markdown
      text={"> [Setup](#setup) ![Figure](image.png)"}
      resolve={(path) => `/api/v1/run-files/${path}`}
    />,
  );
  expect(html).toContain('href="#setup"');
  expect(html).toContain('<img src="/api/v1/run-files/image.png"');
});
