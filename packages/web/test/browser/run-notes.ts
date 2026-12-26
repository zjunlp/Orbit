// Real Chromium with explicit API/SSE fixtures; no experiment or real note mutation.
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { createServer } from "vite";
import { buildReport } from "../../../orbit/src/bench/summary.ts";
import { conversationJob, conversationRun } from "../fixtures/conversation.ts";
import { installRunStream, sendRunEvent } from "../fixtures/run-stream.ts";

const output = await mkdtemp(join(tmpdir(), "orbit-run-notes-browser-"));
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
await page.addInitScript(installRunStream);
const run = conversationRun("notes-fixture");
const slow = conversationRun("slow-deletion");
const source = conversationRun("checkpoint-source");
source.checkpoint = {
  state: "ready",
  createdAt: source.createdAt,
  imageId: "synthetic",
  sizeBytes: 42,
  session: { harness: "synthetic", sessionId: "fixture" },
  reason: null,
};
let resumes = 0;
let loseResponse = false;
const detail = conversationJob();
const { job, trials } = detail;
const trial = trials[0];
assert(trial?.solveRunId);
const pinnedRun = conversationRun(trial.solveRunId);
const report = buildReport(job, trials, "finished", 1, job.createdAt, conversationRun);
const deleted = new Set<string>();
const records = [run, pinnedRun, slow, source];
const remaining = () => records.filter((record) => !deleted.has(record.id));
Object.assign(run, {
  state: "running",
  cleanup: "pending",
  endedAt: null,
  exitCode: null,
  note: "Initial note",
});
const errors: string[] = [];
const unexpected: string[] = [];
const checks: string[] = [];
const writes: string[] = [];
const prompts: string[] = [];
let discard = false;
page.on("dialog", async (dialog) => {
  prompts.push(dialog.message());
  if (discard) await dialog.accept();
  else await dialog.dismiss();
});
const canUnload = () =>
  page.evaluate(() => window.dispatchEvent(new Event("beforeunload", { cancelable: true })));
