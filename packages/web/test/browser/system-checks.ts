// Real Chromium with explicit diagnostic/configuration/test replies; no actual Agent or notification calls.
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  AuthProfile,
  DoctorReport,
  NotifyTarget,
  StorageStatus,
} from "@zjunlp/orbit/contracts";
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
let doctorReads = 0;
let resourcesReads = 0;
let storageReads = 0;
let storageReport: StorageStatus | undefined;
let holdStorage = false;
const storageGate = Promise.withResolvers<void>();
const disk: NonNullable<StorageStatus["disk"]> = {
  path: `/synthetic/work space/${"experiment-".repeat(24)}`,
  freeGB: 0,
  totalGB: 10,
};
const homeDetail = (message: string) =>
  `Orbit state disk (ORBIT_HOME: /synthetic/${"directory".repeat(24)}/home (A): 1): ${message}`;
const lowSpace = homeDetail(
  "0 MiB free. Orbit requires at least 256 MiB free for database updates. Free space on this disk and retry.",
);
let admissionReason: string | null = lowSpace;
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
  if (path === "/api/v1/storage") {
    storageReads++;
    if (!storageReport) return route.fulfill({ status: 404, json: { error: "Older daemon" } });
    if (holdStorage) await storageGate.promise;
    return failStorage
      ? route.fulfill({ status: 503, json: { error: "Storage report unavailable" } })
      : route.fulfill({ json: storageReport });
  }
  if (path === "/api/v1/resources") {
    resourcesReads++;
    return failStorage
      ? route.fulfill({ status: 503, json: { error: "Synthetic storage failure" } })
      : route.fulfill({ json: { disk } });
  }
  if (path === "/api/v1/ledger")
    return route.fulfill({
      json: {
        nodes: [],
        leases: [],
        queued: [],
        resources: {
          node: "synthetic",
          gpus: [],
          gpuError: null,
          probedAt: new Date().toISOString(),
          cpu: { count: 16, load1: 1, busy: 1 },
          memory: { totalGB: 64, availableGB: 32 },
          disk,
          admission: { starting: 0, maxStarting: 1, reason: admissionReason },
        },
      },
    });
  if (path === "/api/v1/doctor") {
    doctorReads++;
    return fail
      ? route.fulfill({ status: 503, json: { error: "Synthetic unavailable doctor" } })
      : route.fulfill({ json: report });
  }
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
  await storage.getByRole("button", { name: "Retry data disk" }).click();
  const activePath = storage.getByText(disk.path, { exact: true });
  await activePath.waitFor();
  assert.equal(await storage.locator(".num strong").textContent(), "0 GB");
  await storage.locator("summary").click();
  await storage.getByText("ORBIT_DATA", { exact: true }).waitFor();
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await storage.getByRole("button", { name: "Copy orbit config", exact: true }).click();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), "orbit config");
  await storage.getByRole("button", { name: "Copy data directory" }).click();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), disk.path);
  failStorage = true;
  await storage.getByRole("button", { name: "Refresh data disk" }).click();
  await storage
    .getByRole("alert")
    .filter({ hasText: "Showing the last loaded data disk" })
    .waitFor();
  assert(await activePath.isVisible());
  failStorage = false;
  disk.freeGB = 7.5;
  await storage.getByRole("button", { name: "Retry data disk" }).click();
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
  const beforeHomeCheck = doctorReads;
  disk.freeGB = 900;
  disk.totalGB = 0;
  await storage.getByRole("button", { name: "Refresh data disk" }).click();
  await storage.getByText("Unavailable", { exact: true }).waitFor();
  assert.equal(await storage.locator(".num strong").count(), 0);
  disk.totalGB = 1000;
  await storage.getByRole("button", { name: "Refresh data disk" }).click();
  await storage.getByText("900 GB", { exact: true }).waitFor();
  const home = { name: "orbit home", ok: false, warn: false, detail: lowSpace };
  report = {
    ok: false,
    checks: [home, { name: "orbit data", ok: true, warn: false, detail: "900 GB free" }],
  };
  await panel.getByRole("button", { name: "Refresh system checks" }).click();
  await panel.getByText(lowSpace, { exact: true }).waitFor();
  assert(
    await storage.getByText(lowSpace, { exact: true }).isVisible(),
    "A full state disk must be visible next to the separate healthy data disk",
  );
  assert.equal(doctorReads, beforeHomeCheck + 1, "Local storage shares the system check report");
  const stateDisk = storage.getByRole("region", { name: "State disk", exact: true });
  await stateDisk.getByText("Failed", { exact: true }).waitFor();
  await stateDisk.getByRole("button", { name: "Copy state disk check" }).click();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), lowSpace);
  await page.setViewportSize({ width: 320, height: 900 });
  for (const section of [panel, stateDisk, storage])
    assert(await section.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
  await stateDisk.scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(output, "state-disk-320.png") });
  for (const problem of [
    "no free inodes for database files. Free space on this disk and retry.",
    "cannot check available space (EACCES). Check access to this directory and retry.",
  ]) {
    home.detail = homeDetail(problem);
    await stateDisk.getByRole("button", { name: "Refresh state disk" }).click();
    await stateDisk.getByText(home.detail, { exact: true }).waitFor();
    assert(await panel.getByText(home.detail, { exact: true }).isVisible());
    assert(await storage.getByText("900 GB", { exact: true }).isVisible());
  }
  fail = true;
  await stateDisk.getByRole("button", { name: "Refresh state disk" }).click();
  await stateDisk.getByRole("alert").filter({ hasText: "Showing the last loaded" }).waitFor();
  assert(await stateDisk.getByText(home.detail, { exact: true }).isVisible());
  assert(await stateDisk.locator("time").isVisible());
  assert(await stateDisk.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
  fail = false;
  home.ok = true;
  report.ok = true;
  home.detail = homeDetail("900 MiB free for the database");
  await stateDisk.getByRole("button", { name: "Retry state disk" }).click();
  await stateDisk.getByText("Passed", { exact: true }).waitFor();
  await panel.getByText("No reported problems", { exact: true }).waitFor();
  assert.equal(await stateDisk.getByRole("alert").count(), 0);
  assert.equal(await page.getByText(/EACCES/).count(), 0);
  fail = true;
  await panel.getByRole("button", { name: "Refresh system checks" }).click();
  await stateDisk.getByRole("alert").waitFor();
  assert.equal(await stateDisk.getByText("Passed", { exact: true }).count(), 0);
  assert(await stateDisk.getByText(home.detail, { exact: true }).isVisible());
  fail = false;
  report.checks = [];
  await panel.getByRole("button", { name: "Retry system checks" }).click();
  await stateDisk.getByText("The daemon did not report a state disk check.").waitFor();
  assert.equal(await stateDisk.getByText("Passed", { exact: true }).count(), 0);
  assert.equal(doctorReads, beforeHomeCheck + 7);
  const capacity = storage.getByRole("region", { name: "Data disk", exact: true });
  const blocked = "4.9/1000 GB free. New local Runs wait until at least 5 GB is free.";
  disk.freeGB = 4.9;
  report = {
    ok: false,
    checks: [home, { name: "orbit data", ok: false, warn: false, detail: blocked }],
  };
  await capacity.getByRole("button", { name: "Refresh data disk" }).click();
  await capacity.getByText("4.9 GB", { exact: true }).waitFor();
  await panel.getByRole("button", { name: "Refresh system checks" }).click();
  await capacity.getByText(blocked, { exact: true }).waitFor();
  await capacity.getByRole("button", { name: "Copy data disk check" }).click();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), blocked);
  assert(await capacity.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
  disk.freeGB = 5;
  report = {
    ok: true,
    checks: [home, { name: "orbit data", ok: true, warn: true, detail: "5/1000 GB free" }],
  };
  await capacity.getByRole("button", { name: "Recheck storage" }).click();
  await capacity.getByText("5 GB", { exact: true }).waitFor();
  await capacity.getByText(blocked, { exact: true }).waitFor({ state: "hidden" });
  checks.push(
    "Local storage shows a blocked data disk independently of the state disk and rechecks both capacity and admission",
  );
  checks.push(
    "State and data disks stay distinct through low space, inode exhaustion, access errors, stale reads, recovery and older reports",
  );
  await page.setViewportSize({ width: 1024, height: 900 });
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
  await page.setViewportSize({ width: 320, height: 900 });
  const fullReads = resourcesReads;
  const previousDoctorReads = doctorReads;
  const previousStorageReads = storageReads;
  const required = `/synthetic/${"physical-".repeat(22)}/data`;
  storageReport = {
    home: `/synthetic/${"directory".repeat(24)}/home (A): 1`,
    data: disk.path,
    dataSource: "env",
    boundData: required,
    stateCheck: { ...home, ok: false, detail: lowSpace },
    dataCheck: { name: "orbit data", ok: true, warn: true, detail: "Low on space" },
    disk,
  };
  failStorage = true;
  await page.goto(`http://127.0.0.1:${address.port}/settings`);
  await panel.getByText("5/1000 GB free", { exact: true }).waitFor();
  await storage.getByRole("alert").filter({ hasText: "Storage report unavailable" }).waitFor();
  assert.equal(resourcesReads, fullReads);
  const retry = storage.getByRole("button", { name: "Retry storage" });
  const recheck = storage.getByRole("button", { name: "Recheck storage" });
  failStorage = false;
  await retry.click();
  await stateDisk.getByText(/at least 256 MiB free/).waitFor();
  assert.equal((await stateDisk.innerText()).split(storageReport.home).length, 2);
  await stateDisk.getByRole("button", { name: "Copy state disk check" }).click();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), lowSpace);
  await stateDisk.getByText("Failed", { exact: true }).waitFor();
  await capacity.getByText("Warning", { exact: true }).waitFor();
  await capacity.getByText(/ORBIT_DATA environment variable/).waitFor();
  await capacity.getByText("Data directory locked").waitFor();
  await storage.locator("summary").click();
  await storage.getByRole("button", { name: "Copy orbit config --json" }).click();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), "orbit config --json");
  await capacity.getByText(/mount the data at the same path/).waitFor();
  await capacity.getByRole("button", { name: "Copy required data directory" }).click();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), required);
  await stateDisk.getByRole("button", { name: "Copy Orbit home" }).click();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), storageReport.home);
  for (const section of [stateDisk, capacity, storage])
    assert(await section.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
  await storage.scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(output, "bound-storage-320.png") });
  storageReport.dataSource = "config";
  storageReport.disk = null;
  storageReport.stateCheck = home;
  storageReport.dataCheck = {
    name: "orbit data",
    ok: false,
    warn: false,
    detail: `${disk.path} is unavailable. Restore the original data disk.`,
  };
  holdStorage = true;
  await recheck.focus();
  await page.keyboard.press("Enter");
  await storage.getByText("Checking storage…").waitFor();
  assert(await recheck.isDisabled());
  assert(await activePath.isVisible());
  holdStorage = false;
  storageGate.resolve();
  await capacity.getByText("Unavailable", { exact: true }).waitFor();
  await capacity.getByText(/Saved setting in config.json/).waitFor();
  await capacity.getByText("Data path is unavailable. Restore the original data disk.").waitFor();
  await stateDisk.getByText("Passed", { exact: true }).waitFor();
  assert.equal(await capacity.locator(".num strong").count(), 0);
  assert.equal(await capacity.getByText("Active data directory").count(), 0);
  const copyDiagnostic = capacity.getByRole("button", { name: "Copy data disk check" });
  await copyDiagnostic.click();
  assert.equal(
    await page.evaluate(() => navigator.clipboard.readText()),
    storageReport.dataCheck.detail,
  );
  const manualCopy = async (name: string, text: string) => {
    const button = storage.getByRole("button", { name, exact: true });
    await button.press("Enter");
    const dialog = page.getByRole("dialog", { name, exact: true });
    const input = dialog.getByRole("textbox", { name: /Copy the selected text manually/ });
    await input.waitFor();
    assert(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
    assert.equal(
      await input.evaluate((el) =>
        el instanceof HTMLTextAreaElement && el.readOnly && el === document.activeElement
          ? el.value.slice(el.selectionStart, el.selectionEnd)
          : null,
      ),
      text,
    );
    assert.equal(await input.inputValue(), text);
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    assert(await button.evaluate((el) => el === document.activeElement));
  };
  assert(await page.evaluate(() => window.isSecureContext));
  await page.evaluate(() =>
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async () => {
          throw new DOMException("Synthetic denial", "NotAllowedError");
        },
      },
    }),
  );
  await manualCopy("Copy data disk check", storageReport.dataCheck.detail);
  await manualCopy("Copy state disk check", storageReport.stateCheck.detail);
  await page.evaluate(() =>
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined }),
  );
  await manualCopy("Copy required data directory", required);
  await manualCopy("Copy data directory", disk.path);
  await manualCopy("Copy Orbit home", storageReport.home);
  await manualCopy("Copy orbit config --json", "orbit config --json");
  const delayed = await page.evaluateHandle(() => {
    const gate = Promise.withResolvers<void>();
    let attempted = false;
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: () => {
          attempted = true;
          return gate.promise;
        },
      },
    });
    return () => {
      gate.reject(new DOMException("Late denial", "NotAllowedError"));
      return attempted;
    };
  });
  await copyDiagnostic.click();
  await recheck.focus();
  assert(await delayed.evaluate((reject) => reject()));
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
  assert(await recheck.evaluate((el) => el === document.activeElement));
  assert.equal(await page.getByRole("dialog").count(), 0);
  await delayed.dispose();
  await page.evaluate(() => Reflect.deleteProperty(navigator, "clipboard"));
  checks.push(
    "Storage copies only the requested path, command or full diagnostic. A denied or unavailable clipboard selects the text at 320px. A late denial preserves focus.",
  );
  failStorage = true;
  await recheck.click();
  await storage
    .getByRole("alert")
    .filter({ hasText: /Showing the last loaded storage/ })
    .waitFor();
  assert(await storage.locator("time").isVisible());
  assert.equal(await stateDisk.getByText("Passed", { exact: true }).count(), 0);
  assert(await activePath.isVisible());
  storageReport.dataSource = "default";
  storageReport.dataCheck = {
    name: "orbit data",
    ok: true,
    warn: false,
    detail: "Capacity restored",
  };
  storageReport.boundData = null;
  storageReport.disk = disk;
  failStorage = false;
  await retry.click();
  await capacity.getByText(/Default location under Orbit home/).waitFor();
  assert.equal(await copyDiagnostic.count(), 0);
  assert.equal(await capacity.getByText("Data directory locked").count(), 0);
  assert.equal(await storage.getByRole("alert").count(), 0);
  storageReport.dataSource = "legacy";
  storageReport.boundData = storageReport.data;
  await recheck.click();
  await capacity.getByText(/Existing flat layout in Orbit home/).waitFor();
  assert.equal(await capacity.getByText("Required physical directory").count(), 0);
  assert.equal(storageReads, previousStorageReads + 6);
  assert.equal(resourcesReads, fullReads);
  assert.equal(doctorReads, previousDoctorReads + 1);
  checks.push(
    "Storage refresh and retry use only /storage. A missing disk preserves the known paths and independent state check. Bound directories fit at 320px and copy exactly.",
  );
  disk.freeGB = 900;
  disk.freeInodes = 0;
  storageReport.dataCheck = {
    name: "orbit data",
    ok: false,
    warn: false,
    detail: `${disk.path}  900/1000 GB free. No free inodes for new files. Check file counts on this disk and retry.`,
  };
  await recheck.click();
  await capacity.getByText("Failed", { exact: true }).waitFor();
  await capacity.getByText("900 GB", { exact: true }).waitFor();
  assert.equal(await capacity.getByText(/no free inodes/i).count(), 1);
  storageReport.dataCheck = {
    name: "orbit data",
    ok: true,
    warn: true,
    detail: `${disk.path}  capacity unavailable`,
  };
  storageReport.disk = { ...disk, freeInodes: 1, totalGB: 0 };
  await recheck.click();
  await capacity.getByText("Warning", { exact: true }).waitFor();
  await capacity.getByText("Unavailable", { exact: true }).waitFor();
  assert.doesNotMatch(await capacity.innerText(), /900 GB|inodes|NaN|Infinity/);
  assert.equal(resourcesReads, fullReads);
  assert.equal(doctorReads, previousDoctorReads + 1);
  const both = storage.getByRole("button", { name: "Recheck both" });
  assert.equal(await both.count(), 0);
  storageReport.disk = { ...disk, freeInodes: 1 };
  storageReport.dataCheck = {
    name: "orbit data",
    ok: false,
    warn: false,
    detail: `${disk.path} is not a writable directory. Check permissions and the data disk mount, then retry.`,
  };
  await recheck.click();
  await capacity.getByText(/Data path is not a writable directory/).waitFor();
  assert.equal(await capacity.getByText("Active data directory").count(), 0);
  await storage.getByText(/different disk results/).waitFor();
  assert.equal(doctorReads, previousDoctorReads + 1);
  assert(await storage.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
  report = { ok: false, checks: [home, storageReport.dataCheck] };
  const beforeBoth = storageReads;
  await both.focus();
  await page.keyboard.press("Enter");
  await panel.getByText(/not a writable directory/).waitFor();
  await both.waitFor({ state: "hidden" });
  assert.equal(doctorReads, previousDoctorReads + 2);
  assert.equal(storageReads, beforeBoth + 1);
  assert.equal(resourcesReads, fullReads);
  checks.push(
    "Conflicting disk results offer an explicit joint recheck. Refreshing storage alone still skips host probes.",
  );
  await page.goto(`http://127.0.0.1:${address.port}/resources`);
  const local = page.getByRole("article", { name: "synthetic", exact: true });
  const diskStat = page.locator("#capacity .stat").filter({ hasText: "Data disk" });
  const refresh = page.getByRole("button", { name: "Refresh resources" });
  for (const element of [local, diskStat]) {
    await element.getByText(/no free inodes/i).waitFor();
    assert.match(await element.innerText(), /cannot create/i);
    assert(await element.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
  }
  assert.equal(await diskStat.locator(".bar").count(), 0);
  disk.freeInodes = 1;
  disk.totalGB = -1;
  await refresh.click();
  for (const element of [local, diskStat]) {
    await element.getByText("Unavailable", { exact: true }).waitFor();
    assert.doesNotMatch(await element.innerText(), /900|inodes|NaN|Infinity/);
  }
  assert.equal(await diskStat.locator(".bar").count(), 0);
  disk.totalGB = 1000;
  await refresh.click();
  await diskStat.getByText("900 GB", { exact: true }).waitFor();
  await local.getByText("900 / 1000 GB", { exact: true }).waitFor();
  assert.equal(await diskStat.locator(".bar").count(), 1);
  assert.equal(await page.getByText(/no free inodes/i).count(), 0);
  checks.push(
    "A full inode table blocks file creation despite free bytes. Unknown capacity hides stale figures and recovers on refresh.",
  );
  delete disk.freeInodes;
  disk.freeGB = 4.9;
  await page.goto(`http://127.0.0.1:${address.port}/resources?node=synthetic`);
  const startup = page.getByRole("region", { name: "Startup capacity" });
  await startup.getByText(lowSpace, { exact: true }).waitFor();
  assert(await startup.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
  await page.getByText("Data disk", { exact: true }).waitFor();
  await page.getByText("4.9 GB", { exact: true }).first().waitFor();
  await startup.scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(output, "startup-320.png") });
  admissionReason = null;
  await page.getByRole("button", { name: "Refresh resources" }).click();
  await startup.getByText("Startup slots available").waitFor();
  assert.equal(await startup.getByText(lowSpace, { exact: true }).count(), 0);
  checks.push(
    "Startup shows the node admission reason and clears it after recovery on a narrow screen",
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
  storageGate.resolve();
  authGate.resolve();
  await browser.close();
  await server.close();
}
