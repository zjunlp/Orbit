// Real Chromium with explicit synthetic API fixtures; no containers or Agent calls are started.
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Run, type WarmStepInput } from "@zjunlp/orbit/contracts";
import { chromium } from "playwright-core";
import { createServer } from "vite";
import { conversationRun } from "../fixtures/conversation.ts";

const output = await mkdtemp(join(tmpdir(), "orbit-environments-fixture-browser-"));
function environment(index: number): Run {
  const id = `environment-${String(index).padStart(3, "0")}`;
  const base = conversationRun(id);
  return Run.parse({
    ...base,
    spec: {
      ...base.spec,
      name: `Fixture ${id}`,
      timeoutMin: 120,
      warm: {},
    },
    state: "running",
    cleanup: "pending",
    endedAt: null,
    containerId: `synthetic-container-${id}`,
    lease: {
      id: `lease-${id}`,
      runId: id,
      node: "synthetic",
      gpuIds: [],
      cpus: 1,
      memGB: 1,
      state: "active",
      createdAt: base.createdAt,
      releasedAt: null,
    },
    warm: { startupMs: 1234, readyAt: base.createdAt, closing: false, steps: [] },
  });
}
const rows = Array.from({ length: 130 }, (_, i) => environment(i));
const selected = rows[95];
assert(selected?.warm);
selected.warm.steps = [
  {
    requestId: "initial",
    index: 0,
    name: "Candidate one",
    command: ["true"],
    resetWorkspace: false,
    timeoutMin: 1,
    state: "succeeded",
    submittedAt: selected.createdAt,
    startedAt: selected.createdAt,
    endedAt: selected.createdAt,
    exitCode: 0,
    reason: null,
    output: "warm/0000",
  },
];
const server = await createServer({
  root: fileURLToPath(new URL("../..", import.meta.url)),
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
const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
const page = await context.newPage();
page.setDefaultTimeout(15_000);
const errors: string[] = [];
const unexpected: string[] = [];
const checks: string[] = [];
let failStatus = false;
const submittedCommands: WarmStepInput[] = [];
let rejectCommand = true;
let releaseCommand: () => void = () => undefined;
const commandHeld = new Promise<void>((resolve) => {
  releaseCommand = resolve;
});
let releaseCapture: () => void = () => undefined;
let sawCapture: () => void = () => undefined;
const captureSeen = new Promise<void>((resolve) => {
  sawCapture = resolve;
});
const captureHeld = new Promise<void>((resolve) => {
  releaseCapture = resolve;
});
page.on("pageerror", (error) => errors.push(error.message));
await page.route("**/api/v1/**", async (route) => {
  const url = new URL(route.request().url());
  const path = url.pathname;
  if (path === "/api/v1/stream") {
    await route.fulfill({ contentType: "text/event-stream", body: ": fixture\n\n" });
    return;
  }
  let body: unknown;
  if (path === "/api/v1/health") body = { ok: true };
  else if (path === "/api/v1/runs") {
    const limit = Number(url.searchParams.get("limit") ?? 1000);
    const runs = rows.slice(0, limit);
    const last = runs.at(-1);
    body = {
      runs,
      next: last && rows.length > limit ? { id: last.id, createdAt: last.createdAt } : null,
    };
  } else if (path === `/api/v1/runs/${selected.id}/warm`) {
    if (failStatus) {
      await route.fulfill({ status: 503, json: { error: "Synthetic temporary status failure" } });
      return;
    }
    body = selected;
  } else if (
    path === `/api/v1/runs/${selected.id}/warm/steps` &&
    route.request().method() === "POST"
  ) {
    const input = route.request().postDataJSON() as WarmStepInput;
    submittedCommands.push(input);
    assert(!("previous" in input), "Restorable browser drafts must not enter the command request");
    if (rejectCommand) {
      await commandHeld;
      rejectCommand = false;
      return route.fulfill({
        status: 503,
        json: { error: "Synthetic command response unavailable" },
      });
    }
    body = selected;
  } else if (path === `/api/v1/runs/${selected.id}/warm/steps/initial/export-bundle`) {
    const input = route.request().postDataJSON() as {
      path: string;
      out: string;
      expectedDigest?: string;
    };
    if (input.out === "/synthetic/existing") {
      await route.fulfill({
        status: 400,
        json: { error: "The output directory already exists. Choose a new directory." },
      });
      return;
    }
    assert.equal(input.path, "bundle");
    assert.equal(input.expectedDigest, "c".repeat(64));
    body = {
      version: 1,
      runId: selected.id,
      requestId: "initial",
      path: input.path,
      out: input.out,
      directory: `${input.out}/bundle`,
      manifest: `${input.out}/export.json`,
      bundleDigest: "c".repeat(64),
      files: 1,
      bytes: 128,
      capturedAt: "2026-12-01T00:00:00.000Z",
    };
    sawCapture();
    await captureHeld;
  } else if (path === "/api/v1/benchmarks") body = { benchmarks: [] };
  else {
    unexpected.push(`${route.request().method()} ${path}`);
    await route.fulfill({ status: 404, json: { error: "Unexpected synthetic fixture request" } });
    return;
  }
  await route.fulfill({ json: body });
});
try {
  await page.goto(`http://127.0.0.1:${address.port}/evolution?tab=environments`);
  await page.waitForFunction(
    () => document.querySelectorAll(".warm-environment-item").length === 60,
  );
  await page.getByRole("button", { name: "Load earlier environments", exact: true }).click();
  await page.waitForFunction(
    () => document.querySelectorAll(".warm-environment-item").length === 120,
  );
  rows.unshift(environment(999));
  await page.getByRole("button", { name: /Fixture environment-999/ }).waitFor();
  assert.equal(await page.locator(".warm-environment-item").count(), 120);
  assert.equal(await page.getByRole("button", { name: /Fixture environment-059/ }).count(), 1);
  assert.equal(await page.getByRole("button", { name: /Fixture environment-060/ }).count(), 1);
  checks.push(
    "Expanded history refreshes as one window when new environments arrive, without a page-boundary gap",
  );

  const older = rows.find((run) => run.id === "environment-100");
  assert(older?.lease);
  older.state = "succeeded";
  older.cleanup = "done";
  older.lease.state = "released";
  await page.getByRole("button", { name: /Fixture environment-100.*Succeeded/ }).waitFor();
  checks.push("The expanded older history receives current execution states during polling");

  await page.getByRole("button", { name: /Fixture environment-095/ }).click();
  const command = page.getByRole("textbox", { name: "Command", exact: true });
  await command.fill("echo retained-draft");
  await page.getByText("Save candidate bundle", { exact: true }).click();
  await page
    .getByLabel("Candidate destination directory", { exact: true })
    .fill("/synthetic/status-check");
  const saveCandidate = page.getByRole("button", { name: "Save independent copy", exact: true });
  assert.equal(await saveCandidate.isEnabled(), true);
  await page.getByText("Reserved resources", { exact: true }).waitFor();
  failStatus = true;
  await page.getByRole("alert").filter({ hasText: "Status update failed" }).waitFor();
  assert.equal(await command.inputValue(), "echo retained-draft");
  assert.equal(await saveCandidate.isDisabled(), true);
  await page.getByText("Refresh the environment status before saving a candidate.").waitFor();
  assert.equal(
    await page
      .getByRole("button", { name: "Run command in this container", exact: true })
      .isDisabled(),
    true,
  );
  await page
    .getByRole("button", { name: "Stop environment now", exact: true })
    .isDisabled()
    .then((disabled) => assert.equal(disabled, false));
  failStatus = false;
  await page.getByRole("button", { name: "Retry status", exact: true }).click();
  await page.waitForFunction(() => {
    const form = document.querySelector('textarea[aria-label="Command"]')?.closest("form");
    return form?.querySelector('button[type="submit"]')?.matches(":enabled");
  });
  assert.equal(await command.inputValue(), "echo retained-draft");
  assert.equal(await saveCandidate.isEnabled(), true);
  checks.push(
    "Temporary status failures preserve drafts and the stop action, while blocking commands and candidate capture until retry succeeds",
  );

  await page.locator('[data-workflow="scenarios"]').click();
  await page.locator('[data-workflow="environments"]').click();
  await command.waitFor();
  assert.equal(await command.inputValue(), "echo retained-draft");
  assert(new URL(page.url()).searchParams.get("environment") === selected.id);
  checks.push(
    "Tab navigation retains the selected older environment and its pending command draft",
  );

  assert(selected.lease && selected.warm);
  selected.state = "succeeded";
  selected.cleanup = "done";
  selected.containerId = null;
  selected.lease.state = "released";
  selected.warm.closing = true;
  await page.getByText("reservation released", { exact: false }).waitFor();
  await page.getByText("Resource request", { exact: true }).waitFor();
  assert.equal(await page.getByText("Closing after this command", { exact: true }).count(), 0);
  assert.equal(await page.getByText("Ready for the next command", { exact: true }).count(), 0);
  assert.equal(await command.count(), 0);
  await page.getByText("Cleanup: done", { exact: true }).waitFor();
  checks.push(
    "Completed environments show released resources and confirmed cleanup, without stale readiness or closing actions",
  );

  const outputs = page.getByRole("link", { name: "Step outputs: warm/0000", exact: true });
  const href = await outputs.getAttribute("href");
  assert(href);
  assert.equal(new URL(href, page.url()).searchParams.get("path"), "warm/0000/output");
  await page.getByText("Save candidate bundle", { exact: true }).click();
  await page
    .getByLabel("Candidate destination directory", { exact: true })
    .fill("/synthetic/existing");
  await page.getByText("Expected digest", { exact: true }).click();
  await page.getByLabel("Expected candidate digest", { exact: true }).fill("c".repeat(64));
  await page.getByRole("button", { name: "Save independent copy", exact: true }).click();
  await page.getByRole("alert").filter({ hasText: "already exists" }).waitFor();
  assert.equal(
    await page.getByLabel("Candidate destination directory", { exact: true }).inputValue(),
    "/synthetic/existing",
  );
  checks.push(
    "Each step links to its exact artifact directory, and failed captures preserve the entered fields",
  );
  await page
    .getByLabel("Candidate destination directory", { exact: true })
    .fill("/synthetic/candidate-one");
  await page.getByRole("button", { name: "Save independent copy", exact: true }).click();
  await captureSeen;
  await page.locator('[data-workflow="scenarios"]').click();
  releaseCapture();
  await page.locator('[data-workflow="environments"]').click();
  await page.getByText("Save candidate bundle", { exact: true }).click();
  await page.getByRole("region", { name: "Saved candidate bundle", exact: true }).waitFor();
  await page.getByText("/synthetic/candidate-one/bundle", { exact: true }).waitFor();
  const candidateHref = await page
    .getByRole("link", { name: "Open evaluation setup", exact: true })
    .getAttribute("href");
  assert(candidateHref);
  const candidateUrl = new URL(candidateHref, page.url());
  assert.equal(candidateUrl.pathname, "/bench/new");
  assert.deepEqual(Object.fromEntries(candidateUrl.searchParams), {
    candidateBundle: "/synthetic/candidate-one/bundle",
    candidateDigest: "c".repeat(64),
    candidateRun: selected.id,
    candidateStep: "initial",
    candidateCapturedAt: "2026-12-01T00:00:00.000Z",
  });
  await page.reload();
  await page.getByText("Save candidate bundle", { exact: true }).click();
  await page.getByRole("region", { name: "Saved candidate bundle", exact: true }).waitFor();
  checks.push(
    "A capture completing after navigation retains its receipt, path and digest across refresh without starting an evaluation",
  );

  await page.screenshot({ path: join(output, "closed-desktop-dark.png"), fullPage: true });
  await page.getByRole("button", { name: "Toggle theme", exact: true }).click();
  await page.screenshot({ path: join(output, "closed-desktop-light.png"), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  for (const theme of ["light", "dark"]) {
    if (theme === "dark")
      await page.getByRole("button", { name: "Toggle theme", exact: true }).click();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth);
    assert.equal(overflow, false, `${theme} mobile layout overflows`);
    await page.screenshot({ path: join(output, `closed-mobile-${theme}.png`), fullPage: true });
    await page
      .getByRole("region", { name: "Saved candidate bundle", exact: true })
      .scrollIntoViewIfNeeded();
    assert(
      await page
        .locator(".warm-capture")
        .evaluate((element) => element.scrollWidth <= element.clientWidth + 1),
    );
    const value = page.locator(".warm-capture-copy").last();
    const [rowBox, codeBox, copyBox] = await Promise.all([
      value.boundingBox(),
      value.locator("code").boundingBox(),
      value.getByRole("button").boundingBox(),
    ]);
    assert(rowBox && codeBox && copyBox);
    assert(codeBox.width >= rowBox.width - 2, "Mobile digest should use the full available width");
    assert(copyBox.y >= codeBox.y + codeBox.height, "Mobile copy button should follow the value");
    await page.screenshot({ path: join(output, `candidate-mobile-${theme}.png`), fullPage: true });
  }
  checks.push("Desktop and 390px mobile layouts remain usable in both light and dark themes");

  selected.state = "running";
  selected.cleanup = "pending";
  selected.containerId = `synthetic-container-${selected.id}`;
  selected.lease.state = "active";
  selected.warm.closing = false;
  const baseStep = selected.warm.steps[0];
  assert(baseStep);
  const script = 'printf "candidate\\n"\nprintf "%s" "$ORBIT_OUTPUT"';
  selected.warm.steps.push(
    {
      ...baseStep,
      requestId: "cli-history",
      index: 1,
      name: "CLI candidate ".repeat(14),
      command: ["python3", "-c", "print('{one,two}')"],
      resetWorkspace: true,
      timeoutMin: 0.02,
      state: "failed",
      exitCode: 124,
      reason: "step timeout",
      output: "warm/0001",
    },
    {
      ...baseStep,
      requestId: "web-history",
      index: 2,
      name: "Web candidate",
      command: ["/bin/sh", "-c", script],
      timeoutMin: 0.15,
      state: "cancelled",
      exitCode: 130,
      output: "warm/0002",
    },
  );
  await page.reload();
  await command.fill("echo unsent candidate");
  await page.getByLabel("Label", { exact: true }).fill("Unsubmitted candidate");
  const storedDraft = () =>
    page.evaluate(
      (id) => JSON.parse(sessionStorage.getItem(`orbit:warm:command:${id}`) ?? "null"),
      selected.id,
    );
  const original = await storedDraft();
  await page.getByText("Use a previous command", { exact: true }).click();
  const history = page.getByLabel("Previous command", { exact: true });
  const load = page.getByRole("button", { name: "Load into editor", exact: true });
  const restore = page.getByRole("button", { name: "Restore previous draft", exact: true });
  const runCommand = page.getByRole("button", {
    name: "Run command in this container",
    exact: true,
  });
  await history.selectOption("cli-history");
  assert.equal(
    await command.inputValue(),
    original.command,
    "Selection alone preserves the editor",
  );
  await load.click();
  assert.match(await command.inputValue(), /^exec python3 -c /);
  assert.equal(await page.getByLabel("Command timeout (minutes)").inputValue(), "0.02");
  assert(await page.getByRole("checkbox", { name: /Restore \/workspace/ }).isChecked());
  assert(await runCommand.isEnabled());
  assert(await command.evaluate((element) => element === document.activeElement));
  assert.equal(submittedCommands.length, 0);
  const loaded = await storedDraft();
  assert.deepEqual(loaded.previous, original);
  assert.notEqual(loaded.requestId, "cli-history");
  assert.notEqual(loaded.requestId, original.requestId);
  await page.reload();
  await restore.click();
  assert.deepEqual(
    await storedDraft(),
    original,
    "Refresh retains the exact earlier draft and retry identity",
  );
  await page.getByText("Use a previous command", { exact: true }).click();
  await history.selectOption("web-history");
  await load.click();
  assert.equal(
    await command.inputValue(),
    script,
    "Web shell wrappers open as editable script text",
  );
  assert.equal(await page.getByLabel("Command timeout (minutes)").inputValue(), "0.15");
  assert(!(await page.getByRole("checkbox", { name: /Restore \/workspace/ }).isChecked()));
  assert.equal(submittedCommands.length, 0);
  checks.push(
    "History selection and loading never submit; CLI timeout/reset settings and Web script text survive editing, with a refresh-safe original draft and new request identity",
  );

  for (const width of [320, 390, 900]) {
    await page.setViewportSize({ width, height: 900 });
    for (const theme of ["light", "dark"]) {
      await page.evaluate((value) => {
        document.documentElement.dataset.theme = value;
      }, theme);
      await history.selectOption("cli-history");
      await load.click();
      await page.locator(".warm-command-history").scrollIntoViewIfNeeded();
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      for (const selector of [".warm-command-source", ".warm-command-restore"])
        assert(
          await page
            .locator(selector)
            .evaluate((element) => element.scrollWidth <= element.clientWidth + 1),
        );
      await page.screenshot({
        path: join(output, `command-reuse-${width}-${theme}.png`),
        fullPage: true,
      });
      await restore.click();
    }
  }
  checks.push(
    "Long history labels, load/restore controls and the editor fit 320/390/900px light and dark layouts",
  );

  await history.selectOption("web-history");
  await load.click();
  const timeout = page.getByLabel("Command timeout (minutes)");
  await timeout.fill("0");
  assert(await runCommand.isDisabled());
  await timeout.fill("60.5");
  assert(await runCommand.isDisabled());
  await timeout.fill("0.15");
  assert(await runCommand.isEnabled());
  const retryDraft = await storedDraft();
  await runCommand.click();
  await page.getByRole("button", { name: "Submitting…", exact: true }).waitFor();
  assert(await load.isDisabled());
  assert(await restore.isDisabled());
  releaseCommand();
  await page
    .getByRole("alert")
    .filter({ hasText: "Synthetic command response unavailable" })
    .waitFor();
  assert.equal((await storedDraft()).requestId, retryDraft.requestId);
  assert(await restore.isEnabled());
  await runCommand.click();
  await page.waitForFunction(() => document.querySelector(".warm-command-restore") === null);
  assert.equal(submittedCommands.length, 2);
  assert.deepEqual(
    submittedCommands[0],
    submittedCommands[1],
    "Retry preserves the same complete command request",
  );
  assert.deepEqual(submittedCommands[0]?.command, ["/bin/sh", "-c", script]);
  assert.equal(submittedCommands[0]?.timeoutMin, 0.15);
  assert(!(await storedDraft()).previous);
  assert.notEqual((await storedDraft()).requestId, retryDraft.requestId);
  checks.push(
    "A busy submission locks history replacement; a failed response retains the draft and request ID; accepted retry clears the backup without sending it to the daemon",
  );

  await page.addInitScript(() => {
    const get = Storage.prototype.getItem,
      set = Storage.prototype.setItem;
    Storage.prototype.getItem = function (key) {
      if (key.startsWith("orbit:warm:command:"))
        throw new DOMException("Synthetic blocked storage", "SecurityError");
      return get.call(this, key);
    };
    Storage.prototype.setItem = function (key, value) {
      if (key.startsWith("orbit:warm:command:"))
        throw new DOMException("Synthetic blocked storage", "SecurityError");
      return set.call(this, key, value);
    };
  });
  await page.reload();
  await command.fill("echo in-memory draft");
  await page.getByText("Use a previous command", { exact: true }).click();
  await load.click();
  await restore.click();
  assert.equal(await command.inputValue(), "echo in-memory draft");
  assert.equal(submittedCommands.length, 2);
  checks.push(
    "Unavailable browser storage still permits loading and restoring a draft in memory without executing it",
  );

  assert.deepEqual(errors, []);
  assert.deepEqual(unexpected, []);
  await writeFile(
    join(output, "checks.json"),
    JSON.stringify({ evidence: "synthetic API; no experiment execution", checks }, null, 2),
  );
  console.log(JSON.stringify({ output, checks }, null, 2));
} catch (error) {
  await page
    .screenshot({ path: join(output, "failure.png"), fullPage: true })
    .catch(() => undefined);
  await writeFile(join(output, "failure.txt"), String(error));
  console.error(`Environment fixture browser check failed: ${output}`);
  throw error;
} finally {
  releaseCommand();
  await context.close();
  await browser.close();
  await server.close();
}
