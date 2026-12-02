// Explicit evaluation/registration replies in Chromium; no experiments or daemon mutations.
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BenchJobList, BenchmarkList } from "@zjunlp/orbit/contracts";
import { chromium } from "playwright-core";
import { createServer } from "vite";

const output = await mkdtemp(join(tmpdir(), "orbit-evaluation-list-"));
const checks: string[] = [],
  errors: string[] = [],
  unexpected: string[] = [];
const jobs = BenchJobList.parse({
  jobs: ["ready", "running", "verifying"].map((name) => ({
    id: `fixture-${name}`,
    spec: {
      name: `Fixture ${name} evaluation`,
      benchmark: "fixture-benchmark",
      tasks: ["one"],
      methods: [{ name: "reference", agent: "empty" }],
    },
    state: name === "running" ? "running" : "done",
    createdAt: "2026-12-02T00:00:00Z",
    endedAt: name === "running" ? null : "2026-12-02T00:01:00Z",
    summary: [
      {
        method: "reference",
        trials: 1,
        valid: name === "ready" ? 1 : 0,
        invalid: 0,
        unknown: 0,
        pending: name === "ready" ? 0 : 1,
        metrics: {},
      },
    ],
  })),
});
const registrations = BenchmarkList.parse({
  benchmarks: [
    {
      name: "fixture-benchmark",
      adapter: "harbor",
      path: "/fixture",
      createdAt: "2026-12-02T00:00:00Z",
      updatedAt: "2026-12-02T00:00:00Z",
    },
  ],
});
let failJobs = true,
  failRegistrations = true,
  holdJobs = false,
  emptyJobs = false;
let history: BenchJobList["jobs"] | null = null;
let legacy = false,
  holdHistory = false;
const historyHeld = Promise.withResolvers<void>(),
  historyRelease = Promise.withResolvers<void>(),
  historyServed = Promise.withResolvers<void>();
const held = Promise.withResolvers<void>(),
  release = Promise.withResolvers<void>();
