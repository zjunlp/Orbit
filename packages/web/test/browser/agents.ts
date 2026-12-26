// Real Chromium with explicit Agent/catalog/compatibility replies. No Agent, auth test or experiment runs.
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { AgentCatalog, type AgentCatalogEntry, BenchCompatibility } from "@zjunlp/orbit/contracts";
import { chromium } from "playwright-core";
import { createServer } from "vite";
import { requireAgent } from "../../../orbit/test-support/agents.ts";

const output = await mkdtemp(join(tmpdir(), "orbit-agents-browser-"));
const checks: string[] = [],
  errors: string[] = [],
  unexpected: string[] = [];
const cap = (declared: boolean, wired: boolean, evidence = false) => ({
  declared,
  wired,
  evidence,
});
function entry(name: string): AgentCatalogEntry {
  return {
    definition: requireAgent(name),
    available: true,
    detail: "Explicit fixture discovery",
    version: "fixture-version",
    capabilities: {
      oneShot: cap(true, true),
      multiTurn: cap(true, true),
      mcp: cap(true, false),
      gui: cap(false, false),
    },
    profiles: [],
    evidence: null,
    usage: { jobs: 0, trials: 0, valid: 0, benchmarks: [], lastAt: null },
  };
}
const codex = entry("codex");
codex.profiles = [
  {
    name: "fixture-research-profile",
    kind: "api-key",
    test: { ok: false, at: "2026-12-02T00:00:00Z", run: "fixture-test" },
  },
];
codex.capabilities.mcp = cap(true, true, true);
codex.evidence = {
  kind: "trial",
  at: "2026-12-01T00:00:00Z",
  ref: "fixture-job.1",
  job: "fixture-job",
  benchmark: "fixture-benchmark",
};
codex.usage = {
  jobs: 2,
  trials: 2,
  valid: 1,
  benchmarks: ["fixture-benchmark"],
  lastAt: "2026-12-01T00:00:00Z",
};
const custom = entry("aider");
custom.definition = {
  ...custom.definition,
  name: "custom-agent-with-long-description",
  origin: "user",
  auth: { ...custom.definition.auth, kinds: [] },
  description:
    "A user-defined harness with a long configuration description that must remain readable on narrow screens.",
  install: {
    kind: "install",
    binary: "aider",
    script: `echo ${"long-fixture-install-command-".repeat(20)}`,
  },
};
custom.detail = "The Agent is installed for this explicit fixture only.";
const catalog = AgentCatalog.parse({ agents: [entry("claude-code"), custom, codex], external: [] });
const matrix = BenchCompatibility.parse({
  agents: ["codex", "claude-code", custom.definition.name],
  rows: [
    {
      benchmark: "fixture-benchmark",
      cells: {
        codex: { state: "allowed", reason: "Fixture configuration is compatible" },
        "claude-code": { state: "needs-auth", reason: "Add a compatible fixture profile" },
        [custom.definition.name]: {
          state: "blocked",
          reason: "Fixture benchmark requires MCP wiring",
        },
      },
    },
  ],
});
let failAgents = true,
  failCompatibility = true,
  holdAgents = false,
  writes = 0;
const held = Promise.withResolvers<void>(),
  release = Promise.withResolvers<void>();
