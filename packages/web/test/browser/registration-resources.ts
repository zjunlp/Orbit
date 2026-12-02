// Real Chromium with explicit registration-check fixtures; no daemon writes or experiments.
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { createServer } from "vite";
import { BenchRegistrationCheck, type BenchResources } from "../../../orbit/src/contracts/index.ts";

const output = await mkdtemp(join(tmpdir(), "orbit-registration-resources-browser-"));
const errors: string[] = [],
  unexpected: string[] = [],
  checks: string[] = [];
let requests = 0;
const definition = {
  name: "resource-tutorial",
  adapter: "/synthetic/adapter.py",
  path: "/synthetic/tutorial",
  resources: "/synthetic/tutorial/resources.json",
};
let file: BenchResources | null | undefined = {
  version: 1,
  default: { cpus: 1, memGB: 8, gpus: 0, timeoutMin: 2 },
  tasks: Object.fromEntries(
    Array.from({ length: 12 }, (_, index) => [
      `task-${String(index + 1).padStart(2, "0")}${index === 11 ? `-${"long-task-name".repeat(8)}` : ""}`,
      { gpus: 1, gpuReservationGB: 2, memGB: 2 },
    ]),
  ),
};
const server = await createServer({
  root: fileURLToPath(new URL("../..", import.meta.url)),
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
const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } });
page.setDefaultTimeout(15000);
page.on("pageerror", (error) => errors.push(error.message));
await page.route("**/api/v1/**", async (route) => {
  const path = new URL(route.request().url()).pathname;
  if (path.endsWith("/benchmarks/check")) {
    requests++;
    assert.equal(route.request().method(), "POST");
    return route.fulfill({
      json: BenchRegistrationCheck.parse({
        definition: route.request().postDataJSON(),
        resourceFile: file,
        coverage: { total: 12, supported: 12, suites: [], reasons: [] },
        metrics: [],
        existing: false,
      }),
    });
  }
  if (route.request().method() !== "GET") {
    unexpected.push(path);
    return route.fulfill({ status: 400, json: { error: "Unexpected mutation" } });
  }
  if (path.endsWith("/stream"))
    return route.fulfill({ contentType: "text/event-stream", body: ": fixture\n\n" });
  if (path.endsWith("/health")) return route.fulfill({ json: { ok: true } });
  if (path.endsWith("/benchmarks")) return route.fulfill({ json: [] });
  if (path.endsWith("/catalog")) return route.fulfill({ json: { entries: [], supported: [] } });
  if (path.endsWith("/runs")) return route.fulfill({ json: { runs: [], next: null } });
  unexpected.push(path);
  return route.fulfill({ status: 404, json: { error: "Unexpected read" } });
});
try {
  await page.goto(`http://127.0.0.1:${address.port}/benchmarks?mode=add`);
  await page.getByRole("button", { name: "Import definition", exact: true }).click();
  const input = page.getByRole("textbox", { name: "Definition JSON", exact: true });
  const check = page.getByRole("button", { name: "Check definition", exact: true });
  const register = page.getByRole("button", { name: "Register local setup", exact: true });
  await input.fill(JSON.stringify(definition));
  await check.click();
  const preview = page.getByRole("region", { name: "Solve resource overrides", exact: true });
  await preview.waitFor();
  const value = (container: typeof preview, label: string) =>
    container
      .locator(":scope > .registration-resource-values > div")
      .filter({ has: page.getByText(label, { exact: true }) })
      .locator("dd");
  assert.equal(await value(preview, "GPU count").textContent(), "0");
  await preview.getByText("this check does not execute solve.", { exact: false }).waitFor();
  await preview.getByText("Task entries (12)", { exact: true }).focus();
  await page.keyboard.press("Enter");
  assert.equal(await preview.locator("article").count(), 5);
  assert.equal(await value(preview.locator("article").first(), "CPU cores").textContent(), "1");
  assert.equal(await value(preview.locator("article").first(), "GPU count").textContent(), "1");
  assert.equal(await value(preview.locator("article").first(), "RAM (GiB)").textContent(), "2");
  await preview.getByRole("button", { name: "Next resource tasks", exact: true }).click();
  await preview.getByRole("button", { name: "Next resource tasks", exact: true }).click();
  assert.equal(await preview.locator("article").count(), 2);
  await preview
    .getByRole("searchbox", { name: "Find a resource task", exact: true })
    .fill("  TASK-12  ");
  assert.equal(await preview.locator("article").count(), 1);
  await page.screenshot({ path: join(output, "desktop.png"), fullPage: true });
  for (const theme of ["light", "dark"]) {
    await page.setViewportSize({ width: 320, height: 900 });
    await page.evaluate((theme) => {
      document.documentElement.dataset.theme = theme;
    }, theme);
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await preview.locator("article").scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(output, `mobile-${theme}.png`) });
  }
  checks.push(
    "File GPU zero remains visible; task entries override it and inherit other defaults; twelve entries are paged/searchable and long IDs fit 320px themes",
  );
  await preview
    .getByRole("searchbox", { name: "Find a resource task", exact: true })
    .fill("missing");
  await preview.getByText("No resource tasks match this search.", { exact: true }).waitFor();
  await input.fill(JSON.stringify({ ...definition, name: "changed" }));
  assert.equal(await preview.count(), 0);
  assert(await register.isDisabled());
  file = { version: 1, default: { gpus: 1 }, tasks: {} };
  await check.click();
  await preview.waitFor();
  assert.equal(await value(preview, "GPU count").textContent(), "1");
  await preview.getByText("Task entries (0)", { exact: true }).click();
  await preview.getByText("Every task inherits the file defaults.", { exact: true }).waitFor();
  checks.push(
    "Editing the definition clears the old preview; rechecking shows current file values without registering or running",
  );
  file = null;
  await input.fill(
    JSON.stringify({ name: "adapter-only", adapter: "harbor", path: "/synthetic/tasks" }),
  );
  await check.click();
  await preview
    .getByText("No resource file; the adapter supplies solve requests.", { exact: true })
    .waitFor();
  file = undefined;
  await input.fill(JSON.stringify(definition));
  await check.click();
  await preview
    .getByText("Resource preview is unavailable from this daemon.", { exact: false })
    .waitFor();
  assert.equal(await preview.locator("dl").count(), 0);
  assert.equal(requests, 4);
  assert.deepEqual(unexpected, []);
  assert.deepEqual(errors, []);
  checks.push(
    "No-file setups and old-server missing previews stay distinct; no invented default values or extra resource reads",
  );
  await writeFile(
    join(output, "checks.json"),
    JSON.stringify(
      {
        checks,
        scope: "Synthetic API with real Chromium; no runtime readiness claim or experiments",
      },
      null,
      2,
    ),
  );
  console.log(JSON.stringify({ output, checks }));
} catch (error) {
  await page.screenshot({ path: join(output, "failure.png"), fullPage: true }).catch(() => {});
  await writeFile(join(output, "failure.html"), await page.content());
  console.error(`Registration resources browser: ${output}`);
  throw error;
} finally {
  await browser.close();
  await server.close();
}
