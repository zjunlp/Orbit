// Real Chromium and filesystem traversal with an explicit synthetic Run/API harness; no Agent or Docker execution.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { createServer } from "vite";
import { listArtifacts, outputFile } from "../../../orbit/src/records/index.ts";
import { conversationRun } from "../fixtures/conversation.ts";
import { installRunStream, sendRunEvent } from "../fixtures/run-stream.ts";

const output = await mkdtemp(join(tmpdir(), "orbit-artifacts-browser-"));
const root = join(output, "outputs");
const scope = "warm/0001/output";
await mkdir(join(root, "warm/0000/output"), { recursive: true });
await mkdir(join(root, scope, "bundle"), { recursive: true });
for (let i = 0; i < 2001; i++)
  await writeFile(
    join(root, "warm/0000/output", `${String(i).padStart(4, "0")}.txt`),
    "Earlier synthetic output",
  );
await writeFile(
  join(root, scope, "result.txt"),
  "New step result, visible after more than 2000 earlier files.",
);
await writeFile(join(root, scope, "bundle/AGENTS.md"), "Synthetic method instructions.");
const run = conversationRun("artifacts-fixture");
const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>';
const server = await createServer({
  root: fileURLToPath(new URL("../..", import.meta.url)),
  cacheDir: join(output, "vite-cache"),
  logLevel: "error",
  // Native browser downloads may bypass page.route. Keep them inside the fixture server.
  plugins: [
    {
      name: "artifact-download-fixture",
      configureServer(server) {
        server.middlewares.use("/api", (req, res) => {
          if (
            decodeURIComponent(req.url ?? "") !==
            `/v1/runs/${run.id}/files/${scope}/图.svg?download=1`
          ) {
            res.writeHead(404).end();
            return;
          }
          res.writeHead(200, { "Content-Type": "image/svg+xml" }).end(svg);
        });
      },
    },
  ],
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
const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
await context.addInitScript(installRunStream);
// Exercise the UI response-identity guard even when transport cancellation is ignored.
await context.addInitScript(() => {
  const original = window.fetch;
  window.fetch = (input, init) => {
    if (String(input).endsWith("/result.txt")) {
      init?.signal?.addEventListener("abort", () => {
        document.body.dataset.cancelled = "yes";
      });
    }
    return original(input, { ...init, signal: undefined });
  };
});
const page = await context.newPage();
page.setDefaultTimeout(15_000);
const errors: string[] = [];
const unexpected: string[] = [];
const checks: string[] = [];
const requests: string[] = [];
let fail = false;
let previewUnavailable = false;
let held: { path: string; started: () => void; gate: Promise<void> } | null = null;
let release = () => {};
function hold(path: string) {
  const started = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  release = gate.resolve;
  held = { path, started: started.resolve, gate: gate.promise };
  return started.promise;
}
async function waitForRelease(path: string) {
  if (held?.path !== path) return;
  const pending = held;
  held = null;
  pending.started();
  await pending.gate;
}
page.on("pageerror", (error) => errors.push(error.message));
await page.route("**/api/v1/**", async (route) => {
  const url = new URL(route.request().url());
  const path = url.pathname;
  let body: unknown;
  if (path === "/api/v1/health") body = { ok: true };
  else if (path === "/api/v1/runs") body = { runs: [run], next: null };
  else if (path === `/api/v1/runs/${run.id}`) body = run;
  else if (path === `/api/v1/runs/${run.id}/metrics`)
    body = { series: [], summary: {}, invalidLines: 0 };
  else if (path === `/api/v1/runs/${run.id}/artifacts`) {
    const directory = url.searchParams.get("path") ?? "";
    requests.push(directory);
    await waitForRelease(directory);
    if (fail) {
      await route.fulfill({
        status: 503,
        json: { error: "Synthetic listing temporarily unavailable" },
      });
      return;
    }
    try {
      body = await listArtifacts(root, directory);
    } catch {
      await route.fulfill({ status: 400, json: { error: "Invalid artifact directory" } });
      return;
    }
  } else if (path.startsWith(`/api/v1/runs/${run.id}/files/`)) {
    if (url.searchParams.has("download")) return route.continue();
    const relative = decodeURIComponent(path.split("/files/")[1] ?? "");
    await waitForRelease(relative);
    if (previewUnavailable) return route.fulfill({ status: 503, body: "Transfer interrupted" });
    const file = await outputFile(root, relative);
    assert(file, `Missing fixture file ${relative}`);
    await route.fulfill({
      body: Buffer.from(await new Response(file.body).arrayBuffer()),
      contentType: relative.endsWith(".svg") ? "image/svg+xml" : "text/plain",
    });
    return;
  } else {
    unexpected.push(`${route.request().method()} ${path}`);
    await route.fulfill({ status: 404, json: { error: "Unexpected fixture request" } });
    return;
  }
  await route.fulfill({ json: body });
});
const url = (path: string, hash = "") =>
  `${origin}/runs/${run.id}?tab=artifacts&path=${encodeURIComponent(path)}${hash ? `#${encodeURIComponent(hash)}` : ""}`;
const preview = () => page.locator(".artifact-browser .preview");
try {
  await page.goto(url(scope, `${scope}/result.txt`));
  await preview()
    .getByText("New step result, visible after more than 2000 earlier files.", { exact: true })
    .waitFor();
  assert(requests.includes(scope));
  assert.equal(await page.locator(".artifact-browser .sidetree button").count(), 2);
  assert.equal(
    await preview().getByRole("link", { name: "Download", exact: true }).getAttribute("href"),
    `/api/v1/runs/${run.id}/files/${scope}/result.txt?download=1`,
  );
  checks.push("Step directory traversal precedes the 2000-file cap and preserves download paths.");

  await page.locator(".sidetree").getByRole("link", { name: "bundle", exact: true }).click();
  await preview().getByText("Synthetic method instructions.", { exact: true }).waitFor();
  assert.equal(new URL(page.url()).searchParams.get("path"), `${scope}/bundle`);
  await page.goBack();
  await preview()
    .getByText("New step result, visible after more than 2000 earlier files.", { exact: true })
    .waitFor();
  assert.equal(decodeURIComponent(new URL(page.url()).hash.slice(1)), `${scope}/result.txt`);
  checks.push("Directory navigation and browser back restore the selected file hash.");

  await page
    .getByRole("navigation", { name: "Artifact directory" })
    .getByRole("link", { name: "All outputs", exact: true })
    .click();
  await page.getByText("File not in this listing", { exact: true }).waitFor();
  await page.getByText(/This listing reached a file or traversal limit/).waitFor();
  assert.equal(await page.locator(".artifact-browser .sidetree button").count(), 2000);
  await page.getByRole("link", { name: "Open containing directory" }).click();
  await preview()
    .getByText("New step result, visible after more than 2000 earlier files.", { exact: true })
    .waitFor();
  assert.equal(new URL(page.url()).searchParams.get("path"), scope);
  assert.equal(decodeURIComponent(new URL(page.url()).hash.slice(1)), `${scope}/result.txt`);
  checks.push("A truncated listing restores the selected file through its containing directory.");

  const requested = hold(`${scope}/bundle`);
  await page.locator(".sidetree").getByRole("link", { name: "bundle", exact: true }).click();
  await requested;
  await page
    .getByRole("navigation", { name: "Artifact directory" })
    .getByRole("link", { name: "output", exact: true })
    .click();
  await preview()
    .getByText("New step result, visible after more than 2000 earlier files.", { exact: true })
    .waitFor();
  release();
  await page.waitForTimeout(150);
  assert.equal(new URL(page.url()).searchParams.get("path"), scope);
  assert.equal(
    await preview()
      .getByText("New step result, visible after more than 2000 earlier files.", { exact: true })
      .count(),
    1,
  );
  checks.push("Late directory response cannot replace the newly selected scope.");

  await page.goto(url("warm/0002/output"));
  await page.getByText("No outputs in this directory", { exact: true }).waitFor();
  await page
    .getByRole("navigation", { name: "Artifact directory" })
    .getByRole("link", { name: "All outputs", exact: true })
    .waitFor();
  await page.goto(url("../outside"));
  await page.getByText("Could not load this directory", { exact: true }).waitFor();
  assert.equal(await page.getByText("No outputs in this directory", { exact: true }).count(), 0);
  checks.push("Absent directories and rejected traversal paths have distinct recoverable states.");

  fail = true;
  await page.goto(url(scope));
  await page.getByText("Synthetic listing temporarily unavailable", { exact: false }).waitFor();
  fail = false;
  await page.getByRole("button", { name: "Retry listing", exact: true }).click();
  await preview()
    .getByText("New step result, visible after more than 2000 earlier files.", { exact: true })
    .waitFor();
  checks.push("Failed listing can retry without losing the selected directory.");

  for (const [theme, width] of [
    ["dark", 1440],
    ["light", 390],
    ["dark", 390],
  ] as const) {
    await page.setViewportSize({ width, height: 900 });
    await page.evaluate((value) => {
      document.documentElement.dataset.theme = value;
    }, theme);
    await page.screenshot({
      path: join(output, `artifacts-${theme}-${width}.png`),
      fullPage: true,
    });
    const overflow = await page
      .locator(".page, .artifact-browser, .artifact-scope, .preview")
      .evaluateAll((elements) =>
        elements
          .filter((element) => element.scrollWidth > element.clientWidth + 1)
          .map((element) => element.className),
      );
    assert.deepEqual(overflow, []);
  }
  checks.push(
    "Desktop and 390px light/dark views keep breadcrumbs, file list and preview within the page.",
  );

  run.remote = true;
  run.recordSync = "pending";
  await page.goto(url(scope, `${scope}/result.txt`));
  await preview()
    .getByText(/New step result/)
    .waitFor();
  const latest = "Final output with UTF-8: 完成 🪐";
  await writeFile(join(root, scope, "result.txt"), latest);
  await writeFile(join(root, scope, "图.svg"), svg);
  previewUnavailable = true;
  run.recordSync = "complete";
  await sendRunEvent(page, "run", run);
  const imageFile = page.locator(".sidetree").getByRole("button", { name: /图.svg/ });
  await imageFile.waitFor({ timeout: 3500 });
  const retry = preview().getByRole("button", { name: "Retry preview" });
  await retry.waitFor({ timeout: 3500 });
  assert.match(await preview().innerText(), /503/);
  assert.doesNotMatch(await preview().innerText(), /New step result/);
  previewUnavailable = false;
  await retry.click();
  await preview().getByText(latest, { exact: true }).waitFor();
  checks.push(
    "Remote sync completion picks up the final listing; a failed changed file drops old text and retries in place.",
  );

  previewUnavailable = true;
  await imageFile.click();
  await retry.waitFor();
  previewUnavailable = false;
  await retry.click();
  await page.waitForFunction(
    () => (document.querySelector<HTMLImageElement>(".preview img")?.naturalWidth ?? 0) > 0,
  );
  const beforeDownload = page.url();
  const download = page.waitForEvent("download");
  await preview().getByRole("link", { name: "Download", exact: true }).click();
  const saved = await download;
  assert.equal(await saved.failure(), null);
  assert.equal(saved.suggestedFilename(), "图.svg");
  assert.equal(await readFile(await saved.path(), "utf8"), svg);
  assert.equal(page.url(), beforeDownload);
  checks.push(
    "Broken image previews retry in place and native UTF-8 downloads keep the selected file open.",
  );

  await page.evaluate(() => {
    delete document.body.dataset.cancelled;
  });
  const reading = hold(`${scope}/result.txt`);
  await page
    .locator(".sidetree")
    .getByRole("button", { name: /result\.txt/ })
    .click();
  await reading;
  await page
    .locator(".sidetree")
    .getByRole("button", { name: /AGENTS\.md/ })
    .click();
  await preview().getByText("Synthetic method instructions.", { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => document.body.dataset.cancelled), "yes");
  const completed = page.waitForResponse((res) => res.url().endsWith("/result.txt"));
  release();
  await (await completed).finished();
  assert.equal(await preview().locator("pre").innerText(), "Synthetic method instructions.");
  checks.push("Switching files cancels the previous read and ignores its late response.");
  assert.deepEqual(errors, []);
  assert.deepEqual(unexpected, []);
  await writeFile(
    join(output, "checks.json"),
    JSON.stringify(
      {
        fixture: "Synthetic Run/API with real temporary filesystem traversal",
        checks,
        errors,
        unexpected,
      },
      null,
      2,
    ),
  );
  process.stdout.write(`${checks.length} artifact browser checks passed: ${output}\n`);
} finally {
  release();
  await browser.close();
  await server.close();
}
