// Real Chromium with synthetic API/stream data and injected browser storage failures; no execution.
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { createServer } from "vite";
import { conversationRun } from "../fixtures/conversation.ts";

const output = await mkdtemp(join(tmpdir(), "orbit-storage-browser-"));
const server = await createServer({
  root: fileURLToPath(new URL("../..", import.meta.url)),
  logLevel: "error",
  server: { host: "127.0.0.1", port: 0, watch: null, hmr: false },
});
await server.listen();
const address = server.httpServer?.address();
assert(address && typeof address === "object");
const origin = `http://127.0.0.1:${address.port}`;
const browser = await chromium.launch({
  ...(process.env.ORBIT_CHROMIUM_PATH ? { executablePath: process.env.ORBIT_CHROMIUM_PATH } : {}),
  args: ["--no-sandbox"],
});
const checks: string[] = [];
try {
  for (const mode of ["normal", "quota", "blocked"] as const) {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await context.addInitScript((mode) => {
      for (const [key, value] of [
        ["orbit.theme", "corrupt-theme"],
        ["orbit.rail", "corrupt-rail"],
        ["orbit.diff", "corrupt-diff"],
        ["orbit.browserNotify", "1"],
      ] as const) {
        if (localStorage.getItem(key) === null) localStorage.setItem(key, value);
      }
      if (mode === "quota") {
        Storage.prototype.setItem = () => {
          throw new DOMException("Synthetic full storage", "QuotaExceededError");
        };
      } else if (mode === "blocked") {
        for (const key of ["localStorage", "sessionStorage"])
          Object.defineProperty(window, key, {
            configurable: true,
            get: () => {
              throw new DOMException("Synthetic blocked storage", "SecurityError");
            },
          });
      }
      Object.defineProperty(window, "Notification", {
        value: class {
          static permission = "granted";
          constructor() {
            throw new DOMException("Synthetic unavailable notifications", "NotSupportedError");
          }
        },
      });
      Object.defineProperty(window, "EventSource", {
        value: class extends EventTarget {
          static CLOSED = 2;
          readyState = 1;
          constructor() {
            super();
            Reflect.set(window, "orbitFixtureStream", this);
            setTimeout(() => this.dispatchEvent(new Event("open")), 0);
          }
          close() {}
        },
      });
    }, mode);
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    const errors: string[] = [];
    const unexpected: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const run = conversationRun("storage-fixture");
    run.state = "running";
    run.cleanup = "pending";
    run.endedAt = null;
    run.exitCode = null;
    run.code = {
      repo: "/synthetic/project",
      subdir: ".",
      commit: "a".repeat(40),
      branch: "synthetic",
      dirty: true,
      changedFiles: ["candidate.txt"],
      skippedSubmodules: [],
      fileCount: 1,
      bytes: 20,
    };
    await page.route("**/api/v1/**", async (route) => {
      const path = new URL(route.request().url()).pathname;
      let body: unknown;
      if (path === "/api/v1/health") body = { ok: true };
      else if (path === "/api/v1/runs") body = { runs: [run], next: null };
      else if (path === "/api/v1/folders") body = { folders: [] };
      else if (path === "/api/v1/bench/jobs") body = { jobs: [] };
      else if (path === `/api/v1/runs/${run.id}`) body = run;
      else if (path === `/api/v1/runs/${run.id}/metrics`)
        body = { series: [], summary: {}, invalidLines: 0 };
      else if (path === `/api/v1/runs/${run.id}/artifacts`) body = { files: [], truncated: false };
      else if (path === `/api/v1/runs/${run.id}/events`) body = { events: [] };
      else if (path === `/api/v1/runs/${run.id}/logs`)
        body = { text: "", offset: 0, next: 0, size: 0, eof: run.state === "succeeded" };
      else if (path === `/api/v1/runs/${run.id}/diff`)
        body = {
          patch:
            "diff --git a/candidate.txt b/candidate.txt\n--- a/candidate.txt\n+++ b/candidate.txt\n@@ -1 +1 @@\n-old\n+new\n",
          truncated: false,
        };
      else {
        unexpected.push(`${route.request().method()} ${path}`);
        await route.fulfill({ status: 404, json: { error: "Unexpected fixture request" } });
        return;
      }
      await route.fulfill({ json: body });
    });
    await page.goto(`${origin}/runs`);
    const runLink = page.locator(`.page a[href="/runs/${run.id}"]`).first();
    await runLink.waitFor();
    assert.equal(await page.locator("html").getAttribute("data-theme"), "light");
    await page.getByRole("button", { name: "Toggle theme", exact: true }).click();
    assert.equal(await page.locator("html").getAttribute("data-theme"), "dark");
    await page.getByRole("button", { name: "Toggle theme", exact: true }).click();
    assert.equal(await page.locator("html").getAttribute("data-theme"), "light");
    await page.getByRole("button", { name: "Collapse sidebar", exact: true }).click();
    await page.getByRole("button", { name: "Expand sidebar", exact: true }).click();
    checks.push(`${mode}: the app opens and display preferences remain usable.`);

    await runLink.click();
    await page.waitForURL(`**/runs/${run.id}`);
    await page
      .locator(".tabs")
      .getByRole("link", { name: /^Code(?: \(.*\))?$/ })
      .click();
    const unified = page.getByRole("button", { name: "Unified", exact: true });
    const split = page.getByRole("button", { name: "Split", exact: true });
    await unified.waitFor();
    assert.match((await unified.getAttribute("class")) ?? "", /on/);
    await split.click();
    assert.match((await split.getAttribute("class")) ?? "", /on/);
    await unified.click();
    assert.match((await unified.getAttribute("class")) ?? "", /on/);
    await page
      .getByRole("navigation", { name: "Main", exact: true })
      .getByRole("link", { name: "Runs", exact: true })
      .click();
    await runLink.waitFor();
    await page.goBack();
    await split.waitFor();
    checks.push(`${mode}: Run navigation, browser back and code layout remain usable.`);

    await page.locator(".run-head").getByText("Running", { exact: true }).waitFor();
    run.state = "succeeded";
    run.cleanup = "done";
    run.exitCode = 0;
    run.endedAt = "2026-12-01T00:00:01Z";
    await page.evaluate((ended) => {
      Reflect.get(window, "orbitFixtureStream").dispatchEvent(
        new MessageEvent("run", { data: JSON.stringify(ended) }),
      );
    }, run);
    await page.locator(".run-head").getByText("Succeeded", { exact: true }).waitFor();
    checks.push(
      `${mode}: a completed Run reaches the UI even when notification storage or the notification constructor fails.`,
    );
    if (mode === "normal") {
      await split.click();
      await page.reload();
      await split.waitFor();
      assert.match((await split.getAttribute("class")) ?? "", /on/);
      assert.equal(await page.evaluate(() => localStorage.getItem("orbit.diff")), "split");
      checks.push("Normal storage: the chosen code layout persists across reload.");
    }
    assert.deepEqual(errors, []);
    assert.deepEqual(unexpected, []);
    await page.screenshot({ path: join(output, `${mode}-code.png`), fullPage: true });
    await context.close();
  }
  await writeFile(
    join(output, "checks.json"),
    JSON.stringify(
      { fixture: "Synthetic API/stream with storage fault injection", checks },
      null,
      2,
    ),
  );
  process.stdout.write(`${checks.length} browser storage checks passed: ${output}\n`);
} finally {
  await browser.close();
  await server.close();
}
