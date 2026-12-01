// Real Chromium with delayed synthetic HTTP responses; no Docker or model execution.
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Run, type RunSpecInput } from "@zjunlp/orbit/contracts";
import { chromium, type Page, type Route } from "playwright-core";
import { createServer } from "vite";
import { contentDigest } from "../../../orbit/src/lib/content-digest.ts";
import { conversationRun } from "../fixtures/conversation.ts";

const output = await mkdtemp(join(tmpdir(), "orbit-environments-create-browser-"));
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
const errors: string[] = [];
const unexpected: string[] = [];
const checks: string[] = [];
let caseNumber = 0;
function environment(id: string, spec?: RunSpecInput) {
  const baseRun = conversationRun(id);
  return Run.parse({
    ...baseRun,
    spec: { ...baseRun.spec, timeoutMin: 120, warm: {}, name: `Fixture ${id}`, ...spec },
    state: "queued",
    cleanup: "pending",
    startedAt: null,
    endedAt: null,
    exitCode: null,
    warm: { startupMs: null, readyAt: null, closing: false, steps: [] },
  });
}
async function waitFor(condition: () => boolean) {
  const until = Date.now() + 10_000;
  while (!condition()) {
    assert(Date.now() < until, "Expected synthetic request was not observed");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
async function fixture(
  options: { hold?: "check" | "submit"; blockedStorage?: boolean; query?: string } = {},
) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  if (options.blockedStorage)
    await context.addInitScript(() => {
      Storage.prototype.getItem = () => {
        throw new DOMException("Synthetic storage denied", "SecurityError");
      };
      Storage.prototype.setItem = () => {
        throw new DOMException("Synthetic storage denied", "SecurityError");
      };
    });
  const page = await context.newPage();
  page.setDefaultTimeout(12_000);
  page.on("pageerror", (error) => errors.push(error.message));
  const id = `created-${++caseNumber}`;
  const rows = [environment("existing-a"), environment("existing-b")];
  const preflights: RunSpecInput[] = [];
  const submissions: RunSpecInput[] = [];
  let held: Route | undefined;
  let created: Run | undefined;
  let listReads = 0;
  await page.route("**/api/v1/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    if (path === "/api/v1/stream")
      return route.fulfill({ contentType: "text/event-stream", body: ": fixture\n\n" });
    if (path === "/api/v1/health") return route.fulfill({ json: { ok: true } });
    if (path === "/api/v1/runs/check") {
      preflights.push(request.postDataJSON() as RunSpecInput);
      if (options.hold === "check") {
        held = route;
        return;
      }
      return route.fulfill({ json: { checks: [] } });
    }
    if (path === "/api/v1/runs" && request.method() === "POST") {
      const { spec, requestId } = request.postDataJSON() as {
        spec: RunSpecInput;
        requestId: string;
      };
      assert(requestId && spec.warm);
      submissions.push(spec);
      created = environment(id, spec);
      created.submission = {
        requestId,
        payloadDigest: contentDigest({ spec, folder: url.searchParams.get("folder") ?? "" }),
      };
      rows.unshift(created);
      if (options.hold !== "check") {
        held = route;
        return;
      }
      return route.fulfill({ status: 201, json: created });
    }
    if (path === "/api/v1/runs") {
      if (url.searchParams.get("warm") === "true") listReads++;
      return route.fulfill({ json: { runs: rows, next: null } });
    }
    if (path.startsWith("/api/v1/runs/submissions/")) {
      const requestId = path.split("/").at(-1);
      return route.fulfill({
        json: { run: rows.find((run) => run.submission?.requestId === requestId) ?? null },
      });
    }
    if (path === "/api/v1/auth") return route.fulfill({ json: { profiles: [] } });
    if (path === "/api/v1/benchmarks") return route.fulfill({ json: { benchmarks: [] } });
    if (path === "/api/v1/bench/jobs") return route.fulfill({ json: { jobs: [] } });
    if (path.startsWith("/api/v1/bench/submissions/"))
      return route.fulfill({ json: { job: null } });
    if (path === "/api/v1/folders") return route.fulfill({ json: { folders: [] } });
    const detail = /^\/api\/v1\/runs\/([^/]+)\/warm$/.exec(path);
    if (detail) return route.fulfill({ json: rows.find((run) => run.id === detail[1]) });
    unexpected.push(`${request.method()} ${path}`);
    return route.fulfill({ status: 404, json: { error: "Unexpected synthetic request" } });
  });
  await page.goto(
    `${base}/evolution?tab=environments&environment=existing-a${options.query ?? ""}`,
  );
  await page.locator(".warm-detail-card").filter({ hasText: "Fixture existing-a" }).waitFor();
  const start = async () => {
    await page.getByRole("button", { name: "New environment", exact: true }).click();
    await page.getByLabel("Name", { exact: true }).fill(`Created ${id}`);
    await page.getByLabel("Initial command", { exact: true }).fill(`echo frozen-${id}`);
    await page.getByRole("button", { name: "Create environment", exact: true }).click();
    await waitFor(() => held !== undefined);
    assert.equal(preflights.length, 1);
    if (options.hold !== "check") assert.equal(submissions.length, 1);
  };
  const release = async (failed = false) => {
    assert(held);
    const route = held;
    held = undefined;
    if (options.hold === "check")
      await route.fulfill({
        json: {
          checks: failed
            ? [{ name: "fixture", ok: false, detail: "Synthetic failed preflight" }]
            : [{ name: "fixture", ok: true, warn: true, detail: "Synthetic old warning" }],
        },
      });
    else {
      assert(created);
      await route.fulfill({ status: 201, json: created });
    }
  };
  const notice = async () => {
    const link = page.getByRole("link", { name: "Open created environment", exact: true });
    await link.waitFor();
    const destination = new URL((await link.getAttribute("href")) ?? "", base);
    assert.equal(destination.pathname, "/evolution");
    assert.equal(destination.searchParams.get("tab"), "environments");
    assert.equal(destination.searchParams.get("environment"), id);
  };
  return {
    page,
    context,
    id,
    preflights,
    submissions,
    start,
    release,
    notice,
    reads: () => listReads,
  };
}
async function select(page: Page, id: string) {
  if (
    !(await page
      .locator(".warm-page > .warm-library")
      .evaluate((node) => (node as HTMLDetailsElement).open))
  )
    await page.locator(".warm-page > .warm-library > summary").click();
  await page.getByRole("button", { name: new RegExp(`Fixture ${id} `) }).click();
  await page
    .locator(".warm-detail-card")
    .filter({ hasText: `Fixture ${id}` })
    .waitFor();
}
const selected = (page: Page) => new URL(page.url()).searchParams.get("environment");
const initial = (page: Page) => page.getByLabel("Initial command", { exact: true });
async function reopen(page: Page) {
  await page.getByRole("button", { name: "Hide form", exact: true }).click();
  await page.getByRole("button", { name: "New environment", exact: true }).click();
  await initial(page).fill("echo newer-draft");
}
async function retained(page: Page) {
  assert.equal(selected(page), "existing-a");
  assert.equal(await initial(page).inputValue(), "echo newer-draft");
  assert.equal(await initial(page).isEnabled(), true);
}

