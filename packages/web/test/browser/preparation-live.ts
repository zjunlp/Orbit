// Built Web, actual daemon and one bounded manual-preparation Run. No API fixtures or downloads.
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { OrbitClient } from "../../../orbit/src/client/index.ts";
import { orbitPaths } from "../../../orbit/src/config/paths.ts";
import { isTerminal } from "../../../orbit/src/contracts/index.ts";
import { startDaemon } from "../../../orbit/src/daemon/server.ts";

const output = await mkdtemp(join(tmpdir(), "orbit-preparation-live-"));
const daemon = await startDaemon(orbitPaths({ ORBIT_HOME: join(output, "home") }), {
  port: 0,
  tickMs: 100,
  self: [process.execPath, fileURLToPath(new URL("../../../orbit/src/bin.ts", import.meta.url))],
});
const client = new OrbitClient({ url: daemon.url, token: daemon.token, pid: process.pid });
const browser = await chromium.launch({
  ...(process.env.ORBIT_CHROMIUM_PATH ? { executablePath: process.env.ORBIT_CHROMIUM_PATH } : {}),
  args: ["--no-sandbox"],
});
const context = await browser.newContext({ viewport: { width: 1280, height: 960 } });
const page = await context.newPage();
page.setDefaultTimeout(15000);
const errors: string[] = [],
  checks: string[] = [];
page.on("pageerror", (error) => errors.push(error.message));
try {
  assert((await client.doctor()).ok, "Isolated daemon doctor failed");
  const catalog = await client.benchResources();
  const recipe = catalog.recipes.find((r) => r.id === "legalbench");
  assert(recipe, "The manual preparation recipe is available");
  assert(
    recipe.resources.every((r) => r.kind === "manual"),
    "Use a manual-only preparation with no automatic downloads",
  );
  const code = await client.loginCode();
  await page.goto(
    `${daemon.url}/login?code=${encodeURIComponent(code.code)}&next=${encodeURIComponent("/benchmarks?mode=resources&family=legalbench")}`,
  );
  await page.getByRole("heading", { name: "Prepare a benchmark", exact: true }).waitFor();
  await page.getByRole("heading", { name: recipe.name, exact: true }).waitFor();
  assert.equal(
    await page.getByRole("combobox", { name: "Benchmark", exact: true }).locator("option").count(),
    catalog.recipes.length + 1,
  );
  assert.equal((await client.list()).length, 0);
  await page.getByText("Read preparation guide", { exact: true }).click();
  await page.getByRole("button", { name: "Copy guide", exact: true }).waitFor();
  const guide = await client.benchGuide(recipe.id);
  assert(guide.markdown.startsWith("#"));
  assert.equal((await page.locator(".preparation-guide .md pre").count()) > 0, true);
  assert.equal((await client.list()).length, 0);
  assert.equal((await client.benchmarks()).length, 0);
  await page.setViewportSize({ width: 320, height: 900 });
  await page.locator(".preparation-guide .md").scrollIntoViewIfNeeded();
  assert(
    await page.locator(".preparation-page").evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
  );
  await page.screenshot({ path: join(output, "guide-mobile.png") });
  await page.getByText("Read preparation guide", { exact: true }).click();
  await page.setViewportSize({ width: 1280, height: 960 });
  checks.push(
    "Built Web reads the real bundled LegalBench guide and renders its commands at 320px without creating a Run or registration",
  );
  const destination = join(output, "manual-preparation");
  await page.getByLabel("Preparation directory", { exact: true }).fill(destination);
  await page.getByText("Manual setup required", { exact: true }).waitFor();
  assert.equal(await page.getByLabel("Download proxy (optional)").count(), 0);
  assert(recipe.steps.every((step) => !step.startsWith("Download or reuse")));
  await page.getByRole("button", { name: "Check setup and register", exact: true }).click();
  await page
    .getByRole("heading", { name: "Action needed", exact: true })
    .waitFor({ timeout: 60000 });
  const runId = new URL(page.url()).searchParams.get("preparation");
  assert(runId);
  const status = await client.benchPreparation(runId);
  assert.equal(status.state, "needs_input");
  assert.equal(status.run.state, "succeeded");
  assert.equal(status.run.cleanup, "done");
  assert.equal(status.run.lease?.state, "released");
  assert(status.pending.length > 0);
  assert.deepEqual(status.registrations, []);
  assert.deepEqual(status.resources, {});
  assert.equal(status.input?.directory, destination);
  assert.equal((await client.list()).length, 1);
  assert.equal((await client.benchJobs()).length, 0);
  assert.equal((await client.ledger()).leases.length, 0);
  checks.push(
    "Actual built Web creates one manual preparation Run; missing native inputs remain actionable, with no downloads, registration or evaluation and confirmed cleanup/release",
  );
  await page
    .getByLabel("Preparation directory", { exact: true })
    .fill(join(output, "edited-draft"));
  await page.getByRole("button", { name: "Refresh preparation", exact: true }).click();
  await page.getByRole("button", { name: "Continue preparation", exact: true }).waitFor();
  await page.waitForFunction(
    () =>
      !Array.from(document.querySelectorAll("button")).find(
        (b) => b.textContent === "Refresh preparation",
      )?.disabled,
  );
  assert.equal(
    await page.getByLabel("Preparation directory", { exact: true }).inputValue(),
    join(output, "edited-draft"),
  );
  await page.reload();
  await page.getByRole("heading", { name: "Action needed", exact: true }).waitFor();
  assert.equal(
    await page.getByLabel("Preparation directory", { exact: true }).inputValue(),
    destination,
  );
  assert.equal(
    await page.getByRole("button", { name: "Cancel preparation", exact: true }).count(),
    0,
  );
  await page
    .getByRole("heading", { name: "Prepare a benchmark", exact: true })
    .scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(output, "desktop.png") });
  for (const theme of ["light", "dark"]) {
    await page.setViewportSize({ width: 320, height: 900 });
    await page.evaluate((value) => {
      document.documentElement.dataset.theme = value;
    }, theme);
    await page.locator(".preparation-record").scrollIntoViewIfNeeded();
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert(
      await page
        .locator(".preparation-page")
        .evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
    );
    await page.screenshot({ path: join(output, `mobile-${theme}.png`) });
  }
  checks.push(
    "Real status refresh preserves edits; direct reload restores submitted inputs; terminal controls and 320px layouts remain usable",
  );
  await page.getByRole("button", { name: "New preparation", exact: true }).click();
  assert.equal(new URL(page.url()).searchParams.get("preparation"), null);
  assert.equal((await client.list()).length, 1);
  assert.deepEqual(errors, []);
  await writeFile(
    join(output, "result.json"),
    JSON.stringify(
      {
        result: "passed",
        checks,
        scope:
          "Actual manual-only preparation; no external downloads, Docker/GPU/model execution or benchmark-validity claim",
      },
      null,
      2,
    ),
  );
  console.log(JSON.stringify({ output, checks }));
} finally {
  for (const run of await client.list()) if (!isTerminal(run.state)) await client.cancel(run.id);
  for (let attempt = 0; attempt < 40; attempt++) {
    if ((await client.list()).every((run) => isTerminal(run.state) && run.cleanup === "done"))
      break;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  await context.close();
  await browser.close();
  await daemon.stop();
}
