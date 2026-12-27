// Explicit evaluation/registration replies in Chromium; no experiments or daemon mutations.
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BenchJobList, BenchJobSummaryList, BenchmarkList } from "@zjunlp/orbit/contracts";
import { chromium } from "playwright-core";
import { createServer } from "vite";
import { conversationRun } from "../fixtures/conversation.ts";

const output = await mkdtemp(join(tmpdir(), "orbit-evaluation-list-"));
const checks: string[] = [],
  errors: string[] = [],
  unexpected: string[] = [];
const searches: string[] = [];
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
let registrationReads = 0;
let initialTag = 'W/"initial-evaluations"';
let history: BenchJobList["jobs"] | null = null;
let queued = false;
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
  if (path === "/api/v1/runs") {
    const runs = queued
      ? [1, 2, 3].map((i) => ({
          ...conversationRun(`synthetic-queue-${i}`),
          state: "queued",
          placement: i === 1 ? { mode: "manual" } : undefined,
          stopRequested: i === 3 ? "cancel" : null,
          cleanup: "pending",
          exitCode: null,
          startedAt: null,
          endedAt: null,
        }))
      : [];
    return route.fulfill({ json: { runs, next: null } });
  }
  if (path === "/api/v1/bench/jobs") {
    assert.equal(url.searchParams.get("view"), "summary");
    const typed = url.searchParams.get("search");
    if (typed) searches.push(typed);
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
        await route.fulfill({ json: BenchJobSummaryList.parse(reply) }).catch(() => {});
        historyServed.resolve();
        return;
      }
    }
    if (holdJobs) {
      held.resolve();
      await release.promise;
    }
    if (failJobs)
      return route.fulfill({ status: 503, json: { error: "Explicit evaluation read failure" } });
    const headers = initialTag ? { ETag: initialTag } : undefined;
    if (initialTag && route.request().headers()["if-none-match"] === initialTag)
      return route.fulfill({ status: 304, headers });
    return route.fulfill({ json: legacy ? reply : BenchJobSummaryList.parse(reply), headers });
  }
  if (path === "/api/v1/benchmarks") {
    registrationReads++;
    return failRegistrations
      ? route.fulfill({ status: 503, json: { error: "Explicit registration read failure" } })
      : route.fulfill({ json: registrations });
  }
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
  const first = await evaluationStatus.locator("time").getAttribute("datetime");
  const unchanged = page.waitForResponse((r) =>
    r.url().includes("/api/v1/bench/jobs?view=summary"),
  );
  await evaluationStatus.getByRole("button", { name: "Refresh evaluations" }).click();
  assert.equal((await unchanged).status(), 304);
  initialTag = "";
  await page.waitForFunction(
    (time) =>
      document
        .querySelector('[aria-label="evaluations read status"] time')
        ?.getAttribute("datetime") !== time,
    first,
  );
  assert(await ready.isVisible());
  assert(await page.getByRole("button", { name: "Compare (1)", exact: true }).isVisible());
  checks.push("An unchanged filtered page renews the receipt and preserves comparison selection");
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
    assert(
      await table.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
      "All row details fit without horizontal scrolling",
    );
    await ready.focus();
    await page.keyboard.press("x");
    assert.equal(new URL(page.url()).searchParams.has("sel"), false);
    await page.keyboard.press("x");
    assert.equal(new URL(page.url()).searchParams.get("sel"), "fixture-ready");
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.screenshot({ path: join(output, `table-${theme}.png`) });
  }
  checks.push(
    "320px light/dark recovery controls wrap and the results fit without horizontal scrolling and toggle by keyboard",
  );
  failJobs = false;
  holdJobs = true;
  const retry = evaluationStatus.getByRole("button", { name: "Retry evaluations", exact: true });
  // Observe the control at dispatch, before the network round trip can mask a late render.
  await retry.evaluate((button: HTMLButtonElement) => {
    const send = window.fetch;
    window.fetch = (input, init) => {
      if (String(input).includes("/bench/jobs?")) {
        window.fetch = send;
        button.dataset.disabledAtFetch = String(button.disabled);
      }
      return send(input, init);
    };
  });
  await retry.click();
  await held.promise;
  assert.equal(await retry.getAttribute("data-disabled-at-fetch"), "true");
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
  const welcome = page.getByRole("region", { name: "No evaluations yet" });
  await welcome.getByRole("link", { name: "New evaluation" }).waitFor();
  assert.equal(
    await welcome.getByRole("link", { name: "Check local storage" }).getAttribute("href"),
    "/settings",
  );
  failRegistrations = true;
  await page.getByRole("button", { name: "Refresh registrations" }).click();
  await welcome.getByRole("link", { name: "Check registrations" }).waitFor();
  assert.equal(await welcome.getByRole("link", { name: "New evaluation" }).count(), 0);
  failRegistrations = false;
  const saved = registrations.benchmarks.splice(0);
  await page.getByRole("button", { name: "Retry registrations" }).click();
  await welcome.getByRole("link", { name: "Add a benchmark" }).waitFor();
  assert(await welcome.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
  await page.screenshot({
    path: join(output, "first-evaluation-mobile.png"),
    animations: "disabled",
  });
  registrations.benchmarks.push(...saved);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await welcome.getByRole("link", { name: "New evaluation" }).waitFor();
  checks.push("First evaluation actions distinguish healthy, failed and empty registrations");
  registrations.benchmarks.splice(0);
  await page.getByRole("button", { name: "Refresh registrations" }).click();
  await welcome.getByRole("link", { name: "Add a benchmark" }).waitFor();
  const beforeFirst = registrationReads;
  registrations.benchmarks.push(...saved);
  emptyJobs = false;
  const refreshJobs = page.getByRole("button", { name: "Refresh evaluations", exact: true });
  await refreshJobs.click();
  await page.getByRole("link", { name: "Benchmarks (1 registered)", exact: true }).waitFor();
  assert.equal(registrationReads, beforeFirst + 1);
  const currentListTime = await evaluationStatus.locator("time").getAttribute("datetime");
  await refreshJobs.click();
  await page.waitForFunction((previous) => {
    const time = document.querySelector('[aria-label="evaluations read status"] time');
    return time && time.getAttribute("datetime") !== previous;
  }, currentListTime);
  assert.equal(registrationReads, beforeFirst + 1);
  checks.push(
    "Returning to an empty workspace or receiving the first external evaluation refreshes registrations without polling them with every list update",
  );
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
  const oldest = history.at(-1);
  assert(oldest?.summary[0]);
  oldest.metrics = [
    { name: "duration", label: "Duration", unit: "s", higherIsBetter: false, primary: true },
  ];
  oldest.summary = [
    {
      ...oldest.summary[0],
      metrics: { duration: { mean: 12, ci: [9, 15], se: null, tasks: 1, trials: 1 } },
    },
  ];
  await page.setViewportSize({ width: 1366, height: 920 });
  await page.goto(`${base}/bench?sel=archive-000`);
  await page.getByRole("link", { name: "Archive evaluation 204", exact: true }).waitFor();
  assert.equal(await page.locator("tbody tr").count(), 50);
  await page.getByText("1 outside this page", { exact: false }).waitFor();
  await page.getByRole("link", { name: "Archive evaluation 181", exact: true }).focus();
  const selectionBar = page.locator(".ev-actions");
  assert(
    await selectionBar.evaluate(
      (el) =>
        el.getBoundingClientRect().top > 0 && el.getBoundingClientRect().bottom <= innerHeight,
    ),
    "Selection actions stay reachable when scrolled into a long page",
  );
  assert(
    await page
      .locator("thead th")
      .first()
      .evaluate((el) => el.getBoundingClientRect().top >= 0),
    "Column headers remain visible while scrolling",
  );
  await page.getByRole("searchbox", { name: "Search evaluations" }).fill("Older évaluation");
  await page.getByRole("link", { name: "Older Évaluation 50%_", exact: true }).waitFor();
  assert.equal(await page.locator("tbody tr").count(), 1);
  await page.getByText("12 s", { exact: true }).waitFor();
  await page.getByText("±3", { exact: true }).waitFor();
  await page.getByText("Duration", { exact: true }).waitFor();
  assert(await page.getByRole("button", { name: "Older evaluations", exact: true }).isDisabled());
  await page.getByRole("searchbox", { name: "Search evaluations" }).fill("");
  await page.getByRole("link", { name: "Archive evaluation 204", exact: true }).waitFor();
  const older = page.getByRole("button", { name: "Older evaluations", exact: true });
  const list = page.locator(".page[data-scroll-key]");
  await older.scrollIntoViewIfNeeded();
  const latestOffset = await list.evaluate((el) => el.scrollTop);
  assert(latestOffset > 1000);
  await older.click();
  await page.getByRole("link", { name: "Archive evaluation 154", exact: true }).waitFor();
  assert.equal(await list.evaluate((el) => el.scrollTop), 0);
  await list.evaluate((el) => {
    el.scrollTop = 730;
  });
  await page.goBack();
  await page.getByRole("link", { name: "Archive evaluation 204", exact: true }).waitFor();
  const atOffset = (offset: number) =>
    document.querySelector(".page[data-scroll-key]")?.scrollTop === offset;
  await page.waitForFunction(atOffset, latestOffset);
  failJobs = true;
  await page.goForward();
  await page.getByRole("heading", { name: "Could not load evaluations", exact: true }).waitFor();
  failJobs = false;
  await page.goBack();
  await page.waitForFunction(atOffset, latestOffset);
  await page.goForward();
  await page.getByRole("link", { name: "Archive evaluation 154", exact: true }).waitFor();
  await page.waitForFunction(atOffset, 730);
  await page.goBack();
  await page.getByRole("link", { name: "Archive evaluation 204", exact: true }).waitFor();
  await page.waitForFunction(atOffset, latestOffset);
  checks.push("Back and Forward restore each evaluation page's position even after a failed read");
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
  const filteredUrl = page.url();
  await page.goBack();
  await page.getByRole("link", { name: "Newly arrived evaluation", exact: true }).waitFor();
  assert.equal(await page.getByRole("searchbox", { name: "Search evaluations" }).inputValue(), "");
  await page.goForward();
  await page.getByRole("link", { name: "Older Évaluation 50%_", exact: true }).waitFor();
  assert.equal(page.url(), filteredUrl);
  await page.getByRole("button", { name: "Compare (2)", exact: true }).waitFor();
  checks.push(
    "Changing search discards the late page. Back and Forward restore the query and comparison selection.",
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
  await ready.waitFor();
  await page
    .getByText(
      "This server returns recent evaluations only. Update Orbit to browse full history.",
      { exact: true },
    )
    .waitFor();
  checks.push(
    "Malformed page links recover through Latest evaluations; old-server limits are explicit and 320px light/dark page controls fit",
  );
  legacy = false;
  queued = true;
  const samples = [
    ["Terminal tools", "terminal-bench", "codex", "running", 47, 0, 71.7],
    ["Patch validation", "swe-bench-verified", "claude-code", "done", 0, 3, 66.7],
    ["Repository search", "swe-bench-lite", "codex", "done", 18, 0, 58.5],
    ["Spatial reasoning", "libero-spatial", "policy", "done", 0, 0, 82],
    ["Prompt ablation", "terminal-bench", "codex", "done", 0, 0, 61],
    ["Browser navigation", "miniwob", "claude-code", "done", 0, 0, 0],
    ["Patch baseline", "swe-bench-verified", "codex", "done", 0, 0, 64],
  ] as const;
  const now = Date.now();
  history = BenchJobList.parse({
    jobs: samples.map(([name, benchmark, method, state, pending, invalid, mean], i) => {
      const valid = 100 - pending - invalid;
      const start = now - 60000 * (12 + i * i * 28);
      return {
        ...template,
        id: `synthetic-job-${i}`,
        createdAt: new Date(start).toISOString(),
        endedAt: state === "running" ? null : new Date(start + 600000).toISOString(),
        state,
        spec: { ...template.spec, name, benchmark, methods: [{ name: method, agent: "empty" }] },
        summary: [
          {
            method,
            trials: 100,
            valid,
            invalid,
            pending,
            unknown: 0,
            metrics: {
              score: { mean, ci: null, se: null, tasks: valid, trials: valid },
            },
          },
        ],
      };
    }),
  }).jobs;
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(base);
  await page.getByRole("link", { name: "Patch baseline" }).waitFor();
  assert.equal(new URL(page.url()).pathname, "/bench");
  assert.equal(await page.getByRole("button", { name: /^Compare/ }).count(), 0);
  const signal = page.getByRole("link", { name: "3 invalid trials in Patch validation" });
  assert.equal(await signal.getAttribute("href"), "/bench/synthetic-job-1?result=invalid");
  assert.equal(
    await page
      .getByRole("link", { name: /1 run needs manual assignment · 1 run waiting for resources/ })
      .getAttribute("href"),
    "/resources",
  );
  assert.equal(await page.locator(".ev-signals a").count(), 2);
  const zero = page.getByRole("row").filter({ hasText: "Browser navigation" });
  assert.match(await zero.innerText(), /0\.0%/);
  assert.equal(await zero.locator(".ev-invalid").count(), 0);
  assert(
    await page
      .locator("tbody tr")
      .nth(5)
      .evaluate((el) => el.getBoundingClientRect().bottom <= innerHeight),
  );
  await page.screenshot({ path: join(output, "evaluations.png") });
  const firstRow = page.locator("tbody tr").first();
  const firstTop = await firstRow.evaluate((el) => el.getBoundingClientRect().top);
  await page.keyboard.press("j");
  await page.keyboard.press("x");
  assert.equal(
    await firstRow.evaluate((el) => el.getBoundingClientRect().top),
    firstTop,
    "Selecting a row keeps it under the pointer",
  );
  await page.keyboard.press("j");
  await page.keyboard.press("x");
  await page.getByRole("button", { name: "Compare (2)" }).waitFor();
  assert.equal(new URL(page.url()).searchParams.get("sel"), "synthetic-job-0,synthetic-job-1");
  await page.screenshot({ path: join(output, "evaluations-selected.png") });
  const original = page.url();
  const jump = page.getByRole("dialog", { name: "Quick jump" });
  const search = jump.getByRole("combobox");
  await page.keyboard.press("Control+k");
  await search.waitFor();
  assert(await search.evaluate((el) => document.activeElement === el));
  await search.fill("synthetic-queue");
  const option = jump.getByRole("option", { selected: true });
  // A stopping Run is still searchable. Equal creation times break ties by descending ID.
  assert.match(await option.innerText(), /synthetic-queue-3/);
  await page.keyboard.press("ArrowDown");
  assert.match(await option.innerText(), /synthetic-queue-2/);
  await page.keyboard.press("ArrowDown");
  assert.match(await option.innerText(), /synthetic-queue-1/);
  assert.equal(await search.getAttribute("aria-activedescendant"), await option.getAttribute("id"));
  await search.fill("unmatched fixture");
  await jump.getByText("No matches").waitFor();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await search.fill("disk");
  assert.match(await option.innerText(), /Settings/);
  await search.dispatchEvent("keydown", { key: "Enter", isComposing: true });
  assert(await jump.isVisible(), "IME input confirmation must not navigate");
  await search.fill("");
  await page.screenshot({ path: join(output, "quick-jump.png") });
  await page.keyboard.press("Escape");
  await jump.waitFor({ state: "detached" });
  assert(
    await page
      .locator("tbody tr")
      .nth(1)
      .locator(".ev-name")
      .evaluate((el) => document.activeElement === el),
  );
  await page.keyboard.press("?");
  const help = page.getByRole("dialog", { name: "Keyboard shortcuts" });
  await help.waitFor();
  await page.keyboard.press("g");
  await page.keyboard.press("r");
  await page.setViewportSize({ width: 320, height: 480 });
  assert(
    await help.evaluate(
      (el) =>
        el.scrollWidth <= el.clientWidth + 1 && el.getBoundingClientRect().bottom <= innerHeight,
    ),
  );
  await page.screenshot({ path: join(output, "help-mobile.png") });
  await page.keyboard.press("Escape");
  await help.waitFor({ state: "detached" });
  await page.getByRole("button", { name: "Quick jump", exact: true }).click();
  await search.waitFor();
  assert(
    await jump.evaluate(
      (el) =>
        el.scrollWidth <= el.clientWidth + 1 && el.getBoundingClientRect().bottom <= innerHeight,
    ),
  );
  await page.screenshot({ path: join(output, "quick-jump-mobile.png") });
  await jump.getByRole("button", { name: "Close quick jump" }).click();
  await page.setViewportSize({ width: 1440, height: 900 });
  assert.equal(page.url(), original);
  checks.push(
    "Quick jump and help isolate keyboard input, restore focus and fit a short mobile viewport",
  );
  searches.length = 0;
  await page.keyboard.press("/");
  await page.keyboard.type("Patch");
  assert.equal(new URL(page.url()).searchParams.get("q"), "Patch");
  await page.waitForFunction(() => document.querySelectorAll("tbody tr").length === 2);
  assert.deepEqual(searches, ["Patch"]);
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => document.querySelectorAll("tbody tr").length === 7);
  await page.keyboard.type("discarded");
  await page.keyboard.press("Escape");
  await page.keyboard.type("Patch");
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.querySelectorAll("tbody tr").length === 2);
  await page.waitForTimeout(300);
  assert.deepEqual(searches, ["Patch", "Patch"]);
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => document.querySelectorAll("tbody tr").length === 7);
  assert.equal(new URL(page.url()).searchParams.get("sel"), "synthetic-job-0,synthetic-job-1");
  checks.push(
    "Typing updates the URL immediately and reads only the last query. Escape discards pending reads and Enter submits once.",
  );
  await page.getByRole("button", { name: "Clear selection" }).click();
  for (const theme of ["light", "dark"]) {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator(".page").evaluate((el) => {
      el.scrollTop = 0;
    });
    await page.evaluate((value) => {
      document.documentElement.dataset.theme = value;
    }, theme);
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.screenshot({ path: join(output, `evaluations-mobile-${theme}.png`) });
  }
  checks.push(
    "Home links to affected trials and resource queue, keeps valid zero scores neutral, fits six rows at 1440px, and exposes Compare only on selection",
  );
  const sample = history[0];
  assert(sample);
  sample.spec.name = "Long evaluation name ".repeat(5).trim();
  await page.getByRole("button", { name: "Refresh evaluations", exact: true }).click();
  await page.getByRole("link", { name: sample.spec.name, exact: true }).waitFor();
  for (const width of [1024, 1280, 1680]) {
    await page.setViewportSize({ width, height: 800 });
    assert(
      await firstRow
        .locator(".ev-name")
        .evaluate(
          (el) =>
            el.scrollWidth > el.clientWidth &&
            el.getAttribute("title")?.includes(el.textContent ?? ""),
        ),
    );
    assert(await page.locator(".ev-table").evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
  }
  checks.push(
    "Long names remain available on hover while evaluation columns stay aligned at 1024–1680px",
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