let failSave = false;
let gate: Promise<void> | null = null;
let entered = () => {};
page.on("pageerror", (error) => errors.push(error.message));
await page.route("**/api/v1/**", async (route) => {
  const req = route.request();
  const path = new URL(req.url()).pathname;
  if (path === `/api/v1/runs/${source.id}/resume` && req.method() === "POST") {
    assert.deepEqual(req.postDataJSON(), {});
    const created = conversationRun(`continued-${++resumes}`);
    created.spec.name = `Continued run ${resumes}`;
    records.push(created);
    entered();
    if (gate) await gate;
    if (loseResponse) return route.abort();
    return route.fulfill({ status: 201, json: created });
  }
  if (path === `/api/v1/runs/${run.id}/note` && req.method() === "PUT") {
    const { replacement: note, expected } = req.postDataJSON();
    writes.push(note);
    if (run.note !== expected && run.note !== note)
      return route.fulfill({ status: 409, json: { error: "Note changed" } });
    if (failSave)
      return route.fulfill({ status: 503, json: { error: "Synthetic note save unavailable" } });
    run.note = note;
    const reply = structuredClone(run);
    entered();
    if (gate) await gate;
    return route.fulfill({ json: reply });
  }
  if (path === "/api/v1/runs/delete" && req.method() === "POST") {
    const id = gate ? slow.id : run.id;
    assert.deepEqual(req.postDataJSON(), { ids: [id] });
    assert(!deleted.has(id));
    entered();
    if (gate) await gate;
    deleted.add(id);
    return route.fulfill({
      json: { deleted: [id], leftovers: id === run.id ? [`/data/runs/${id}`] : [] },
    });
  }
  if (req.method() !== "GET") unexpected.push(`${req.method()} ${path}`);
  if (path === "/api/v1/bench/jobs") return route.fulfill({ json: { jobs: [], next: null } });
  if (path === `/api/v1/bench/jobs/${job.id}`) return route.fulfill({ json: detail });
  if (path === `/api/v1/bench/jobs/${job.id}/reports`)
    return route.fulfill({ json: { reports: [report] } });
  if (path === "/api/v1/health") return route.fulfill({ json: { ok: true } });
  if (path === "/api/v1/folders") return route.fulfill({ json: { folders: [] } });
  if (path === "/api/v1/runs") return route.fulfill({ json: { runs: remaining(), next: null } });
  const match = records.find((record) => path === `/api/v1/runs/${record.id}`);
  if (match) {
    return deleted.has(match.id)
      ? route.fulfill({ status: 404, json: { error: "Run not found" } })
      : route.fulfill({ json: match });
  }
  if (path.endsWith("/events")) return route.fulfill({ json: { events: [] } });
  if (path === `/api/v1/runs/${run.id}/artifacts`)
    return route.fulfill({ json: { files: [], truncated: false } });
  if (path.endsWith("/metrics"))
    return route.fulfill({ json: { series: [], summary: {}, invalidLines: 0 } });
  if (path.endsWith("/logs"))
    return route.fulfill({ json: { text: "", offset: 0, next: 0, size: 0, eof: true } });
  unexpected.push(`${req.method()} ${path}`);
  return route.fulfill({ status: 404, json: { error: "Unexpected synthetic request" } });
});
const hold = () => {
  const waiting = Promise.withResolvers<void>();
  const observed = Promise.withResolvers<void>();
  gate = waiting.promise;
  entered = observed.resolve;
  return {
    observed: observed.promise,
    release: () => {
      gate = null;
      entered = () => {};
      waiting.resolve();
    },
  };
};
let pending: ReturnType<typeof hold> | null = null;
try {
  const notes = page.getByRole("region", { name: "Run notes", exact: true });
  const editor = notes.getByRole("textbox", { name: "Run note", exact: true });
  const logs = page.getByRole("link", { name: "Logs", exact: true });
  const overview = page.getByRole("link", { name: "Overview", exact: true });
  const edit = notes.getByRole("button", { name: "Edit", exact: true });
  const origin = `http://127.0.0.1:${address.port}`;
  const resume = page.getByRole("button", { name: "Continue session" });
  const restoring = page.getByRole("button", { name: "Restoring…" });
  await page.goto(`${origin}/runs/${source.id}`);
  await resume.waitFor();
  await sendRunEvent(page, "error");
  pending = hold();
  await resume.click();
  await pending.observed;
  await logs.click();
  await overview.click();
  assert(await restoring.isDisabled());
  await page.locator('.rail a[href="/runs"]').click();
  await page.waitForURL(`${origin}/runs`);
  await page.goBack();
  assert(await restoring.isDisabled());
  await page.goForward();
  await page.waitForURL(`${origin}/runs`);
  pending.release();
  pending = null;
  await page.getByRole("link", { name: "Continued run 1", exact: true }).waitFor();
  assert.equal(page.url(), `${origin}/runs`);
  assert.equal(resumes, 1);
  checks.push("One continuation survives tabs and Back without redirecting a disconnected list");

  await page.goBack();
  await edit.click();
  await editor.fill("Resolve before continuing");
  await resume.click();
  assert(await editor.evaluate((el) => document.activeElement === el));
  assert.equal(resumes, 1);
  await editor.press("Escape");
  pending = hold();
  await resume.click();
  await pending.observed;
  await edit.click();
  await editor.fill("Keep while the session is restored");
  pending.release();
  pending = null;
  await page.getByRole("link", { name: "Run continued-2", exact: true }).waitFor();
  assert.equal(await editor.inputValue(), "Keep while the session is restored");
  assert.equal(prompts.length, 0);
  await editor.press("Escape");
  checks.push("Continuation respects edits made before submission and during a slow response");

  const documentStart = await page.evaluate(() => performance.timeOrigin);
  await resume.click();
  await page.waitForURL(`${origin}/runs/continued-3`);
  assert.equal(await page.evaluate(() => performance.timeOrigin), documentStart);
  await page.goBack();
  loseResponse = true;
  await resume.click();
  await page.getByRole("alert").filter({ hasText: "Check Runs before retrying" }).waitFor();
  assert.equal(resumes, 4);
  checks.push("Successful continuation opens in place and a lost response is never auto-retried");

  await page.goto(`${origin}/runs/${run.id}`);
  await notes.getByText("Initial note", { exact: true }).waitFor();
  await logs.click();
  await overview.click();
  const noteUrl = page.url();
  await edit.click();
  assert.equal(await canUnload(), true);
  await editor.fill("Only in the editor");
  assert.equal(await canUnload(), false);
  await logs.click();
  assert.equal(page.url(), noteUrl);
  assert.equal(await editor.inputValue(), "Only in the editor");
  assert.equal(prompts.length, 1);
  const depth = await page.evaluate(() => history.length);
  await Promise.all([page.waitForEvent("dialog"), page.goBack()]);
  await page.waitForURL(noteUrl);
  assert.equal(await editor.inputValue(), "Only in the editor");
  assert.equal(await page.evaluate(() => history.length), depth);
  await editor.fill("Initial note");
  assert.equal(await canUnload(), true);
  await logs.click();
  await page.waitForURL(/tab=logs/);
  assert.equal(prompts.length, 2);
  await page.goBack();
  await edit.click();
  await editor.fill("Discard after confirmation");
  await Promise.all([page.waitForEvent("dialog"), page.goForward()]);
  await page.waitForURL(noteUrl);
  assert.equal(await editor.inputValue(), "Discard after confirmation");
  discard = true;
  await Promise.all([page.waitForEvent("dialog"), page.goForward()]);
  await page.waitForURL(/tab=logs/);
  await notes.waitFor({ state: "hidden" });
  discard = false;
  assert.equal(prompts.length, 4);
  assert(prompts.every((message) => /unsaved Run note/.test(message)));
  assert.deepEqual(writes, []);
  await page.goBack();
  await notes.getByText("Initial note", { exact: true }).waitFor();
  checks.push(
    "Links, back, forward and unload protect edits without adding history or saving drafts",
  );
  await notes.getByRole("button", { name: "Edit", exact: true }).click();
  assert.equal(await editor.getAttribute("maxlength"), "100000");
  await editor.fill("First revision");
  pending = hold();
  await notes.getByRole("button", { name: "Save", exact: true }).click();
  await pending.observed;
  const saving = notes.getByRole("button", { name: "Saving…", exact: true });
  assert(await saving.isDisabled());
  assert.equal(await saving.getAttribute("aria-busy"), "true");
  assert(await notes.getByRole("button", { name: "Cancel", exact: true }).isDisabled());
  await editor.fill("Newer draft while saving");
  await editor.press("Control+Enter");
  await editor.press("Control+Enter");
  await editor.press("Escape");
  assert.deepEqual(writes, ["First revision"]);
  assert(await editor.isVisible());
  pending.release();
  pending = null;
  await notes
    .getByRole("status")
    .getByText("Saved the submitted note. Your newer edits are not saved yet.", { exact: true })
    .waitFor();
  assert.equal(await editor.inputValue(), "Newer draft while saving");
  await notes.getByRole("button", { name: "Save", exact: true }).click();
  await editor.waitFor({ state: "hidden" });
  await notes.getByText("Newer draft while saving", { exact: true }).waitFor();
  await page.reload();
  await notes.getByText("Newer draft while saving", { exact: true }).waitFor();
  checks.push(
    "Slow save rejects repeated shortcuts, preserves continued editing, and only closes the submitted unchanged draft; subsequent save survives reload",
  );

  await notes.getByRole("button", { name: "Edit", exact: true }).click();
  await editor.fill("Retry this analysis");
  failSave = true;
  await notes.getByRole("button", { name: "Save", exact: true }).click();
  await notes
    .getByRole("alert")
    .getByText(/Synthetic note save unavailable/)
    .waitFor();
  assert.equal(await editor.inputValue(), "Retry this analysis");
  assert(await notes.getByRole("button", { name: "Save", exact: true }).isEnabled());
  failSave = false;
  await editor.press("Control+Enter");
  await editor.waitFor({ state: "hidden" });
  await notes.getByText("Retry this analysis", { exact: true }).waitFor();
  checks.push(
    "Failed saves keep the draft and inline retry context; keyboard retry persists the same note",
  );

  await notes.getByRole("button", { name: "Edit", exact: true }).click();
  await editor.fill("Submitted before the run finished");
  pending = hold();
  await notes.getByRole("button", { name: "Save", exact: true }).click();
  await pending.observed;
  Object.assign(run, {
    state: "succeeded",
    cleanup: "done",
    exitCode: 0,
    endedAt: new Date().toISOString(),
    note: "Newer note from CLI",
  });
  await sendRunEvent(page, "run", run);
  await page.getByText("Finished with exit code 0", { exact: false }).waitFor();
  pending.release();
  pending = null;
  await editor.waitFor({ state: "hidden" });
  await notes.getByText("Newer note from CLI", { exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Cancel run", exact: true }).count(), 0);
  await page.getByText("Finished with exit code 0", { exact: false }).waitFor();
  checks.push(
    "A late note response cannot roll back newer SSE execution, cleanup or annotation state",
  );

  await notes.getByRole("button", { name: "Edit", exact: true }).click();
  await editor.fill("Discard me");
  const beforeDiscard = writes.length;
  await editor.press("Escape");
  await editor.waitFor({ state: "hidden" });
  await notes.getByRole("button", { name: "Edit", exact: true }).click();
  assert.equal(await editor.inputValue(), "Newer note from CLI");
  assert.equal(writes.length, beforeDiscard);
  await editor.fill("long-unbroken-fixture-".repeat(20));
  failSave = true;
  await notes.getByRole("button", { name: "Save", exact: true }).click();
  await notes.getByRole("alert").waitFor();
  for (const width of [320, 390, 1024]) {
    for (const theme of ["light", "dark"]) {
      await page.setViewportSize({ width, height: 900 });
      await page.evaluate((value) => {
        document.documentElement.dataset.theme = value;
      }, theme);
      await notes.scrollIntoViewIfNeeded();
      assert(await notes.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
      const box = await notes.boundingBox();
      assert(box && box.x >= 0 && box.x + box.width <= width + 1);
      await notes.screenshot({ path: join(output, `notes-${width}-${theme}.png`) });
    }
  }
  failSave = false;
  await notes.getByRole("button", { name: "Save", exact: true }).click();
  await editor.waitFor({ state: "hidden" });
  assert(await notes.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
  assert.equal(await canUnload(), true);
  assert.equal(prompts.length, 4);
  checks.push(
    "Cancel restores the current saved note without writing; long notes, retry feedback and controls fit mobile light/dark layouts",
  );
  await edit.click();
  await editor.fill("Keep this draft after the conflict");
  run.note = `A second writer saved ${"another-note-".repeat(30)}`;
  const save = notes.getByRole("button", { name: "Save", exact: true });
  await save.click();
  const conflict = notes.getByRole("alert");
  await conflict.getByText(run.note, { exact: true }).waitFor();
  assert.equal(await editor.inputValue(), "Keep this draft after the conflict");
  assert(await save.isDisabled());
  const beforeReview = writes.length;
  await editor.press("Control+Enter");
  await page.setViewportSize({ width: 320, height: 720 });
  assert(await notes.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
  await conflict.getByRole("button", { name: "Keep editing my draft" }).click();
  assert.equal(writes.length, beforeReview);
  await save.click();
  await editor.waitFor({ state: "hidden" });
  assert.equal(run.note, "Keep this draft after the conflict");
  await edit.click();
  await editor.fill("Discard this draft");
  run.note = "Another saved note";
  await sendRunEvent(page, "run", run);
  await conflict.getByText(run.note, { exact: true }).waitFor();
  await conflict.getByRole("button", { name: "Use saved note" }).click();
  await notes.getByText(run.note, { exact: true }).waitFor();
  assert.equal(writes.length, beforeReview + 1);
  assert.equal(await canUnload(), true);
  checks.push(
    "HTTP conflicts and live edits preserve drafts until the user reviews the saved note",
  );

  await page.setViewportSize({ width: 1280, height: 960 });
  const beforeDelete = writes.length;
  const openDelete = async () => {
    await page.locator(".run-controls .more-menu summary").click();
    await page.getByRole("button", { name: "Delete run", exact: true }).click();
  };
  await edit.click();
  await editor.fill("Resolve before deleting");
  await openDelete();
  await page.getByText("Save or cancel your note before deleting this run.").waitFor();
  assert.equal(await page.getByRole("dialog").count(), 0);
  assert.equal(await editor.inputValue(), "Resolve before deleting");
  assert(await editor.evaluate((el) => document.activeElement === el));
  assert.equal(deleted.size, 0);
  await editor.press("Escape");
  await openDelete();
  const confirm = page.getByRole("dialog");
  await confirm.getByLabel(/To confirm/).fill(run.id);
  await confirm.getByRole("button", { name: "Delete this run" }).click();
  await page.waitForURL("**/runs");
  assert(deleted.has(run.id));
  assert.equal(prompts.length, 4);
  const notice = page.getByRole("dialog", { name: "Cleanup incomplete" });
  const list = notice.getByRole("textbox", { name: "1 remaining item" });
  assert.equal(await list.inputValue(), `/data/runs/${run.id}`);
  await notice.getByRole("button", { name: "Done" }).click();
  await notice.waitFor({ state: "hidden" });
  checks.push("Local deletion requires resolving the note before sending a destructive request");

  const jump = async (id: string) => {
    await page.keyboard.press("Control+k");
    const quickJump = page.getByRole("combobox", { name: "Search pages, groups and runs" });
    await quickJump.fill(id);
    await quickJump.press("Enter");
  };
  await jump(slow.id);
  await openDelete();
  await confirm.getByLabel(/To confirm/).fill(slow.id);
  pending = hold();
  await confirm.getByRole("button", { name: "Delete this run" }).click();
  await pending.observed;
  await confirm.getByRole("button", { name: "Close", exact: true }).click();
  await jump(pinnedRun.id);
  await page.waitForURL(`**/runs/${pinnedRun.id}`);
  await page.getByText("Run deleted", { exact: true }).waitFor({ state: "hidden" });
  pending.release();
  pending = null;
  await page.getByText("Run deleted", { exact: true }).waitFor();
  assert.equal(new URL(page.url()).pathname, `/runs/${pinnedRun.id}`);
  checks.push("A delayed deletion cannot navigate away from the next Run");

  const pinned = `http://127.0.0.1:${address.port}/runs/${pinnedRun.id}?job=${job.id}&trial=${trial.id}&report=1`;
  await page.goto(`${pinned}&tab=overview#notes`);
  await edit.click();
  await editor.fill("Only in the report view");
  await overview.click();
  await page.waitForURL(pinned);
  await page.goBack();
  await page.goForward();
  assert.equal(prompts.length, 4);
  await jump(pinnedRun.id);
  assert.equal(prompts.length, 5);
  assert.equal(page.url(), pinned);
  assert.equal(await editor.inputValue(), "Only in the report view");
  checks.push("Overview anchors keep edits and quick jump to the unpinned Run asks first");

  await editor.press("Escape");
  await page.evaluate(() => {
    location.hash = "evidence";
  });
  await page.waitForURL(`${pinned}#evidence`);
  await jump(pinnedRun.id);
  await page.waitForURL(`**/runs/${pinnedRun.id}`);
  const plain = page.url();
  const historyDepth = await page.evaluate(() => history.length);
  await edit.click();
  await editor.fill("Keep this draft across anchors");
  await Promise.all([page.waitForEvent("dialog"), page.evaluate(() => history.go(-3))]);
  await page.waitForURL(plain);
  await sendRunEvent(page, "run", { ...pinnedRun, sizeBytes: 123 });
  assert.equal(await editor.inputValue(), "Keep this draft across anchors");
  assert.equal(await page.evaluate(() => history.length), historyDepth);
  assert.equal(prompts.length, 6);
  checks.push("Declining a multi-entry traversal over a native anchor restores the exact Run view");

  await page.setViewportSize({ width: 320, height: 720 });
  deleted.add(pinnedRun.id);
  await sendRunEvent(page, "deleted", { ids: [pinnedRun.id, "another-removed-run"] });
  const recovered = page.getByRole("textbox", { name: "Unsaved Run note", exact: true });
  assert.equal(await recovered.inputValue(), "Keep this draft across anchors");
  assert(!(await recovered.isEditable()));
  assert.equal(await canUnload(), false);
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.getByRole("button", { name: "Copy note" }).waitFor();
  await page.getByRole("button", { name: "Discard draft" }).click();
  await page.getByText("Run not found", { exact: true }).waitFor();
  assert.equal(await canUnload(), true);
  assert.equal(writes.length, beforeDelete);
  checks.push("External deletion retains only a read-only copy until the draft is discarded");
  assert.deepEqual(errors, []);
  assert.deepEqual(unexpected, []);
  await writeFile(
    join(output, "checks.json"),
    JSON.stringify({ checks, writes: writes.length }, null, 2),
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
  console.error(`Run notes browser failed: ${output}`);
  throw error;
} finally {
  pending?.release();
  await browser.close();
  await server.close();
}
