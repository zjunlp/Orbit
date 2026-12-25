// Built Web + real isolated daemon; disposable, invalid credentials, no model or notification calls.
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Browser, chromium } from "playwright-core";
import { OrbitClient } from "../../../orbit/src/client/index.ts";
import { orbitPaths } from "../../../orbit/src/config/paths.ts";
import { type StartedDaemon, startDaemon } from "../../../orbit/src/daemon/server.ts";

const output = await mkdtemp(join(tmpdir(), "orbit-settings-live-"));
let daemon: StartedDaemon | undefined;
let browser: Browser | undefined;
try {
  const paths = orbitPaths({
    ORBIT_HOME: join(output, "home"),
    ORBIT_DATA: join(output, "bulk data"),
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
  const mutations: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("request", (request) => {
    if (request.url().includes("/api/") && request.method() !== "GET")
      mutations.push(`${request.method()} ${new URL(request.url()).pathname}`);
  });
  const code = await client.loginCode();
  await page.goto(`${daemon.url}/login?code=${encodeURIComponent(code.code)}&next=%2Fsettings`);
  const auth = page.getByRole("region", { name: "Auth profiles", exact: true });
  const notify = page.getByRole("region", { name: "Notifications", exact: true });
  const storage = page.getByRole("region", { name: "Local storage", exact: true });
  await storage.getByText(paths.data, { exact: true }).waitFor();
  await auth.getByText(profile.name, { exact: true }).waitFor();
  await notify.getByText(target.name, { exact: true }).waitFor();
  assert(profile.secretHint);
  await auth.getByText(profile.secretHint, { exact: true }).waitFor();
  await notify.getByText(target.urlHint, { exact: true }).waitFor();
  assert(!(await page.content()).includes(secret));
  assert(!(await page.content()).includes(hookPath));
  for (const width of [320, 1200]) {
    await page.setViewportSize({ width, height: 900 });
    for (const [name, panel] of [
      ["storage", storage],
      ["profiles", auth],
      ["notifications", notify],
    ] as const) {
      assert(await panel.evaluate((element) => element.scrollWidth <= element.clientWidth + 1));
      await panel.scrollIntoViewIfNeeded();
      await page.screenshot({ path: join(output, `${name}-${width}.png`) });
    }
  }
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
          "active daemon data directory",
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