const server = await createServer({
  root: fileURLToPath(new URL("../..", import.meta.url)),
  cacheDir: join(output, "cache"),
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
page.on("pageerror", (error) => errors.push(error.message));
await page.route("**/api/v1/**", async (route) => {
  const url = new URL(route.request().url());
  const path = url.pathname;
  if (route.request().method() !== "GET") {
    unexpected.push(`${route.request().method()} ${path}`);
    return route.fulfill({ status: 405, json: { error: "Mutations are not part of this check" } });
  }
  if (path.endsWith("/health")) return route.fulfill({ json: { ok: true } });
  if (path.endsWith("/stream"))
    return route.fulfill({ contentType: "text/event-stream", body: ": fixture\n\n" });
  if (path === "/api/v1/runs") return route.fulfill({ json: { runs: [], next: null } });
  if (path === "/api/v1/bench/jobs") {
    let reply: BenchJobList = emptyJobs
      ? { jobs: [], next: null }
      : { ...jobs, ...(legacy ? {} : { next: null }) };
    if (history) {
      const raw = url.searchParams.get("before");
      let before: { id: string; createdAt: string } | undefined;
      if (raw) {
        try {
          before = JSON.parse(raw);
        } catch {
          return route.fulfill({ status: 400, json: { error: "Invalid fixture page cursor" } });
        }
        if (!before || typeof before.id !== "string" || typeof before.createdAt !== "string")
          return route.fulfill({ status: 400, json: { error: "Invalid fixture page cursor" } });
      }
      const search = (url.searchParams.get("search") ?? "").toLowerCase();
      const matches = history.filter(
        (job) =>
          (job.spec.name ?? "").toLowerCase().includes(search) && (!before || job.id < before.id),
      );
      const limit = Number(url.searchParams.get("limit") ?? 200);
      const pageJobs = matches.slice(0, limit),
        last = pageJobs.at(-1);
      reply = {
        jobs: pageJobs,
        next: matches.length > limit && last ? { createdAt: last.createdAt, id: last.id } : null,
      };
      if (holdHistory && before) {
        historyHeld.resolve();
        await historyRelease.promise;
        await route.fulfill({ json: reply }).catch(() => {});
        historyServed.resolve();
        return;
      }
    }
    if (holdJobs) {
      held.resolve();
      await release.promise;
    }
    return failJobs
      ? route.fulfill({ status: 503, json: { error: "Explicit evaluation read failure" } })
      : route.fulfill({ json: reply });
  }
  if (path === "/api/v1/benchmarks")
    return failRegistrations
      ? route.fulfill({ status: 503, json: { error: "Explicit registration read failure" } })
      : route.fulfill({ json: registrations });
  unexpected.push(path);
  return route.fulfill({ status: 404, json: { error: "Unexpected fixture request" } });
});
const base = `http://127.0.0.1:${address.port}`;
try {
  await page.goto(`${base}/bench?q=fixture&state=done&sel=fixture-ready`);
  await page.getByRole("heading", { name: "Could not load evaluations", exact: true }).waitFor();
  assert.equal(await page.getByText("Loading evaluations…", { exact: true }).count(), 0);
  await page.getByRole("alert").filter({ hasText: "Explicit registration read failure" }).waitFor();
  failJobs = false;
  await page.getByRole("button", { name: "Retry evaluations", exact: true }).click();
  const ready = page.getByRole("link", { name: "Fixture ready evaluation", exact: true });
  await ready.waitFor();
  assert.equal(await page.locator("tbody tr").count(), 1);
  assert(
    await page
      .getByRole("checkbox", {
        name: "Select Fixture ready evaluation for comparison",
        exact: true,
      })
      .isChecked(),
  );
  await page.getByRole("button", { name: "Compare (1)", exact: true }).waitFor();
  assert(await page.getByRole("button", { name: "Retry registrations", exact: true }).isVisible());
  checks.push(
    "Initial evaluation and registration failures are separate, do not masquerade as loading or empty data, and evaluation retry preserves URL-backed filters and comparison selection",
  );
  const evaluationStatus = page.getByRole("region", {
    name: "evaluations read status",
    exact: true,
  });
  const registrationStatus = page.getByRole("region", {
    name: "registrations read status",
    exact: true,
  });
  const receivedAt = await evaluationStatus.locator("time").getAttribute("datetime");
  failRegistrations = false;
  await page.getByRole("button", { name: "Retry registrations", exact: true }).click();
  await page.getByRole("link", { name: "Benchmarks (1 registered)", exact: true }).waitFor();
  failJobs = true;
  await page.getByRole("button", { name: "Refresh evaluations", exact: true }).click();
  await evaluationStatus
    .getByRole("alert")
    .filter({ hasText: "Showing the last loaded evaluations" })
    .waitFor();
  assert.equal(await evaluationStatus.locator("time").getAttribute("datetime"), receivedAt);
  assert(await ready.isVisible());
  const registeredAt = await registrationStatus.locator("time").getAttribute("datetime");
  failRegistrations = true;
  await page.getByRole("button", { name: "Refresh registrations", exact: true }).click();
  await registrationStatus
    .getByRole("alert")
    .filter({ hasText: "Showing the last loaded registrations" })
    .waitFor();
  assert.equal(await registrationStatus.locator("time").getAttribute("datetime"), registeredAt);
  assert.equal(new URL(page.url()).searchParams.get("sel"), "fixture-ready");
  checks.push(
    "Refresh failures retain dated evaluations, registration count and selected rows, with independent retry actions",
  );
  for (const theme of ["light", "dark"]) {
    await page.setViewportSize({ width: 320, height: 900 });
    await page.evaluate((value) => {
      document.documentElement.dataset.theme = value;
    }, theme);
    await evaluationStatus.scrollIntoViewIfNeeded();
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.screenshot({ path: join(output, `recovery-${theme}.png`) });
    const table = page.getByRole("region", { name: "Evaluation results", exact: true });
    await table.focus();
    await page.keyboard.press("End");
    await page.keyboard.press("ArrowRight");
    await page.waitForFunction(
      () => (document.querySelector(".bench-home-table")?.scrollLeft ?? 0) > 0,
    );
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.screenshot({ path: join(output, `table-${theme}.png`) });
  }
  checks.push(
    "320px light/dark recovery controls wrap and the results table scrolls by keyboard within the page",
  );
  failJobs = false;
  holdJobs = true;
  await page.getByRole("button", { name: "Retry evaluations", exact: true }).click();
  await held.promise;
  assert(await evaluationStatus.getByRole("button").isDisabled());
  assert.equal(await page.locator("tbody tr").count(), 1);
  assert.equal(
    await page.getByRole("searchbox", { name: "Search evaluations" }).inputValue(),
    "fixture",
  );
  holdJobs = false;
  release.resolve();
  await evaluationStatus.getByRole("alert").waitFor({ state: "detached" });
  failRegistrations = false;
  await page.getByRole("button", { name: "Retry registrations", exact: true }).click();
  await registrationStatus.getByRole("alert").waitFor({ state: "detached" });
  await page.getByRole("searchbox", { name: "Search evaluations" }).fill("no-match");
  await page.getByRole("heading", { name: "No matching evaluations", exact: true }).waitFor();
  await page.getByRole("button", { name: "Clear evaluation filters", exact: true }).click();
  await page.waitForFunction(() => document.querySelectorAll("tbody tr").length === 3);
  assert.equal(new URL(page.url()).searchParams.get("sel"), "fixture-ready");
  assert(!new URL(page.url()).searchParams.has("q"));
  assert(!new URL(page.url()).searchParams.has("state"));
  await page
    .getByRole("combobox", { name: "Filter by evaluation state" })
    .selectOption("verifying");
  await page.getByRole("link", { name: "Fixture verifying evaluation", exact: true }).waitFor();
  assert.equal(await page.locator("tbody tr").count(), 1);
  checks.push(
    "A pending refresh retains rows and disables duplicate requests; clearing unmatched filters preserves comparison selection, and verification-in-progress filtering remains accurate",
  );
  await page.getByRole("combobox", { name: "Filter by evaluation state" }).selectOption("all");
  emptyJobs = true;
  await page.getByRole("button", { name: "Refresh evaluations", exact: true }).click();
  await page.getByRole("heading", { name: "No evaluations yet", exact: true }).waitFor();
  assert.equal(await evaluationStatus.getByRole("alert").count(), 0);
  assert.equal(await page.getByText("Loading evaluations…", { exact: true }).count(), 0);
  checks.push("An actual successful empty response is distinguished from read failures");
  emptyJobs = false;
  history = Array.from({ length: 205 }, (_, i) => {
    const original = jobs.jobs[0];
    assert(original);
    return {
      ...original,
      id: `archive-${String(i).padStart(3, "0")}`,
      spec: {
        ...original.spec,
        name: i === 0 ? "Older Évaluation 50%_" : `Archive evaluation ${i}`,
      },
    };
  }).reverse();
  await page.goto(`${base}/bench?sel=archive-000`);
  await page.getByRole("link", { name: "Archive evaluation 204", exact: true }).waitFor();
  assert.equal(await page.locator("tbody tr").count(), 50);
  await page.getByRole("searchbox", { name: "Search evaluations" }).fill("Older évaluation");
  await page.getByRole("link", { name: "Older Évaluation 50%_", exact: true }).waitFor();
  assert.equal(await page.locator("tbody tr").count(), 1);
  assert(await page.getByRole("button", { name: "Older evaluations", exact: true }).isDisabled());
  await page.getByRole("searchbox", { name: "Search evaluations" }).fill("");
  await page.getByRole("link", { name: "Archive evaluation 204", exact: true }).waitFor();
  history = history.filter((job) => job.id !== "archive-155");
  const template = history[0];
  assert(template);
  history.unshift({
    ...template,
    id: "archive-999",
    spec: { ...template.spec, name: "Newly arrived evaluation" },
  });
  await page.getByRole("button", { name: "Older evaluations", exact: true }).click();
  await page.getByRole("link", { name: "Archive evaluation 154", exact: true }).waitFor();
  assert.equal(
    JSON.parse(new URL(page.url()).searchParams.get("before") ?? "null").id,
    "archive-155",
  );
  assert.equal(await page.locator("tbody tr").count(), 50);
  await page
    .getByRole("checkbox", { name: "Select Archive evaluation 154 for comparison", exact: true })
    .check();
  await page.reload();
  await page.getByRole("link", { name: "Archive evaluation 154", exact: true }).waitFor();
  await page.getByRole("button", { name: "Compare (2)", exact: true }).waitFor();
  failJobs = true;
  await page.getByRole("button", { name: "Refresh evaluations", exact: true }).click();
  await evaluationStatus.getByRole("alert").waitFor();
  assert.equal(await page.locator("tbody tr").count(), 50);
  assert.equal(
    JSON.parse(new URL(page.url()).searchParams.get("before") ?? "null").id,
    "archive-155",
  );
  failJobs = false;
  await page.getByRole("button", { name: "Retry evaluations", exact: true }).click();
  await evaluationStatus.getByRole("alert").waitFor({ state: "detached" });
  checks.push(
    "History search reaches beyond 200 records; 50-row cursor pages survive boundary deletion, newer arrivals, reload, selection and refresh failure",
  );
  await page.getByRole("button", { name: "Latest evaluations", exact: true }).click();
  await page.getByRole("link", { name: "Newly arrived evaluation", exact: true }).waitFor();
  holdHistory = true;
  await page.getByRole("button", { name: "Older evaluations", exact: true }).click();
  await historyHeld.promise;
  holdHistory = false;
  await page.getByRole("searchbox", { name: "Search evaluations" }).fill("Older");
  await page.getByRole("link", { name: "Older Évaluation 50%_", exact: true }).waitFor();
  historyRelease.resolve();
  await historyServed.promise;
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
  assert.equal(await page.locator("tbody tr").count(), 1);
  assert(!new URL(page.url()).searchParams.has("before"));
  checks.push(
    "Changing search resets the page and aborts the older-page read; its late reply cannot replace the new search results",
  );
  for (const cursor of ["broken", "null"]) {
    await page.goto(`${base}/bench?before=${cursor}&sel=archive-000`);
    await page.getByRole("heading", { name: "Could not load evaluations", exact: true }).waitFor();
    await page.getByRole("button", { name: "Latest evaluations", exact: true }).click();
    await page.getByRole("link", { name: "Newly arrived evaluation", exact: true }).waitFor();
    assert.equal(new URL(page.url()).searchParams.get("sel"), "archive-000");
  }
  for (const theme of ["light", "dark"]) {
    await page.setViewportSize({ width: 320, height: 900 });
    await page.evaluate((value) => {
      document.documentElement.dataset.theme = value;
    }, theme);
    await page.getByRole("navigation", { name: "Evaluation pages" }).scrollIntoViewIfNeeded();
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.screenshot({ path: join(output, `history-${theme}.png`) });
  }
  history = null;
  legacy = true;
  await page.goto(
    `${base}/bench?before=${encodeURIComponent(JSON.stringify({ createdAt: "2026-12-02T00:00:00Z", id: "old" }))}`,
  );
  await page
    .getByRole("alert")
    .filter({ hasText: "This server cannot browse older evaluations" })
    .waitFor();
  await page.getByRole("button", { name: "Latest evaluations", exact: true }).click();
  await page
    .getByText(
      "This server returns recent evaluations only. Update Orbit to browse full history.",
      { exact: true },
    )
    .waitFor();
  checks.push(
    "Malformed page links recover through Latest evaluations; old-server limits are explicit and 320px light/dark page controls fit",
  );
  assert.deepEqual(errors, []);
  assert.deepEqual(unexpected, []);
  await writeFile(
    join(output, "checks.json"),
    JSON.stringify({ checks, errors, unexpected }, null, 2),
  );
  console.log(JSON.stringify({ output, checks }));
} catch (error) {
  await page.screenshot({ path: join(output, "failure.png"), fullPage: true }).catch(() => {});
  await writeFile(
    join(output, "failure.json"),
    JSON.stringify({ error: String(error), checks, errors, unexpected }, null, 2),
  );
  console.error(`Evaluation list browser failed: ${output}`);
  throw error;
} finally {
  historyRelease.resolve();
  release.resolve();
  await browser.close();
  await server.close();
}
