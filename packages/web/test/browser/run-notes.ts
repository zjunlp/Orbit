// Real Chromium with explicit API/SSE fixtures; no experiment or real note mutation.
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { createServer } from "vite";
import { conversationRun } from "../fixtures/conversation.ts";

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
await page.addInitScript(() => {
  class FixtureSource extends EventTarget {
    readyState = 1;
    static CLOSED = 2;
    constructor() {
      super();
      window.addEventListener("fixture-run", (event) => {
        this.dispatchEvent(new MessageEvent("run", { data: (event as CustomEvent).detail }));
      });
      setTimeout(() => this.dispatchEvent(new Event("open")), 0);
    }
    close() {
      this.readyState = 2;
    }
  }
  Object.defineProperty(window, "EventSource", { value: FixtureSource });
});
const run = conversationRun("notes-fixture");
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
let failSave = false;
let gate: Promise<void> | null = null;
let entered = () => {};
page.on("pageerror", (error) => errors.push(error.message));
await page.route("**/api/v1/**", async (route) => {
  const req = route.request();
  const path = new URL(req.url()).pathname;
  if (path === `/api/v1/runs/${run.id}/note` && req.method() === "PUT") {
    const { note } = req.postDataJSON();
    writes.push(note);
    if (failSave)
      return route.fulfill({ status: 503, json: { error: "Synthetic note save unavailable" } });
    run.note = note;
    const reply = structuredClone(run);
    entered();
    if (gate) await gate;
    return route.fulfill({ json: reply });
  }
  if (req.method() !== "GET") unexpected.push(`${req.method()} ${path}`);
  if (path === "/api/v1/health") return route.fulfill({ json: { ok: true } });
  if (path === "/api/v1/folders") return route.fulfill({ json: { folders: [] } });
  if (path === "/api/v1/runs") return route.fulfill({ json: { runs: [run], next: null } });
  if (path === `/api/v1/runs/${run.id}`) return route.fulfill({ json: run });
  if (path === `/api/v1/runs/${run.id}/events`) return route.fulfill({ json: { events: [] } });
  if (path === `/api/v1/runs/${run.id}/artifacts`)
    return route.fulfill({ json: { files: [], truncated: false } });
  if (path === `/api/v1/runs/${run.id}/metrics`)
    return route.fulfill({ json: { series: [], summary: {}, invalidLines: 0 } });
  if (path === `/api/v1/runs/${run.id}/logs`)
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
  await page.goto(`http://127.0.0.1:${address.port}/runs/${run.id}`);
  const notes = page.getByRole("region", { name: "Run notes", exact: true });
  const editor = notes.getByRole("textbox", { name: "Run note", exact: true });
  await notes.getByText("Initial note", { exact: true }).waitFor();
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
  await page.evaluate(
    (value) =>
      window.dispatchEvent(new CustomEvent("fixture-run", { detail: JSON.stringify(value) })),
    run,
  );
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
  checks.push(
    "Cancel restores the current saved note without writing; long notes, retry feedback and controls fit mobile light/dark layouts",
  );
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
