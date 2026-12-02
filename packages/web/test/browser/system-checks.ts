// Real Chromium with explicit daemon diagnostic replies; no Docker, Agent or notification calls.
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { DoctorReport } from "@zjunlp/orbit/contracts";
import { chromium } from "playwright-core";
import { createServer } from "vite";

const output = await mkdtemp(join(tmpdir(), "orbit-system-checks-browser-"));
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
const page = await browser.newPage({ viewport: { width: 1280, height: 960 } });
page.setDefaultTimeout(15000);
const checks: string[] = [];
const errors: string[] = [];
const unexpected: string[] = [];
let writes = 0;
let fail = true;
let report: DoctorReport = {
  ok: false,
  checks: [
    {
      name: "orbit data",
      ok: true,
      warn: true,
      detail: `/synthetic/${"long-data-directory-".repeat(12)} low on space`,
    },
    { name: "git", ok: true, warn: false, detail: "git version fixture" },
    {
      name: "docker permissions",
      ok: true,
      warn: true,
      detail:
        "Docker userns-remap is enabled. Output/metrics bind mounts may reject writes; verify the Run user.",
    },
    { name: "docker", ok: false, warn: false, detail: "Synthetic Docker connection failure" },
  ],
};
page.on("pageerror", (error) => errors.push(error.message));
await page.route("**/api/v1/**", async (route) => {
  const request = route.request();
  const path = new URL(request.url()).pathname;
  if (request.method() !== "GET") writes++;
  if (path === "/api/v1/stream")
    return route.fulfill({ contentType: "text/event-stream", body: ": fixture\n\n" });
  if (path === "/api/v1/health") return route.fulfill({ json: { ok: true } });
  if (path === "/api/v1/doctor")
    return fail
      ? route.fulfill({ status: 503, json: { error: "Synthetic unavailable doctor" } })
      : route.fulfill({ json: report });
  if (path === "/api/v1/auth") return route.fulfill({ json: { profiles: [] } });
  if (path === "/api/v1/notify") return route.fulfill({ json: { targets: [] } });
  if (path === "/api/v1/runs") return route.fulfill({ json: { runs: [], next: null } });
  if (path === "/api/v1/folders") return route.fulfill({ json: { folders: [] } });
  unexpected.push(`${request.method()} ${path}`);
  return route.fulfill({ status: 404, json: { error: "Unexpected synthetic request" } });
});
try {
  await page.goto(`http://127.0.0.1:${address.port}/settings`);
  const panel = page.getByRole("region", { name: "System checks", exact: true });
  await panel
    .getByRole("alert")
    .getByText("Could not load system checks.", { exact: true })
    .waitFor();
  assert.equal(await panel.getByText("No reported problems", { exact: true }).count(), 0);
  fail = false;
  await panel.getByRole("button", { name: "Retry system checks", exact: true }).click();
  await panel.getByText("3 need attention", { exact: true }).waitFor();
  assert.equal(
    await panel
      .locator(".system-check-list")
      .first()
      .locator("li")
      .first()
      .locator("strong")
      .textContent(),
    "docker",
  );
  await panel.getByText("Failed", { exact: true }).waitFor();
  await panel.getByText("Docker userns-remap is enabled.", { exact: false }).waitFor();
  assert.equal(
    await panel
      .getByRole("link", { name: "Rootless UID mapping", exact: true })
      .getAttribute("href"),
    "https://docs.docker.com/engine/security/rootless/uid-gid-mapping/",
  );
  await panel.locator("summary").click();
  await panel.getByText("git version fixture", { exact: true }).waitFor();
  await panel.locator("summary").click();
  checks.push(
    "Initial diagnostic failure is visible and retryable; failed and warned checks precede collapsible passed checks with namespace help links",
  );

  for (const width of [320, 390, 1024]) {
    for (const theme of ["light", "dark"]) {
      await page.setViewportSize({ width, height: 900 });
      await page.evaluate((value) => {
        document.documentElement.dataset.theme = value;
      }, theme);
      assert(await panel.evaluate((element) => element.scrollWidth <= element.clientWidth + 1));
      assert(
        await page
          .locator(".page")
          .evaluate((element) => element.scrollWidth <= element.clientWidth + 1),
      );
      for (const row of await panel.locator(".system-check").all())
        assert(await row.evaluate((element) => element.scrollWidth <= element.clientWidth + 1));
      await panel.scrollIntoViewIfNeeded();
      await page.screenshot({ path: join(output, `system-checks-${width}-${theme}.png`) });
    }
  }
  checks.push(
    "320/390/1024 px light/dark layouts retain readable diagnostic details and actions without horizontal overflow",
  );
  fail = true;
  await panel.getByRole("button", { name: "Refresh system checks", exact: true }).click();
  await panel
    .getByRole("alert")
    .getByText("System check refresh failed.", { exact: true })
    .waitFor();
  await panel.getByText("Showing the last received report.", { exact: true }).waitFor();
  await panel.getByText("Synthetic Docker connection failure", { exact: true }).waitFor();
  await panel.locator("time").waitFor();
  await page.screenshot({ path: join(output, "stale-system-checks.png") });
  checks.push(
    "A failed refresh preserves the previous report with its receipt time and an explicit stale warning",
  );
  fail = false;
  report = {
    ok: true,
    checks: [{ name: "docker", ok: true, warn: false, detail: "Synthetic recovered Docker" }],
  };
  await panel.getByRole("button", { name: "Retry system checks", exact: true }).click();
  await panel.getByText("No reported problems", { exact: true }).waitFor();
  assert.equal(await panel.getByRole("alert").count(), 0);
  assert.equal(
    await panel.getByText("Synthetic Docker connection failure", { exact: true }).count(),
    0,
  );
  report = { ok: true, checks: [] };
  await panel.getByRole("button", { name: "Refresh system checks", exact: true }).click();
  await panel.getByText("No checks were returned.", { exact: true }).waitFor();
  assert.equal(await panel.getByText("No reported problems", { exact: true }).count(), 0);
  checks.push(
    "Recovery removes obsolete findings, and an empty report is not presented as healthy",
  );
  assert.equal(writes, 0);
  assert.deepEqual(errors, []);
  assert.deepEqual(unexpected, []);
  await writeFile(
    join(output, "result.json"),
    JSON.stringify({ evidence: "real Chromium; explicit API fixtures", checks }, null, 2),
  );
  console.log(JSON.stringify({ output, checks }));
} catch (error) {
  await writeFile(
    join(output, "failure.json"),
    JSON.stringify({ error: String(error), errors, unexpected, checks }, null, 2),
  );
  await page
    .screenshot({ path: join(output, "failure.png"), fullPage: true })
    .catch(() => undefined);
  console.error(`System checks browser failed: ${output}`);
  throw error;
} finally {
  await browser.close();
  await server.close();
}
