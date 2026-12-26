// Local Chromium with synthetic snapshots, delayed API reads and Git patch text.
import assert from "node:assert/strict";
import { join } from "node:path";
import { browserFixture } from "../fixtures/browser.ts";
import { conversationRun } from "../fixtures/conversation.ts";
import { installRunStream } from "../fixtures/run-stream.ts";

await using resources = new AsyncDisposableStack();
const { browser, base, output } = await browserFixture(resources, "code-diff");
const page = await browser.newPage({
  viewport: { width: 1280, height: 850 },
  reducedMotion: "reduce",
});
page.setDefaultTimeout(10_000);
await page.addInitScript(installRunStream);
const errors: string[] = [];
page.on("pageerror", (e) => errors.push(e.message));
const code = {
  repo: "/fixture",
  subdir: "",
  dirty: true,
  branch: "fixture",
  commit: "a".repeat(40),
  changedFiles: ["x"],
  fileCount: 1,
  bytes: 1,
  skippedSubmodules: [],
};
const run = { ...conversationRun("large"), code };
const noProject = conversationRun("plain");
const slow = { ...conversationRun("delayed"), code };
const pending = Promise.withResolvers<void>();
const file = (name: string, n: number) => `diff --git a/${name} b/${name}
new file mode 100644
--- /dev/null
+++ b/${name}
@@ -0,0 +1,${n} @@
${"+x\n".repeat(n)}`;
let patch = "";
let truncated = false;
let fail = true;
let reads = 0;
await page.route("**/api/v1/**", async (route) => {
  const path = new URL(route.request().url()).pathname.slice("/api/v1".length);
  if (path === "/runs")
    return route.fulfill({ json: { runs: [run, noProject, slow], next: null } });
  if (path === "/health") return route.fulfill({ json: { ok: true } });
  if (path === "/runs/large/diff") {
    reads++;
    return route.fulfill(
      fail
        ? { status: 503, json: { error: "Temporary read error" } }
        : { json: { patch, truncated } },
    );
  }
  if (path === "/runs/delayed/diff") {
    await pending.promise;
    return route.fulfill({ json: { patch: file("stale", 2), truncated: false } });
  }
  if (path === "/runs/delayed/events") return route.fulfill({ json: { events: [] } });
  const item = [run, noProject, slow].find((r) => path === `/runs/${r.id}`);
  if (item) return route.fulfill({ json: item });
  errors.push(path);
  return route.abort();
});

const go = (name = "large", hash = "") =>
  page.goto(`${base}/runs/${name}?tab=code${hash ? `#${encodeURIComponent(hash)}` : ""}`);
const btn = (name: string) => page.getByRole("button", { name, exact: true });
const preview = page.locator(".code-diff");
const table = preview.locator(".diff-table");
const alert = (text: string) => preview.getByRole("alert").filter({ hasText: text });
async function notClean() {
  assert.doesNotMatch(await preview.innerText(), /working tree was clean|No uncommitted changes/);
}
await go("plain");
await page.getByText("No code snapshot", { exact: true }).waitFor();
await page.getByText("This Run was submitted without a project.", { exact: true }).waitFor();
noProject.spec.project = "/work/linked";
noProject.spec.snapshot = false;
await go("plain");
await page.getByText("without saving a project snapshot.", { exact: false }).waitFor();
assert.equal(await page.getByText("/work/linked", { exact: true }).count(), 1);
await go();
await alert("Temporary read error").waitFor();
await notClean();
fail = false;
await btn("Retry diff").click();
await alert("no patch was returned").waitFor();
await notClean();
patch = "\n# orbit: diff incomplete: synthetic\n";
await btn("Retry diff").click();
await alert("Incomplete diff").waitFor();
await notClean();
patch = "invalid patch data";
await btn("Retry diff").click();
await alert("saved patch could not be read").waitFor();
patch = file("one", 1) + file("two", 2);
truncated = true;
await btn("Retry diff").click();
await table.nth(1).waitFor();
assert.equal(await alert("Incomplete diff").count(), 1);
assert.equal(reads, 5);
await preview.locator("summary").last().press("Enter");
assert(!(await table.nth(1).isVisible()));
await preview.locator(".sidetree button").last().press("Enter");
await table.nth(1).waitFor();

const received = page.waitForRequest("**/api/v1/runs/delayed/diff");
const failed = page.waitForEvent("requestfailed", (request) =>
  request.url().endsWith("/runs/delayed/diff"),
);
await go("delayed");
await received;
await page.getByRole("link", { name: "Events", exact: true }).click();
await failed;
pending.resolve();

truncated = false;
const path = "代码 #%.ts";
const escaped = String.raw`\344\273\243\347\240\201 #%.ts`;
patch =
  Array.from({ length: 1200 }, (_, i) => file(`file-${i}`, 1)).join("") +
  `diff --git "a/${escaped}" "b/${escaped}"\n--- "a/${escaped}"\n+++ "b/${escaped}"\n@@ -12 +42 @@\n-before\n+after\n`;
await go(run.id, path);
await table.getByText("after").waitFor();
const tree = preview.locator(".sidetree");
assert.equal(await tree.locator("button.f").count(), 1);
assert.equal(await tree.locator('[aria-current="true"]').getAttribute("title"), path);
await page.getByRole("searchbox", { name: "Find changed file" }).fill("file-1171");
await tree.locator("button.f").press("Enter");
await table.getByText("x", { exact: true }).waitFor();
assert.equal(new URL(page.url()).hash, "#file-1171");
await page.getByRole("searchbox", { name: "Find changed file" }).fill("");
assert.equal(await tree.locator("button.f").count(), 50);
assert.equal(await tree.locator('[aria-current="true"]').getAttribute("title"), "file-1171");
assert.equal(await preview.locator(".diff-file").count(), 1);

const n = Math.floor((5 * 1024 * 1024 - 200) / 3);
patch = file("x", n);
const t = Date.now();
await go();
await table.waitFor();
const firstPageMs = Date.now() - t;
const rows = table.locator("tbody tr:not(.hunk)");
assert.equal(await rows.count(), 200);
const pages = page.getByRole("spinbutton", { name: "Diff page" });
await pages.fill(String(Math.ceil(n / 200)));
await pages.press("Enter");
await rows.last().getByText(String(n), { exact: true }).waitFor();
assert.equal(await rows.count(), n % 200);
const nodes = await preview.locator("*").count();
assert(nodes < 1600);
await page.setViewportSize({ width: 320, height: 800 });
await btn("Split").click();
await rows.last().getByText(String(n), { exact: true }).waitFor();
await pages.fill("1");
await pages.press("Enter");
await btn("Next diff page").click();
await rows.first().getByText("201", { exact: true }).waitFor();
const width = await table.evaluate((el) => el.getBoundingClientRect().width);
assert(width > 260);
assert(await preview.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
await page.screenshot({ path: join(output, "small.png") });
assert.equal(reads, 7);
assert.deepEqual(errors, []);
console.log({ lines: n, firstPageMs, nodes, width, reads });
