// Real Chromium with explicit diagnostic/configuration/test replies; no actual Agent or notification calls.
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AuthProfile, DoctorReport, NotifyTarget } from "@zjunlp/orbit/contracts";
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
let authReads = 0;
let holdAuth = false;
const authGate = Promise.withResolvers<void>();
const profileName = "synthetic-evaluation-profile";
const targetName = "synthetic-notification-target";
let fail = true;
let failLists = true;
let failStorage = true;
const disk = { path: `/synthetic/work space/${"experiment-".repeat(24)}`, freeGB: 0, totalGB: 10 };
const profiles: AuthProfile[] = [
  {
    name: profileName,
    harness: "codex",
    kind: "api-key",
    baseUrl: `https://example.invalid/${"long-test-service-".repeat(8)}`,
    model: "synthetic-long-model-configuration",
    env: { SYNTHETIC_TEST_FLAG: "enabled" },
    hostNetwork: true,
    secretHint: "masked-test-hint",
    createdAt: "2026-12-01T00:00:00Z",
    updatedAt: "2026-12-01T00:00:00Z",
  },
];
const targets: NotifyTarget[] = [
  {
    name: targetName,
    kind: "webhook",
    on: ["succeeded", "failed", "group"],
    urlHint: `https://${"long-test-host-".repeat(8)}.example.invalid`,
  },
];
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
  if (path === "/api/v1/resources")
    return failStorage
      ? route.fulfill({ status: 503, json: { error: "Synthetic storage failure" } })
      : route.fulfill({ json: { disk } });
  if (path === "/api/v1/doctor")
    return fail
      ? route.fulfill({ status: 503, json: { error: "Synthetic unavailable doctor" } })
      : route.fulfill({ json: report });
  if (path === `/api/v1/auth/${profileName}/test` && request.method() === "POST")
    return route.fulfill({
      json: {
        ok: false,
        runId: "synthetic-auth-check",
        detail:
          "Synthetic Agent response failure\nTest details stay readable without a hover tooltip.",
      },
    });
  if (path === "/api/v1/auth") {
    authReads++;
    if (holdAuth) await authGate.promise;
  }
  if (path === "/api/v1/auth")
    return failLists
      ? route.fulfill({ status: 503, json: { error: "Synthetic profile read failure" } })
      : route.fulfill({ json: { profiles } });
  if (path === "/api/v1/notify")
    return failLists
      ? route.fulfill({ status: 503, json: { error: "Synthetic notification read failure" } })
      : route.fulfill({ json: { targets } });
  if (path === "/api/v1/runs") return route.fulfill({ json: { runs: [], next: null } });
  if (path === "/api/v1/folders") return route.fulfill({ json: { folders: [] } });
  unexpected.push(`${request.method()} ${path}`);
  return route.fulfill({ status: 404, json: { error: "Unexpected synthetic request" } });
});
try {
  await page.goto(`http://127.0.0.1:${address.port}/settings`);
  await page
    .getByRole("alert")
    .getByText("Could not load notification targets.", { exact: true })
    .waitFor();
  const auth = page.getByRole("region", { name: "Auth profiles", exact: true });
  const notify = page.getByRole("region", { name: "Notifications", exact: true });
  const storage = page.getByRole("region", { name: "Local storage", exact: true });
  await storage.getByRole("alert").filter({ hasText: "Synthetic storage failure" }).waitFor();
  assert.equal(await storage.getByText("Active data directory").count(), 0);
  failStorage = false;
  await storage.getByRole("button", { name: "Retry storage" }).click();
  const activePath = storage.getByText(disk.path, { exact: true });
  await activePath.waitFor();
  assert.equal(await storage.locator("strong").textContent(), "0 GB");
  await storage.locator("summary").click();
  await storage.getByText("ORBIT_DATA", { exact: true }).waitFor();
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await storage.getByRole("button", { name: "Copy data directory" }).click();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), disk.path);
  failStorage = true;
  await storage.getByRole("button", { name: "Refresh storage" }).click();
  await storage.getByRole("alert").filter({ hasText: "Showing the last loaded storage" }).waitFor();
  assert(await activePath.isVisible());
  failStorage = false;
  disk.freeGB = 7.5;
  await storage.getByRole("button", { name: "Retry storage" }).click();
  await storage.getByText("7.5 GB", { exact: true }).waitFor();
  checks.push(
    "Local storage reports a full disk, copies the exact data path and retains it through a failed refresh independently of system checks",
  );
  await auth
    .getByRole("alert")
    .getByText("Could not load auth profiles.", { exact: true })
    .waitFor();
  assert.equal(await auth.getByText("No auth profiles yet.", { exact: true }).count(), 0);
  assert.equal(await notify.getByText("No notification targets yet.", { exact: true }).count(), 0);
  failLists = false;
  await auth.getByRole("button", { name: "Retry auth profiles", exact: true }).click();
  await notify.getByRole("button", { name: "Retry notification targets", exact: true }).click();
  await auth.getByText(profileName, { exact: true }).waitFor();
  await notify.getByText(targetName, { exact: true }).waitFor();
  checks.push(
    "Profile/notification failures remain explicit and recover independently without a page reload",
  );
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
      for (const [name, section] of [
        ["storage", storage],
        ["profiles", auth],
        ["notifications", notify],
      ] as const) {
        assert(await section.evaluate((element) => element.scrollWidth <= element.clientWidth + 1));
        const card = section.locator(".settings-config, .settings-disk").first();
        assert(await card.evaluate((element) => element.scrollWidth <= element.clientWidth + 1));
        await card.scrollIntoViewIfNeeded();
        for (const action of await card.getByRole("button").all()) {
          await action.focus();
          assert(
            await action.evaluate((element) => {
              const rect = element.getBoundingClientRect();
              return rect.left >= 0 && rect.right <= innerWidth;
            }),
          );
        }
        await page.screenshot({ path: join(output, `${name}-${width}-${theme}.png`) });
      }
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
  failLists = true;
  await auth.getByRole("button", { name: "Refresh auth profiles", exact: true }).click();
  await notify.getByRole("button", { name: "Refresh notification targets", exact: true }).click();
  await auth
    .getByRole("alert")
    .getByText("Could not refresh auth profiles.", { exact: true })
    .waitFor();
  await notify
    .getByRole("alert")
    .getByText("Could not refresh notification targets.", { exact: true })
    .waitFor();
  assert(await auth.getByText(profileName, { exact: true }).isVisible());
  assert(await notify.getByText(targetName, { exact: true }).isVisible());
  await auth.getByRole("alert").locator("time").waitFor();
  await notify.getByRole("alert").locator("time").waitFor();
  checks.push(
    "Failed list refreshes retain existing masked configurations with explicit receipt times",
  );

  failLists = false;
  holdAuth = true;
  const beforeReads = authReads;
  await auth.getByRole("button", { name: "Retry auth profiles", exact: true }).click();
  const refreshing = auth.getByRole("button", { name: "Refreshing auth profiles…", exact: true });
  await refreshing.waitFor();
  assert(await refreshing.isDisabled());
  assert(await auth.getByText(profileName, { exact: true }).isVisible());
  holdAuth = false;
  authGate.resolve();
  await auth.getByRole("button", { name: "Refresh auth profiles", exact: true }).waitFor();
  assert.equal(authReads, beforeReads + 1);
  assert.equal(await auth.getByRole("alert").count(), 0);
  await auth
    .getByRole("button", { name: `Run Agent test for ${profileName}`, exact: true })
    .click();
  await auth.getByRole("alert").getByText("Agent test failed.", { exact: true }).waitFor();
  await auth.getByText("Test details stay readable", { exact: false }).waitFor();
  assert.equal(
    await auth.getByRole("link", { name: "View test run", exact: true }).getAttribute("href"),
    "/runs/synthetic-auth-check",
  );
  await auth.scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(output, "profile-test-feedback.png") });
  checks.push(
    "Slow list reads keep existing cards and disable repeated refresh; fixture Agent failure exposes its details and Run link",
  );

  profiles.splice(0);
  targets.splice(0);
  await auth.getByRole("button", { name: "Refresh auth profiles", exact: true }).click();
  await notify.getByRole("button", { name: "Retry notification targets", exact: true }).click();
  await auth.getByText("No auth profiles yet.", { exact: true }).waitFor();
  await notify.getByText("No notification targets yet.", { exact: true }).waitFor();
  assert.equal(await auth.getByText(profileName, { exact: true }).count(), 0);
  assert.equal(await notify.getByText(targetName, { exact: true }).count(), 0);
  assert.equal(await auth.getByRole("alert").count(), 0);
  assert.equal(await notify.getByRole("alert").count(), 0);
  checks.push(
    "Successful empty refresh removes obsolete configurations and errors without implying a failed read is empty",
  );
  assert.equal(
    writes,
    1,
    "Only the explicit fixture Agent test is invoked; no notification or deletion",
  );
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
  authGate.resolve();
  await browser.close();
  await server.close();
}
