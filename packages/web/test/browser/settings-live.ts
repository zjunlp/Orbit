// Built Web + real isolated daemon; disposable, invalid credentials, no model or notification calls.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DoctorReport, StorageStatus } from "@zjunlp/orbit/contracts";
import { type Browser, chromium, type Locator } from "playwright-core";
import { OrbitClient } from "../../../orbit/src/client/index.ts";
import { orbitPaths } from "../../../orbit/src/config/paths.ts";
import { type StartedDaemon, startDaemon } from "../../../orbit/src/daemon/server.ts";

const output = await mkdtemp(join(tmpdir(), "orbit-settings-live-"));
process.env.HOME = output;
async function fits(panel: Locator) {
  assert(
    await panel.evaluate((el) => {
      const rect = el.getBoundingClientRect();
      return el.scrollWidth <= el.clientWidth + 1 && rect.left >= 0 && rect.right <= innerWidth + 1;
    }),
    `Content must fit within the viewport: ${panel}`,
  );
}

let daemon: StartedDaemon | undefined;
let browser: Browser | undefined;
try {
  const paths = orbitPaths({
    ORBIT_HOME: join(output, `home (A) ${"workspace".repeat(18)}`),
    ORBIT_DATA: join(output, `bulk data ${"evaluation".repeat(18)}`),
  });
  daemon = await startDaemon(paths, { port: 0 });
  const client = new OrbitClient({ url: daemon.url, token: daemon.token, pid: process.pid });
  const secret = "synthetic-invalid-credential-for-settings-check";
  const hookPath = "synthetic-private-hook-path";
  const profile = await client.authPut({
    name: "settings-display-check",
    harness: "codex",
    kind: "api-key",
    secret,
    baseUrl: "https://example.invalid/v1",
    model: "synthetic-settings-model",
  });
  const target = await client.notifyPut({
    name: "settings-display-notification",
    kind: "webhook",
    url: `https://example.invalid/${hookPath}`,
    on: ["failed"],
  });
  browser = await chromium.launch({
    ...(process.env.ORBIT_CHROMIUM_PATH ? { executablePath: process.env.ORBIT_CHROMIUM_PATH } : {}),
    args: ["--no-sandbox"],
  });
  const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
  const errors: string[] = [];
  const fullReads = { doctor: 0, resources: 0 };
  const mutations: string[] = [];
  const origin = daemon.url;
  const responseFor = (endpoint: string) => page.waitForResponse(`${origin}/api/v1/${endpoint}`);
  const readChecks = async () => DoctorReport.parse(await (await responseFor("doctor")).json());
  const readStorage = async () => StorageStatus.parse(await (await responseFor("storage")).json());
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (path === "/api/v1/doctor") fullReads.doctor++;
    if (path === "/api/v1/resources") fullReads.resources++;
    if (request.url().includes("/api/") && request.method() !== "GET")
      mutations.push(`${request.method()} ${new URL(request.url()).pathname}`);
  });
  const code = await client.loginCode();
  const [checks, initial] = await Promise.all([
    readChecks(),
    readStorage(),
    page.goto(`${origin}/login?code=${encodeURIComponent(code.code)}&next=%2Fsettings`),
  ]);
  const home = checks.checks.find((c) => c.name === "orbit home");
  const data = checks.checks.find((c) => c.name === "orbit data");
  assert(home?.ok && home.detail.includes(paths.home));
  assert(data?.ok && data.detail.includes(paths.data));
  assert.deepEqual(fullReads, { doctor: 1, resources: 0 });
  assert.equal(initial.home, paths.home);
  assert.equal(initial.data, paths.data);
  assert.equal(initial.dataSource, "env");
  assert.equal(initial.boundData, null);
  const { disk } = initial;
  assert(disk);
  assert.equal(disk.path, paths.data);
  const auth = page.getByRole("region", { name: "Auth profiles", exact: true });
  const notify = page.getByRole("region", { name: "Notifications", exact: true });
  const storage = page.getByRole("region", { name: "Local storage", exact: true });
  const dataDisk = storage.getByRole("region", { name: "Data disk", exact: true });
  const stateDisk = storage.getByRole("region", { name: "State disk", exact: true });
  const system = page.getByRole("region", { name: "System checks", exact: true });
  const active = dataDisk.getByText(paths.data, { exact: true });
  const capacity = dataDisk.getByText(`${disk.freeGB} GB of ${disk.totalGB} GB`, { exact: true });
  const recheck = storage.getByRole("button", { name: "Recheck storage", exact: true });
  await active.waitFor();
  await stateDisk.getByText(paths.home, { exact: true }).waitFor();
  await dataDisk.getByText(/ORBIT_DATA environment variable/).waitFor();
  await capacity.waitFor();
  await stateDisk.getByText("Passed", { exact: true }).waitFor();
  await stateDisk.getByTitle(initial.stateCheck.detail, { exact: true }).waitFor();
  await system.locator("summary").click();
  await system.getByText(home.detail, { exact: true }).waitFor();
  await system.getByText(data.detail, { exact: true }).waitFor();
  await auth.getByText(profile.name, { exact: true }).waitFor();
  await notify.getByText(target.name, { exact: true }).waitFor();
  assert(profile.secretHint);
  await auth.getByText(profile.secretHint, { exact: true }).waitFor();
  await notify.getByText(target.urlHint, { exact: true }).waitFor();
  assert(!(await page.content()).includes(secret));
  assert(!(await page.content()).includes(hookPath));
  for (const width of [1200, 320]) {
    await page.setViewportSize({ width, height: 900 });
    for (const [name, panel] of [
      ["storage", storage],
      ["state", stateDisk],
      ["data", dataDisk],
      ["checks", system],
      ["profiles", auth],
      ["notifications", notify],
    ] as const) {
      await fits(panel);
      await panel.scrollIntoViewIfNeeded();
      await page.screenshot({ path: join(output, `${name}-${width}.png`) });
    }
  }
  const offline = join(output, "temporarily unavailable");
  let unavailableDetail: string;
  console.log("Checking missing and replaced data directories in the isolated home.");
  await rename(paths.data, offline);
  try {
    const [partial] = await Promise.all([readStorage(), recheck.click()]);
    const { dataCheck: unavailable, stateCheck: healthy } = partial;
    assert.equal(partial.disk, null);
    assert(!unavailable.ok && unavailable.detail.includes(paths.data));
    unavailableDetail = unavailable.detail;
    assert.match(unavailableDetail, /Restore the original data disk/);
    assert.doesNotMatch(unavailableDetail, /ENOENT|statfs/);
    assert(healthy.ok && healthy.detail.includes(paths.home));
    await dataDisk.getByTitle(unavailableDetail, { exact: true }).waitFor();
    await dataDisk.getByText(/Restore the original data disk/).waitFor();
    await stateDisk.getByTitle(healthy.detail, { exact: true }).waitFor();
    await stateDisk.getByText("Passed", { exact: true }).waitFor();
    await dataDisk.getByText("Unavailable", { exact: true }).waitFor();
    assert.equal(await dataDisk.getByText("Active data directory", { exact: true }).count(), 0);
    assert(await active.isVisible());
    assert.equal(await capacity.count(), 0);
    assert.deepEqual(fullReads, { doctor: 1, resources: 0 });
    for (const element of [storage, dataDisk, stateDisk, system]) await fits(element);
    await dataDisk.scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(output, "data-unavailable-320.png") });
    await page.reload();
    await dataDisk.getByTitle(unavailableDetail, { exact: true }).waitFor();
    await stateDisk.getByText("Passed", { exact: true }).waitFor();
    await system.getByText(unavailableDetail, { exact: true }).waitFor();
    assert.equal(await dataDisk.locator(".num strong").count(), 0);
    assert.equal(await storage.getByText(/Showing the last loaded/).count(), 0);
    await fits(dataDisk);
    await mkdir(paths.data, { mode: 0o700 });
    try {
      const [replacement] = await Promise.all([readStorage(), recheck.click()]);
      assert.equal(replacement.disk, null, "The replacement disk must not be labelled active");
      assert(!replacement.dataCheck.ok && replacement.stateCheck.ok);
      assert.equal(await dataDisk.getByText("Active data directory", { exact: true }).count(), 0);
    } finally {
      await rename(paths.data, join(output, "replacement disk"));
    }
  } finally {
    await rename(offline, paths.data);
  }
  const [restored] = await Promise.all([readStorage(), recheck.click()]);
  const current = restored.disk;
  assert(current && restored.dataCheck.ok && restored.stateCheck.ok);
  assert.equal(current.path, paths.data);
  await dataDisk.getByText("Active data directory", { exact: true }).waitFor();
  await dataDisk.getByText("Free space on this disk", { exact: true }).waitFor();
  assert.equal(await dataDisk.getByTitle(unavailableDetail, { exact: true }).count(), 0);
  assert.deepEqual(fullReads, { doctor: 2, resources: 0 });
  await dataDisk
    .getByText(`${current.freeGB} GB of ${current.totalGB} GB`, { exact: true })
    .waitFor();
  const [report] = await Promise.all([
    readChecks(),
    system.getByRole("button", { name: "Refresh system checks" }).click(),
  ]);
  assert(report.checks.find((c) => c.name === "orbit data")?.ok);
  await system.getByText(unavailableDetail, { exact: true }).waitFor({ state: "hidden" });
  await client.authPut({
    name: profile.name,
    harness: "codex",
    kind: "api-key",
    secret,
    baseUrl: "https://example.invalid/v2",
    model: "updated-settings-model",
  });
  await auth.getByRole("button", { name: "Refresh auth profiles", exact: true }).click();
  await auth.getByText("updated-settings-model", { exact: true }).waitFor();
  assert.equal(await auth.getByText("synthetic-settings-model", { exact: true }).count(), 0);
  await client.authRemove(profile.name);
  await client.notifyRemove(target.name);
  await auth.getByRole("button", { name: "Refresh auth profiles", exact: true }).click();
  await notify.getByRole("button", { name: "Refresh notification targets", exact: true }).click();
  await auth.getByText("No auth profiles yet.", { exact: true }).waitFor();
  await notify.getByText("No notification targets yet.", { exact: true }).waitFor();
  assert.deepEqual(await client.list(), []);
  assert.deepEqual(await client.authList(), []);
  assert.deepEqual(await client.notifyList(), []);
  assert.deepEqual(errors, []);
  assert.deepEqual(mutations, []);
  await writeFile(
    join(output, "result.json"),
    JSON.stringify(
      {
        result: "passed",
        backend: "real isolated daemon and built Web, no HTTP mocks",
        checks: [
          "daemon data path and capacity, state disk diagnostics and both doctor checks",
          "missing or replaced data directory, independent storage refresh and recovery",
          "masked public profiles and webhook destinations",
          "320/1200 px layout",
          "refresh sees changed configuration",
          "refresh sees removals",
        ],
        experiments: 0,
        notificationsSent: 0,
        agentTests: 0,
      },
      null,
      2,
    ),
  );
  console.log(`Real settings reads passed; artifacts: ${output}`);
} finally {
  await browser?.close();
  await daemon?.stop();
}