const server = await createServer({
  root: fileURLToPath(new URL("../..", import.meta.url)),
  cacheDir: join(output, "vite-cache"),
  logLevel: "error",
  server: { host: "127.0.0.1", port: 0, watch: null, hmr: false },
});
await server.listen();
const address = server.httpServer?.address();
assert(address && typeof address === "object");
const browser = await chromium.launch({
  ...(process.env.ORBIT_CHROMIUM_PATH ? { executablePath: process.env.ORBIT_CHROMIUM_PATH } : {}),
  args: ["--no-sandbox"],
});
const page = await browser.newPage({ viewport: { width: 1280, height: 980 } });
page.setDefaultTimeout(15000);
page.on("pageerror", (error) => errors.push(error.message));
await page.route("**/api/v1/**", async (route) => {
  const path = new URL(route.request().url()).pathname;
  if (route.request().method() !== "GET") {
    writes++;
    return route.fulfill({ status: 400, json: { error: "Unexpected fixture mutation" } });
  }
  if (path.endsWith("/health")) return route.fulfill({ json: { ok: true } });
  if (path.endsWith("/stream"))
    return route.fulfill({ contentType: "text/event-stream", body: ": fixture\n\n" });
  if (path === "/api/v1/runs") return route.fulfill({ json: { runs: [], next: null } });
  if (path === "/api/v1/agents/catalog") {
    if (holdAgents) {
      held.resolve();
      await release.promise;
    }
    return failAgents
      ? route.fulfill({ status: 503, json: { error: "Synthetic Agent catalog unavailable" } })
      : route.fulfill({ json: catalog });
  }
  if (path === "/api/v1/bench/compatibility")
    return failCompatibility
      ? route.fulfill({ status: 503, json: { error: "Synthetic compatibility unavailable" } })
      : route.fulfill({ json: matrix });
  unexpected.push(path);
  return route.fulfill({ status: 404, json: { error: "Unexpected fixture path" } });
});
try {
  const base = `http://127.0.0.1:${address.port}`;
  await page.goto(`${base}/agents`);
  await page
    .getByRole("alert")
    .filter({ hasText: "Synthetic Agent catalog unavailable" })
    .waitFor();
  await page.getByRole("tab", { name: "Agent × benchmark", exact: true }).click();
  await page.getByRole("button", { name: "Retry compatibility", exact: true }).waitFor();
  failCompatibility = false;
  await page.getByRole("button", { name: "Retry compatibility", exact: true }).click();
  await page
    .getByRole("region", { name: "Agent benchmark compatibility matrix", exact: true })
    .waitFor();
  assert(await page.getByRole("alert").filter({ hasText: "Could not load Agents" }).isVisible());
  await page.getByRole("tab", { name: "Agents", exact: true }).click();
  checks.push("Catalog failure leaves compatibility navigation and its independent read usable");
  failAgents = false;
  await page.getByRole("button", { name: "Retry Agents", exact: true }).click();
  await page.locator(".agent-card").first().waitFor();
  assert.equal(await page.locator(".agent-card").count(), 3);
  const row = page.getByRole("article", { name: "codex", exact: true });
  await row.getByText("Found on host", { exact: true }).waitFor();
  await row.getByText("Last test failed", { exact: true }).waitFor();
  await row.getByText("1 valid", { exact: true }).waitFor();
  assert.equal(await row.getByText("Ready", { exact: true }).count(), 0);
  checks.push("A working harness and past valid trial stay distinct from a failed credential test");
  const search = page.getByRole("searchbox", { name: "Find an Agent", exact: true });
  const show = page.getByRole("combobox", { name: "Show", exact: true });
  const originalPosition = await show.boundingBox();
  await page.keyboard.press("/");
  assert(await search.evaluate((input) => document.activeElement === input));
  await search.fill(" FIXTURE-RESEARCH-PROFILE ");
  assert.equal((await show.boundingBox())?.x, originalPosition?.x);
  assert.equal(await page.locator(".agent-card").count(), 1);
  await page.getByRole("button", { name: "Expand codex", exact: true }).waitFor();
  await search.fill("fixture-benchmark");
  assert.equal(await page.locator(".agent-card").count(), 1);
  await search.fill("");
  await show.selectOption("mcp");
  assert.equal(await page.locator(".agent-card").count(), 1);
  await show.selectOption("gui");
  await page.getByRole("heading", { name: "No Agents match these filters" }).waitFor();
  await page.getByRole("button", { name: "Clear filters", exact: true }).click();
  assert.equal(await page.locator(".agent-card").count(), 3);
  checks.push(
    "Initial catalog failure retries; name/profile/benchmark search and wired-capability filters distinguish empty matches",
  );

  await search.fill("codex");
  await page.getByRole("button", { name: "Expand codex", exact: true }).focus();
  await page.keyboard.press("Enter");
  await page.getByText("Shown by a valid trial", { exact: true }).waitFor();
  assert.equal(await row.getByText("Install", { exact: true }).isVisible(), false);
  await page.screenshot({ path: join(output, "agent-detail.png") });
  assert.equal(
    await page.getByRole("link", { name: "Evaluate with codex" }).getAttribute("href"),
    "/bench/new?agent=codex",
  );
  await page.reload();
  await page.getByRole("button", { name: "Collapse codex", exact: true }).waitFor();
  assert.equal(await search.inputValue(), "codex");
  checks.push("Keyboard expansion and search survive a direct reload through the URL");

  holdAgents = true;
  await page.getByRole("button", { name: "Refresh Agents", exact: true }).click();
  await held.promise;
  assert(await page.getByRole("button", { name: "Refresh Agents", exact: true }).isDisabled());
  await search.fill(custom.definition.name);
  holdAgents = false;
  release.resolve();
  await page.waitForFunction(
    () => !document.querySelector<HTMLButtonElement>(".agent-refresh button")?.disabled,
  );
  assert.equal(await search.inputValue(), custom.definition.name);
  failAgents = true;
  await page.getByRole("button", { name: "Refresh Agents", exact: true }).click();
  const stale = page.getByRole("alert").filter({ hasText: "Could not refresh Agents" });
  await stale.waitFor();
  assert.equal(await stale.locator("time").count(), 1);
  assert.equal(await page.locator(".agent-card").count(), 1);
  failAgents = false;
  await page.getByRole("button", { name: "Retry Agents", exact: true }).click();
  await stale.waitFor({ state: "hidden" });
  assert.equal(await search.inputValue(), custom.definition.name);
  checks.push(
    "Slow refresh preserves newer search; failed refresh retains cards and a dated warning; retry restores the catalog",
  );

  await page.getByRole("button", { name: `Expand ${custom.definition.name}`, exact: true }).focus();
  await page.keyboard.press("Enter");
  await page.getByText("No supported credential kinds", { exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Add credentials" }).count(), 0);
  assert.equal(await page.getByTitle("Copy profile command").count(), 0);
  assert.doesNotMatch(await page.locator(".agent-card.is-open").innerText(), /--kind undefined/);
  await page.getByText("Harness definition", { exact: true }).click();
  await page.getByText("Install", { exact: true }).waitFor();
  for (const width of [320, 390, 1280]) {
    await page.setViewportSize({ width, height: 1000 });
    for (const theme of ["light", "dark"]) {
      await page.evaluate((value) => {
        document.documentElement.dataset.theme = value;
      }, theme);
      await page.locator(".agent-card.is-open").scrollIntoViewIfNeeded();
      assert(
        await page
          .locator(".agent-card.is-open")
          .evaluate((element) => element.scrollWidth <= element.clientWidth + 1),
        `Agent card overflow at ${width}`,
      );
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      assert(
        await page
          .getByRole("tablist", { name: "Agents view" })
          .evaluate((element) => element.scrollWidth <= element.clientWidth + 1),
      );
      await page.screenshot({ path: join(output, `details-${width}-${theme}.png`) });
    }
  }
  await page.getByRole("button", { name: "Clear filters", exact: true }).click();
  await page
    .getByRole("button", { name: `Collapse ${custom.definition.name}`, exact: true })
    .click();
  await page.locator(".agent-catalog").scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(output, "cards-desktop.png") });
  const claude = page.getByRole("article", { name: "claude-code", exact: true });
  await claude.getByRole("button", { name: "Add credentials" }).click();
  await claude.locator("button:focus[title='Copy profile command']").waitFor();
  assert.equal(
    await claude.locator(".agent-add-profile code").innerText(),
    "orbit auth add NAME --harness claude-code --kind login --key-stdin",
  );
  checks.push("Only Agents declaring a credential kind offer profile setup and a copyable command");
  checks.push(
    "Long Agent descriptions, full install commands and capability details fit 320/390/1280px in both themes",
  );

  failCompatibility = true;
  await page.getByRole("tab", { name: "Agent × benchmark", exact: true }).click();
  await page
    .getByRole("alert")
    .filter({ hasText: "Synthetic compatibility unavailable" })
    .waitFor();
  failCompatibility = false;
  await page.getByRole("button", { name: "Retry compatibility", exact: true }).click();
  await page.getByRole("checkbox", { name: "Show every Agent" }).check();
  await page
    .getByRole("button", { name: "codex on fixture-benchmark: allowed", exact: false })
    .focus();
  await page.keyboard.press("Enter");
  await page
    .locator(".compat-detail")
    .getByText("allowed: Fixture configuration is compatible", { exact: true })
    .waitFor();
  assert.equal(
    await page.getByRole("link", { name: "Set up evaluation" }).getAttribute("href"),
    "/bench/new?benchmark=fixture-benchmark&agent=codex",
  );
  assert.equal(new URL(page.url()).searchParams.get("selected"), "codex");
  failCompatibility = true;
  await page.getByRole("button", { name: "Refresh compatibility", exact: true }).click();
  const failedMatrix = page
    .getByRole("alert")
    .filter({ hasText: "Could not refresh compatibility" });
  await failedMatrix.waitFor();
  assert.equal(await failedMatrix.locator("time").count(), 1);
  assert(await page.getByRole("checkbox", { name: "Show every Agent" }).isChecked());
  assert(await page.locator(".compat-detail").isVisible());
  const updatedRow = matrix.rows[0];
  assert(updatedRow);
  updatedRow.cells.codex = { state: "blocked", reason: "Updated fixture requirement" };
  failCompatibility = false;
  await page.getByRole("button", { name: "Retry compatibility", exact: true }).click();
  await page
    .locator(".compat-detail")
    .getByText("blocked: Updated fixture requirement", { exact: true })
    .waitFor();
  assert.equal(await page.getByRole("link", { name: "Set up evaluation" }).count(), 0);
  await page.setViewportSize({ width: 320, height: 900 });
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.locator(".compat-detail").scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(output, "compatibility-mobile.png") });
  checks.push(
    "Compatibility has independent retry, retained matrix/selection and fresh details after recovery",
  );

  matrix.rows = [];
  await page.getByRole("button", { name: "Refresh compatibility", exact: true }).click();
  await page.getByRole("heading", { name: "No benchmarks registered" }).waitFor();
  assert.equal(await page.locator(".compat-detail").count(), 0);
  assert.equal(await page.locator(".compat").count(), 0);
  await page.getByRole("tab", { name: /^External policies/ }).click();
  await page.getByRole("heading", { name: "No external policy has run yet" }).waitFor();
  checks.push(
    "Successful empty responses replace obsolete matrix data; external policies retain their empty state",
  );
  assert.deepEqual(errors, []);
  assert.deepEqual(unexpected, []);
  assert.equal(writes, 0);
  await writeFile(
    join(output, "result.json"),
    JSON.stringify({ status: "passed", checks, errors, unexpected, writes }, null, 2),
  );
  console.log(JSON.stringify({ output, checks }));
} catch (error) {
  await page.screenshot({ path: join(output, "failure.png") }).catch(() => undefined);
  await writeFile(
    join(output, "failure.json"),
    JSON.stringify({ error: String(error), checks, errors, unexpected, writes }, null, 2),
  );
  console.error(`Agent browser failed: ${output}`);
  throw error;
} finally {
  release.resolve();
  await browser.close();
  await server.close();
}