try {
  {
    const f = await fixture();
    await f.start();
    await f.page
      .getByText(/Hiding this form or switching views does not cancel creation/)
      .waitFor();
    await f.page
      .locator(".warm-form")
      .filter({ has: initial(f.page) })
      .evaluate((form) => {
        (form as HTMLFormElement).requestSubmit();
      });
    await f.release();
    await f.notice();
    await f.page.waitForURL((url) => url.searchParams.get("environment") === f.id);
    assert.equal(await initial(f.page).count(), 0);
    assert.equal(f.preflights.length, 1);
    assert.equal(f.submissions.length, 1);
    await f.page.getByRole("button", { name: "Dismiss created environment" }).click();
    assert.equal(await f.page.locator(".evolution-created").count(), 0);
    checks.push(
      "Normal completion selects the new environment, closes its form and submits once even with duplicate submit events",
    );
    await f.context.close();
  }
  {
    const f = await fixture();
    await f.start();
    await f.page.getByRole("button", { name: "Hide form", exact: true }).click();
    await select(f.page, "existing-b");
    const before = f.reads();
    await f.release();
    await f.notice();
    await waitFor(() => f.reads() > before);
    assert.equal(selected(f.page), "existing-b");
    assert.equal(await initial(f.page).count(), 0);
    checks.push(
      "A hidden form cannot replace another selected environment; completion refreshes the list and retains an explicit Run link",
    );
    await f.context.close();
  }
  {
    const f = await fixture();
    await f.start();
    await reopen(f.page);
    await f.release();
    await f.notice();
    await retained(f.page);
    checks.push("A late POST cannot close a reopened form or replace its edited command");
    await f.context.close();
  }
  {
    const f = await fixture({ hold: "check" });
    await f.start();
    await reopen(f.page);
    await f.release();
    await f.notice();
    await retained(f.page);
    assert.equal(f.submissions.length, 1);
    assert.deepEqual(f.submissions[0], f.preflights[0]);
    assert.deepEqual(f.submissions[0]?.command, ["/bin/sh", "-c", `echo frozen-${f.id}`]);
    assert.equal(await f.page.getByText("fixture: Synthetic old warning").count(), 0);
    checks.push(
      "A late successful preflight submits the original frozen spec once without writing warnings into a new form",
    );
    await f.context.close();
  }
  {
    const f = await fixture();
    await f.start();
    await select(f.page, "existing-b");
    await select(f.page, "existing-a");
    await f.release();
    await f.notice();
    assert.equal(selected(f.page), "existing-a");
    assert.equal(await initial(f.page).count(), 1);
    checks.push(
      "Selecting another environment and returning invalidates automatic navigation even when the final selection matches",
    );
    await f.context.close();
  }
  {
    const f = await fixture();
    await f.start();
    await f.page.locator('[data-workflow="scenarios"]').click();
    await f.page.locator('[data-workflow="environments"]').click();
    await f.page.getByRole("button", { name: "New environment", exact: true }).click();
    await initial(f.page).fill("echo newer-draft");
    await f.release();
    await f.notice();
    await retained(f.page);
    checks.push(
      "Leaving and returning to the tab cannot let an old component close the newly opened form",
    );
    await f.context.close();
  }
  {
    const recovery = {
      curriculum: "retained-plan",
      calibrationRequest: "03ff10d7-4d9e-4dc3-b38a-2c7ba0f71eee",
      calibrationJob: "retained-calibration",
    };
    const f = await fixture({ query: `&${new URLSearchParams(recovery)}` });
    await f.start();
    await f.page.locator('[data-workflow="scenarios"]').click();
    await f.release();
    await f.notice();
    assert.equal(new URL(f.page.url()).searchParams.get("tab"), "scenarios");
    await f.page.getByRole("link", { name: "Open created environment", exact: true }).click();
    await f.page.waitForURL((url) => url.searchParams.get("environment") === f.id);
    await f.page
      .locator(".warm-detail-card")
      .filter({ hasText: `Created ${f.id}` })
      .waitFor();
    for (const [key, value] of Object.entries(recovery))
      assert.equal(new URL(f.page.url()).searchParams.get(key), value);
    await f.page.locator('[data-workflow="scenarios"]').click();
    for (const [key, value] of Object.entries(recovery))
      assert.equal(new URL(f.page.url()).searchParams.get(key), value);
    checks.push(
      "Completion on another Evolution tab stays there; its link opens the Run and retains curriculum/calibration recovery context on return",
    );
    await f.context.close();
  }
  {
    const f = await fixture();
    await f.start();
    await f.page.locator('a[href="/runs"]').first().click();
    await f.page.waitForURL("**/runs");
    await f.release();
    await f.page
      .locator(".toast")
      .filter({ hasText: `Created ${f.id} (${f.id})` })
      .waitFor();
    assert.equal(new URL(f.page.url()).pathname, "/runs");
    await f.page.locator('a[href="/evolution"]').first().click();
    await f.page.getByRole("button", { name: new RegExp(`Created ${f.id} `) }).waitFor();
    assert.equal(await f.page.locator(".evolution-created").count(), 0);
    checks.push(
      "After leaving Evolution, completion uses the existing toast with the Run ID and the created environment remains discoverable in the list",
    );
    await f.context.close();
  }
  {
    const f = await fixture();
    await f.start();
    await f.page.locator('a[href="/runs"]').first().click();
    await f.page.waitForURL("**/runs");
    await f.page.locator('a[href="/evolution"]').first().click();
    await f.page.getByRole("button", { name: "New environment", exact: true }).click();
    await initial(f.page).fill("echo newer-draft");
    await f.release();
    await f.page
      .locator(".toast")
      .filter({ hasText: `Created ${f.id} (${f.id})` })
      .waitFor();
    assert.equal(await initial(f.page).inputValue(), "echo newer-draft");
    assert.equal(selected(f.page), null);
    assert.equal(await f.page.locator(".evolution-created").count(), 0);
    checks.push(
      "An unmounted Evolution parent cannot mutate its replacement after full-route navigation",
    );
    await f.context.close();
  }
  {
    const f = await fixture({ hold: "check" });
    await f.start();
    await reopen(f.page);
    await f.release(true);
    await f.page.locator(".toast").filter({ hasText: "Resolve the failed checks" }).waitFor();
    await retained(f.page);
    assert.equal(f.submissions.length, 0);
    assert.equal(await f.page.locator(".warm-form").getByRole("alert").count(), 0);
    checks.push(
      "Failed preflight after hiding prevents POST and leaves the new form free of stale errors",
    );
    await f.context.close();
  }
  {
    const f = await fixture({ blockedStorage: true });
    await f.start();
    await reopen(f.page);
    await f.page.setViewportSize({ width: 390, height: 844 });
    await f.release();
    await f.notice();
    await retained(f.page);
    for (const theme of ["dark", "light"]) {
      await f.page.evaluate((value) => {
        document.documentElement.dataset.theme = value;
      }, theme);
      await f.page.evaluate(() => document.querySelector(".page")?.scrollTo(0, 0));
      await f.page.screenshot({ path: join(output, `mobile-${theme}.png`), fullPage: true });
      assert(await f.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
      assert(
        await f.page
          .locator(".evolution-created")
          .evaluate((node) => node.scrollWidth <= node.clientWidth + 1),
      );
    }
    await f.page.setViewportSize({ width: 1440, height: 1000 });
    await f.page.screenshot({ path: join(output, "desktop-light.png"), fullPage: true });
    await f.page.getByRole("link", { name: "Open created environment", exact: true }).click();
    await f.page.waitForURL((url) => url.searchParams.get("environment") === f.id);
    checks.push(
      "Blocked browser storage preserves current drafts and the completion link; mobile light/dark notices fit without horizontal overflow",
    );
    await f.context.close();
  }
  assert.deepEqual(unexpected, []);
  assert.deepEqual(errors, []);
  await writeFile(
    join(output, "checks.json"),
    JSON.stringify({ checks, unexpected, errors }, null, 2),
  );
  console.log(JSON.stringify({ output, checks }, null, 2));
} catch (error) {
  for (const context of browser.contexts()) {
    const page = context.pages()[0];
    if (page && !page.isClosed()) {
      await page.screenshot({ path: join(output, "failure.png"), fullPage: true }).catch(() => {});
      await writeFile(join(output, "failure.txt"), await page.locator("body").innerText());
    }
  }
  console.error(JSON.stringify({ output, checks, unexpected, errors }, null, 2));
  throw error;
} finally {
  await browser.close();
  await server.close();
}
