// Real Chromium, synthetic API responses; no Docker or model execution.
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Run, type WarmBundleExportResult } from "@zjunlp/orbit/contracts";
import { chromium, type Page, type Route } from "playwright-core";
import { createServer } from "vite";
import { conversationRun } from "../fixtures/conversation.ts";

const output = await mkdtemp(join(tmpdir(), "orbit-candidate-recovery-browser-"));
const capturedAt = "2026-12-01T01:00:00.000Z";
const receipt: WarmBundleExportResult = {
  version: 1,
  runId: "recovery-fixture",
  requestId: "initial",
  path: "bundle",
  out: "/synthetic/candidate",
  directory: "/synthetic/candidate/bundle",
  manifest: "/synthetic/candidate/export.json",
  bundleDigest: "a".repeat(64),
  files: 2,
  bytes: 64,
  capturedAt,
};
function environment(id: string): Run {
  return Run.parse({
    ...conversationRun(id),
    spec: { ...conversationRun(id).spec, warm: {}, timeoutMin: 20 },
    warm: {
      readyAt: capturedAt,
      startupMs: 1000,
      closing: true,
      steps: [
        {
          requestId: "initial",
          index: 0,
          name: "Candidate command",
          command: ["true"],
          resetWorkspace: false,
          timeoutMin: 1,
          state: "succeeded",
          submittedAt: capturedAt,
          startedAt: capturedAt,
          endedAt: capturedAt,
          exitCode: 0,
          reason: null,
          output: "warm/0000",
        },
      ],
    },
  });
}
const run = environment(receipt.runId);
const other = environment("other-fixture");
const entry = { seq: 11, at: capturedAt, message: JSON.stringify(receipt), receipt };
const legacy = {
  seq: 10,
  at: capturedAt,
  message: "Earlier saved copy at /synthetic/legacy",
  receipt: null,
};
const older = {
  ...entry,
  seq: 9,
  receipt: {
    ...receipt,
    out: "/synthetic/older ",
    directory: "/synthetic/older /bundle",
    manifest: "/synthetic/older /export.json",
  },
};
let saved = false;
let historyReads = 0;
let exports = 0;
let failHistory = false;
let drift = false;
let hold = false;
let held: Route | undefined;
let recoverSeen = () => {};
const recoveries: { requestId: string; out: string; eventSeq?: number }[] = [];
const checks: string[] = [];
const errors: string[] = [];
const unexpected: string[] = [];
const server = await createServer({
  root: fileURLToPath(new URL("../..", import.meta.url)),
  logLevel: "error",
  server: { host: "127.0.0.1", port: 0, watch: null, hmr: false },
});
await server.listen();
const address = server.httpServer?.address();
assert(address && typeof address === "object");
const base = `http://127.0.0.1:${address.port}`;
const browser = await chromium.launch({
  ...(process.env.ORBIT_CHROMIUM_PATH ? { executablePath: process.env.ORBIT_CHROMIUM_PATH } : {}),
  args: ["--no-sandbox"],
});
async function mock(page: Page) {
  page.setDefaultTimeout(15_000);
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route("**/api/v1/**", async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    let body: unknown;
    if (path === "/api/v1/stream") {
      await route.fulfill({ contentType: "text/event-stream", body: ": fixture\n\n" });
      return;
    }
    if (path.endsWith("/health")) body = { ok: true };
    else if (path === "/api/v1/runs") body = { runs: [run, other], next: null };
    else if (path === `/api/v1/runs/${run.id}/warm`) body = run;
    else if (path === `/api/v1/runs/${other.id}/warm`) body = other;
    else if (path.endsWith("/warm/exports")) {
      historyReads++;
      if (failHistory) {
        await route.fulfill({ status: 503, json: { error: "Synthetic history unavailable" } });
        return;
      }
      body = !saved
        ? { entries: [], nextBefore: null }
        : url.searchParams.has("before")
          ? { entries: [older], nextBefore: null }
          : { entries: [entry, legacy], nextBefore: 10 };
    } else if (path.endsWith("/export-bundle")) {
      saved = true;
      exports++;
      await route.abort("failed");
      return;
    } else if (path.endsWith("/recover-bundle")) {
      const request = route.request().postDataJSON() as { out: string; eventSeq?: number };
      recoveries.push({ ...request, requestId: path.split("/").at(-2) ?? "" });
      if (hold) {
        held = route;
        recoverSeen();
        return;
      }
      if (drift) {
        await route.fulfill({
          status: 409,
          json: { error: "Synthetic saved bundle digest changed" },
        });
        return;
      }
      body = {
        receipt: request.out === older.receipt.out ? older.receipt : receipt,
        eventSeq: request.eventSeq ?? null,
        checkedAt: "2026-12-01T02:00:00.000Z",
      };
    } else if (path.endsWith("/auth/profiles")) body = { profiles: [] };
    else if (path.endsWith("/folders")) body = { folders: [] };
    else {
      unexpected.push(`${route.request().method()} ${path}`);
      await route.fulfill({ status: 404, json: { error: "Unexpected fixture request" } });
      return;
    }
    await route.fulfill({ json: body });
  });
}
const routeTo = (id = run.id) => `${base}/evolution?tab=environments&environment=${id}`;
try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  await mock(page);
  await page.goto(routeTo());
  await page.getByText("Save candidate bundle", { exact: true }).click();
  assert.equal(historyReads, 0);
  await page.getByLabel("Candidate destination directory").fill(receipt.out);
  await page.getByRole("button", { name: "Save independent copy", exact: true }).click();
  await page.getByRole("alert").filter({ hasText: "A copy may already exist" }).waitFor();
  assert.equal(exports, 1);
  await page.getByRole("button", { name: "Recover saved copy", exact: true }).click();
  await page.getByText("Candidate recovered", { exact: true }).waitFor();
  assert.equal(exports, 1);
  assert.equal(recoveries[0]?.out, receipt.out);
  const href = await page
    .getByRole("link", { name: "Open evaluation setup", exact: true })
    .getAttribute("href");
  assert.equal(new URL(href ?? "", base).searchParams.get("candidateDigest"), receipt.bundleDigest);
  checks.push(
    "A lost save response can recover the published copy without submitting another export",
  );

  await page.reload();
  await page.getByText("Saved candidates", { exact: true }).click();
  await page.getByRole("button", { name: "Check saved candidate", exact: true }).waitFor();
  await page.getByRole("button", { name: "Check saved candidate", exact: true }).click();
  await page.getByText("Matched the saved capture record", { exact: false }).waitFor();
  assert.equal(recoveries.at(-1)?.eventSeq, 11);
  assert.equal(exports, 1);
  checks.push(
    "Reloaded history uses the daemon receipt and checks its exact event before opening evaluation",
  );

  await page.getByRole("button", { name: "Load earlier candidates", exact: true }).click();
  await page.getByText(older.receipt.directory, { exact: true }).waitFor();
  assert.equal(
    await page.getByRole("button", { name: "Check saved candidate", exact: true }).count(),
    2,
  );
  assert.equal(
    await page.getByRole("button", { name: "Load earlier candidates", exact: true }).count(),
    0,
  );
  await page.getByText(legacy.message, { exact: true }).waitFor();
  checks.push(
    "Earlier candidates remain available and legacy records offer directory recovery without guessed metadata",
  );

  await page.getByRole("button", { name: "Check saved candidate", exact: true }).last().click();
  await page.getByText("Candidate recovered", { exact: true }).waitFor();
  assert.equal(recoveries.at(-1)?.out, older.receipt.out);
  assert.equal(recoveries.at(-1)?.eventSeq, 9);
  const olderHref = await page
    .getByRole("link", { name: "Open evaluation setup", exact: true })
    .getAttribute("href");
  assert.equal(
    new URL(olderHref ?? "", base).searchParams.get("candidateBundle"),
    older.receipt.directory,
  );
  checks.push(
    "Checking a recorded directory preserves meaningful trailing spaces in its exact path",
  );

  drift = true;
  await page.getByRole("button", { name: "Check saved candidate", exact: true }).first().click();
  await page.getByRole("alert").filter({ hasText: "digest changed" }).waitFor();
  assert.equal(
    await page.getByRole("link", { name: "Open evaluation setup", exact: true }).count(),
    0,
  );
  drift = false;
  checks.push(
    "A changed saved bundle clears the previous checked result and cannot reuse its evaluation link",
  );

  run.state = "lost";
  run.reason = "Synthetic later container loss";
  run.cleanup = "done";
  const initial = run.warm?.steps[0];
  assert(initial && run.warm);
  run.warm.steps.push({
    ...initial,
    requestId: "later",
    index: 1,
    state: "lost",
    name: "Later command",
    exitCode: null,
    reason: run.reason,
    output: "warm/0001",
  });
  const blockedContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await blockedContext.addInitScript(() =>
    Object.defineProperty(window, "sessionStorage", {
      configurable: true,
      get: () => {
        throw new DOMException("Synthetic blocked storage", "SecurityError");
      },
    }),
  );
  const blocked = await blockedContext.newPage();
  await mock(blocked);
  await blocked.goto(routeTo());
  await blocked.getByText("Saved candidates", { exact: true }).click();
  await blocked.getByRole("button", { name: "Check saved candidate", exact: true }).click();
  await blocked.getByText("Candidate recovered", { exact: true }).waitFor();
  assert.equal(exports, 1);
  assert(await blocked.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await blocked
    .locator(".warm-candidate-history")
    .evaluate((element) => element.scrollIntoView({ block: "start" }));
  const navigation = await blocked
    .getByRole("navigation", { name: "Evolution workflows" })
    .boundingBox();
  const heading = await blocked.getByText("Saved candidates", { exact: true }).boundingBox();
  assert(navigation && heading && heading.y >= navigation.y + navigation.height);
  await blocked.screenshot({ path: join(output, "recovered-mobile-dark.png"), fullPage: true });
  await blocked.evaluate(() => {
    document.documentElement.dataset.theme = "light";
  });
  await blocked.screenshot({ path: join(output, "recovered-mobile-light.png"), fullPage: true });
  checks.push(
    "A fresh tab with blocked storage can recover an earlier copy after later container loss",
  );

  failHistory = true;
  await blocked.getByRole("button", { name: "Refresh saved candidates", exact: true }).click();
  await blocked.getByRole("alert").filter({ hasText: "Synthetic history unavailable" }).waitFor();
  await blocked.getByRole("button", { name: "Recover by directory", exact: true }).first().click();
  await blocked.getByLabel("Existing candidate export directory").fill(receipt.out);
  await blocked.getByRole("button", { name: "Check and recover copy", exact: true }).click();
  await blocked.getByText("Recovered from its export receipt", { exact: false }).waitFor();
  assert.equal(recoveries.at(-1)?.eventSeq, undefined);
  checks.push(
    "Directory recovery remains available when history cannot be read and identifies receipt-only recovery",
  );
  failHistory = false;
  await blockedContext.close();

  await page.reload();
  await page.getByText("Saved candidates", { exact: true }).click();
  hold = true;
  const seen = new Promise<void>((resolve) => {
    recoverSeen = resolve;
  });
  await page.getByRole("button", { name: "Check saved candidate", exact: true }).click();
  await seen;
  assert(held);
  await page.evaluate((id) => {
    history.pushState(null, "", `/evolution?tab=environments&environment=${id}`);
    window.dispatchEvent(new PopStateEvent("popstate"));
  }, other.id);
  await page.locator(`a[href="/runs/${other.id}"]`).waitFor();
  await held.fulfill({ json: { receipt, eventSeq: 11, checkedAt: "2026-12-01T02:00:00.000Z" } });
  await page.waitForTimeout(100);
  assert.equal(new URL(page.url()).searchParams.get("environment"), other.id);
  assert.equal(await page.getByText("Candidate recovered", { exact: true }).count(), 0);
  checks.push("A late recovery response cannot populate a different environment");
  assert.deepEqual(errors, []);
  assert.deepEqual(unexpected, []);
  await writeFile(
    join(output, "checks.json"),
    JSON.stringify({ kind: "synthetic-api-real-chromium", checks, errors, unexpected }, null, 2),
  );
  console.log(JSON.stringify({ output, checks }, null, 2));
} finally {
  await browser.close();
  await server.close();
}
