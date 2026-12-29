// Synthetic HTTP compatibility interactions; no real Agent, credentials, or jobs are run.
import assert from "node:assert/strict";
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { BenchJobMethodsList } from "@zjunlp/orbit/contracts";
import { chromium, type Route } from "playwright-core";
import { preview } from "vite";

const output = process.env.ORBIT_BROWSER_OUTPUT
  ? resolve(process.env.ORBIT_BROWSER_OUTPUT)
  : await mkdtemp(resolve(tmpdir(), "orbit-evaluation-compatibility-"));
if (process.env.ORBIT_BROWSER_OUTPUT) await mkdir(output, { recursive: true });
const browser = await chromium.launch({
  ...(process.env.ORBIT_CHROMIUM_PATH ? { executablePath: process.env.ORBIT_CHROMIUM_PATH } : {}),
  args: ["--no-sandbox"],
});
const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
const page = await context.newPage();
page.setDefaultTimeout(10000);
const errors: string[] = [];
page.on("pageerror", (error) => errors.push(error.message));
const prompts: string[] = [];
let unloads = 0;
page.on("dialog", (dialog) => {
  if (dialog.type() === "beforeunload") {
    unloads++;
    void dialog.accept();
  } else {
    prompts.push(dialog.message());
    void dialog.dismiss();
  }
});
const registration = (name: string) => ({
  name,
  adapter: "/synthetic/adapter.py",
  path: "/synthetic",
  config: {},
  env: {},
  passEnv: [],
  createdAt: "2026-11-26",
  updatedAt: "2026-11-26",
});
const capabilities = {
  methods: ["empty", "oracle", "external", "cli"],
  requires: ["mcp"],
  conditions: {},
  scoreKind: "binary",
  rescore: "evidence",
};
const source = {
  id: "synthetic-source",
  spec: {
    name: "Repeated experiment",
    benchmark: "alpha",
    tasks: ["one", "retired"],
    methods: [{ name: "copied", agent: "custom", auth: "wrong-kind" }],
    seeds: 1,
    options: {},
    lineage: {},
  },
  revisions: {},
  capabilities,
  source: null,
  resources: null,
  folder: "",
  state: "done",
  metrics: [],
  createdAt: "2026-11-26",
  endedAt: "2026-11-26",
};
let state = "blocked";
let marker = true;
let unavailable = false;
let tasksUnavailable = false;
let listings = 0;
let pauseListing: Promise<void> | undefined;
let pagedTasks = false;
let registryUnavailable = false;
let holdAlpha = false;
let held: Route | undefined;
let checks = 0;
let posts = 0;
let preflights = 0;
let sourceReads = 0;
let olderReads = 0;
const firstCheck = Promise.withResolvers<Route>();
const response = (benchmark: string) => ({
  agents: ["custom"],
  rows: [
    {
      benchmark,
      cells: {
        custom: {
          state: benchmark === "beta" ? "allowed" : state,
          reason: state === "blocked" ? "Synthetic MCP wiring is missing" : undefined,
          valid: 4,
          trials: 5,
        },
      },
    },
  ],
  ...(marker ? { checked: { benchmark, at: "2026-11-26T00:00:00Z" } } : {}),
});
await context.route("**/api/v1/**", async (route) => {
  const url = new URL(route.request().url());
  const path = url.pathname;
  if (path.endsWith("/stream"))
    return route.fulfill({ contentType: "text/event-stream", body: ": synthetic\n\n" });
  if (path.endsWith("/ledger"))
    return route.fulfill({ status: 503, json: { error: "Synthetic resources unavailable" } });
  if (path.endsWith("/bench/compatibility")) {
    checks++;
    const benchmark = url.searchParams.get("benchmark");
    assert(benchmark);
    if (holdAlpha && benchmark === "alpha") {
      held = route;
      return;
    }
    if (unavailable)
      return route.fulfill({ status: 503, json: { error: "Synthetic listing unavailable" } });
    return route.fulfill({ json: response(benchmark) });
  }
  if (path.endsWith("/bench/jobs/check") && route.request().method() === "POST") {
    preflights++;
    const spec = route.request().postDataJSON();
    assert.equal(spec.methods[0].model, "synthetic-model");
    assert.equal(spec.methods[0].name, "kept-draft");
    if (preflights === 1) {
      firstCheck.resolve(route);
      return;
    }
    assert.equal(url.searchParams.get("folder"), "edited");
    if (preflights === 2)
      return route.fulfill({ status: 503, json: { error: "Synthetic check unavailable" } });
    return route.fulfill({
      json: { benchmark: spec.benchmark, tasks: spec.tasks, revisions: {}, taskSet: "synthetic" },
    });
  }
  if (path.endsWith("/bench/jobs") && route.request().method() === "POST") {
    posts++;
    return route.fulfill({
      status: 400,
      json: { error: "Synthetic submission received; no job was created" },
    });
  }
  let json: unknown = {};
  if (path.endsWith("/benchmarks"))
    json = { benchmarks: [registration("alpha"), registration("beta")] };
  else if (path.endsWith("/tasks")) {
    listings++;
    if (pauseListing) await pauseListing;
    if (tasksUnavailable)
      return route.fulfill({ status: 503, json: { error: "Synthetic task listing failure" } });
    json = {
      tasks: pagedTasks
        ? Array.from({ length: 101 }, (_, i) => ({
            id: `task-${i}`,
            title: `Case ${i}`,
            supported: true,
            reason: null,
            tags: {},
            ...(i === 100
              ? { methodLimit: { methods: ["oracle"], reason: "Oracle trial only" } }
              : {}),
          }))
        : [{ id: "one", title: "Synthetic task", supported: true, reason: null, tags: {} }],
      metrics: [],
      capabilities,
    };
  } else if (path.endsWith("/agents")) {
    if (registryUnavailable)
      return route.fulfill({ status: 503, json: { error: "Synthetic registry unavailable" } });
    json = { agents: [{ definition: { name: "custom", auth: { kinds: ["api-key"] } } }] };
  } else if (path.endsWith("/auth"))
    json = {
      profiles: [
        { name: "good", harness: "custom", kind: "api-key" },
        { name: "wrong-kind", harness: "custom", kind: "login" },
        { name: "other", harness: "other", kind: "api-key" },
      ],
    };
  else if (path.endsWith("/bench/jobs")) {
    assert.equal(url.searchParams.get("view"), "methods");
    const before = url.searchParams.get("before");
    const cursor = { id: "newer", createdAt: source.createdAt };
    const newer = { ...source, id: "newer" };
    if (before) {
      assert.deepEqual(JSON.parse(before), cursor);
      if (++olderReads === 1)
        return route.fulfill({ status: 503, json: { error: "Synthetic history unavailable" } });
      json = BenchJobMethodsList.parse({ jobs: [newer, source], next: null });
    } else {
      const first = { jobs: [newer], next: cursor };
      // An older daemon may ignore the view and return full Jobs.
      json = sourceReads ? BenchJobMethodsList.parse(first) : first;
    }
  } else if (path.endsWith("/bench/jobs/synthetic-source")) {
    assert.equal(url.search, "?view=job");
    if (++sourceReads === 1)
      return route.fulfill({ status: 503, json: { error: "Synthetic copy unavailable" } });
    json = { job: sourceReads === 2 ? { ...source, id: "wrong-source" } : source };
  }
  await route.fulfill({ json });
});
async function waitHeld(): Promise<Route> {
  while (!held) await new Promise((resolve) => setTimeout(resolve, 10));
  return held;
}
const continueButton = () => page.getByRole("button", { name: "Continue", exact: true });
const refresh = page.getByRole("button", { name: "Refresh configuration checks", exact: true });
const checksReady = refresh.and(page.locator("button:enabled"));
async function refreshChecks() {
  await refresh.click();
  // Tasks, profiles and Agent checks settle independently. Feedback can precede the last reply.
  await checksReady.waitFor();
}
const feedback = () => page.getByRole("region", { name: /^Compatibility for/ }).first();
async function configuration() {
  await continueButton().click();
  await page
    .getByRole("combobox", { name: "Agent or baseline", exact: true })
    .selectOption("custom");
  await page.getByRole("combobox", { name: "Auth profile", exact: true }).selectOption("good");
}
const resources = page.locator('.rail a[href="/resources"]');
const warning = "Leave this page and discard unsaved evaluation changes?";
let server: Awaited<ReturnType<typeof preview>> | undefined;
try {
  let base = process.env.ORBIT_WEB_URL;
  if (!base) {
    server = await preview({
      configFile: false,
      root: fileURLToPath(new URL("../../", import.meta.url)),
      preview: { host: "127.0.0.1", port: 0 },
    });
    const address = server.httpServer.address();
    assert(address && typeof address !== "string");
    base = `http://127.0.0.1:${address.port}`;
  }
  tasksUnavailable = true;
  holdAlpha = true;
  await page.goto(`${base}/bench/new?benchmark=alpha`);
  const pendingCompatibility = await waitHeld();
  const taskRetry = page
    .getByRole("alert")
    .filter({ hasText: "Synthetic task listing failure" })
    .getByRole("button");
  await taskRetry.waitFor();
  assert.equal(await taskRetry.innerText(), "Retry");
  assert.equal(await taskRetry.isEnabled(), true);
  assert.equal(await taskRetry.getAttribute("aria-busy"), "false");
  const previousListings = listings;
  const previousChecks = checks;
  const resumeTasks = Promise.withResolvers<void>();
  pauseListing = resumeTasks.promise;
  tasksUnavailable = false;
  try {
    const pending = page.waitForRequest("**/api/v1/benchmarks/*/tasks");
    await taskRetry.click();
    await pending;
    assert.equal(await taskRetry.innerText(), "Retrying…");
    assert.equal(await taskRetry.isDisabled(), true);
    assert.equal(await taskRetry.getAttribute("aria-busy"), "true");
    await taskRetry.click({ force: true });
  } finally {
    pauseListing = undefined;
    resumeTasks.resolve();
  }
  await taskRetry.waitFor({ state: "hidden" });
  assert.equal(listings, previousListings + 1);
  assert.equal(checks, previousChecks);
  holdAlpha = false;
  await pendingCompatibility.fulfill({ json: response("alpha") });
  await configuration();
  await feedback()
    .getByText(/Cannot submit.*Synthetic MCP/)
    .waitFor();
  assert.equal(await continueButton().isDisabled(), true);
  assert.equal(
    await page
      .getByRole("combobox", { name: "Auth profile" })
      .locator("option[value=wrong-kind]")
      .count(),
    0,
  );
  const beforeEdits = checks;
  await page.getByRole("textbox", { name: "Name", exact: true }).fill("kept-draft");
  await page.getByRole("textbox", { name: "Model", exact: true }).fill("synthetic-model");
  await resources.click();
  assert.deepEqual(prompts.splice(0), [warning]);
  assert.equal(
    await page.getByRole("textbox", { name: "Name", exact: true }).inputValue(),
    "kept-draft",
  );
  assert.equal(
    await page.getByRole("textbox", { name: "Model", exact: true }).inputValue(),
    "synthetic-model",
  );
  assert.equal(checks, beforeEdits);
  await page.setViewportSize({ width: 390, height: 844 });
  await feedback().scrollIntoViewIfNeeded();
  await page.screenshot({ path: resolve(output, "narrow-blocked.png"), fullPage: true });
  assert.equal(
    await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth),
    false,
  );
  state = "allowed";
  await refresh.focus();
  await page.keyboard.press("Enter");
  await checksReady.waitFor();
  await feedback()
    .getByText(/Declared configuration checks allow/)
    .waitFor();
  assert.equal(
    await page.getByRole("textbox", { name: "Name", exact: true }).inputValue(),
    "kept-draft",
  );
  assert.equal(
    await page.getByRole("textbox", { name: "Model", exact: true }).inputValue(),
    "synthetic-model",
  );
  tasksUnavailable = true;
  await refreshChecks();
  await page
    .getByRole("alert")
    .filter({ hasText: "Could not reload environment tasks: Synthetic task listing failure" })
    .waitFor();
  await feedback()
    .getByText(/Declared configuration checks allow/)
    .waitFor();
  assert.equal(await continueButton().isDisabled(), true);
  tasksUnavailable = false;
  await refreshChecks();
  assert.equal(await continueButton().isEnabled(), true);
  assert.equal(
    await page.getByRole("textbox", { name: "Name", exact: true }).inputValue(),
    "kept-draft",
  );
  assert.equal(
    await page.getByRole("textbox", { name: "Model", exact: true }).inputValue(),
    "synthetic-model",
  );
  await continueButton().click();
  const start = page.getByRole("button", { name: "Start evaluation", exact: true });
  await start.waitFor();
  const check = page.getByRole("button", { name: "Check configuration", exact: true });
  const folder = page.getByRole("textbox", { name: "Folder", exact: true });
  const requested = page.waitForRequest("**/api/v1/bench/jobs/check");
  await check.click();
  await requested;
  const stale = await firstCheck.promise;
  await folder.fill("edited");
  await check.click();
  const failed = page.getByRole("alert").filter({ hasText: "Synthetic check unavailable" });
  await failed.waitFor();
  await stale.fulfill({ json: { tasks: ["stale", "ignored"] } }).catch(() => {});
  assert.equal(await folder.inputValue(), "edited");
  assert(await failed.isVisible());
  assert.equal(await page.getByText(/Last check passed/).count(), 0);
  await check.click();
  const passed = page.getByText(/Last check passed for 1 task/);
  await passed.waitFor();
  assert.equal(preflights, 3);
  assert.equal(posts, 0);
  tasksUnavailable = true;
  await refreshChecks();
  await passed.waitFor({ state: "hidden" });
  await page
    .getByRole("alert")
    .filter({ hasText: "Could not reload environment tasks: Synthetic task listing failure" })
    .waitFor();
  await feedback()
    .getByText(/Declared configuration checks allow/)
    .waitFor();
  assert.equal(await start.isDisabled(), true);
  tasksUnavailable = false;
  await refreshChecks();
  assert.equal(await start.isEnabled(), true);
  assert.match(await page.locator(".bench-review-methods").innerText(), /kept-draft/);
  state = "blocked";
  await refreshChecks();
  await feedback()
    .getByText(/Cannot submit.*Synthetic MCP/)
    .waitFor();
  assert.equal(await start.isDisabled(), true);
  assert.equal(posts, 0);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await feedback().scrollIntoViewIfNeeded();
  await page.screenshot({ path: resolve(output, "desktop-review-blocked.png"), fullPage: true });
  holdAlpha = true;
  held = undefined;
  await refresh.click();
  await waitHeld();
  await feedback()
    .getByText(/Checking current Agent compatibility/)
    .waitFor();
  await page.waitForFunction(() =>
    [...document.querySelectorAll("button")].some(
      (button) => button.textContent === "Start evaluation" && !button.disabled,
    ),
  );
  assert.equal(await start.isEnabled(), true);
  assert.doesNotMatch(await feedback().innerText(), /Cannot submit/);
  holdAlpha = false;
  await (await waitHeld()).fulfill({ json: response("alpha") });
  await feedback()
    .getByText(/Cannot submit.*Synthetic MCP/)
    .waitFor();
  assert.equal(await start.isDisabled(), true);
  unavailable = true;
  await refreshChecks();
  await feedback()
    .getByText(/Compatibility unavailable/)
    .waitFor();
  assert.equal(await start.isEnabled(), true);
  await start.click();
  assert.deepEqual(prompts, []);
  await page.getByRole("alert").filter({ hasText: "Synthetic submission received" }).waitFor();
  assert.equal(posts, 1);
  assert.ok(new URL(page.url()).searchParams.get("requestId"));
  unavailable = false;
  state = "unknown";
  await page.goto(`${base}/bench/new?benchmark=alpha&agent=custom`);
  await continueButton().click();
  assert.equal(
    await page.getByRole("combobox", { name: "Agent or baseline", exact: true }).inputValue(),
    "custom",
  );
  await page.getByRole("combobox", { name: "Auth profile", exact: true }).selectOption("good");
  await continueButton().click();
  await start.waitFor();
  assert.equal(posts, 1);
  await feedback()
    .getByText(/Compatibility unknown/)
    .waitFor();
  assert.equal(await start.isEnabled(), true);
  state = "needs-auth";
  await refreshChecks();
  await feedback()
    .getByText(/no compatible auth profile/)
    .waitFor();
  assert.equal(await start.isEnabled(), true);
  marker = false;
  state = "blocked";
  await refreshChecks();
  await feedback()
    .getByText(/Compatibility unknown/)
    .waitFor();
  assert.equal(await start.isEnabled(), true);
  marker = true;
  state = "allowed";
  await page.goto(`${base}/bench/new?from=synthetic-source`);
  await page.getByRole("alert").filter({ hasText: "Synthetic copy unavailable" }).waitFor();
  const retry = page.getByRole("button", { name: "Retry", exact: true });
  await retry.click();
  await page.getByRole("alert").filter({ hasText: "does not match the link" }).waitFor();
  await retry.click();
  const allSupported = page.getByRole("button", { name: "Select all supported" });
  await page.getByText("2 selected", { exact: true }).waitFor();
  await allSupported.click();
  await page.getByText("1 selected", { exact: true }).waitFor();
  assert(await allSupported.isDisabled());
  await continueButton().click();
  await feedback()
    .getByText(/does not accept login/)
    .waitFor();
  assert.equal(await continueButton().isDisabled(), true);
  await page.getByRole("combobox", { name: "Auth profile", exact: true }).selectOption("good");
  assert.equal(await continueButton().isEnabled(), true);
  await page.getByText("Import configurations", { exact: true }).first().click();
  await page
    .getByRole("textbox", { name: "Configurations JSON", exact: true })
    .fill(JSON.stringify([{ name: "imported", agent: "custom", auth: "wrong-kind" }]));
  await page.getByRole("button", { name: "Import configurations", exact: true }).click();
  await feedback()
    .getByText(/does not accept login/)
    .waitFor();
  assert.equal(await continueButton().isDisabled(), true);
  const copyFrom = page.getByRole("combobox", {
    name: "Copy configurations from an evaluation",
    exact: true,
  });
  const older = page.getByRole("button", { name: "Load older evaluations" });
  await older.waitFor();
  assert.equal(await copyFrom.locator('option[value="synthetic-source"]').count(), 0);
  await older.click();
  await page.getByRole("alert").filter({ hasText: "Synthetic history unavailable" }).waitFor();
  assert.equal(await copyFrom.locator('option[value="newer"]').count(), 1);
  const draftName = page.getByRole("textbox", { name: "Name", exact: true });
  await draftName.fill("edited-after-failure");
  await retry.click();
  await copyFrom.locator('option[value="synthetic-source"]').waitFor({ state: "attached" });
  await page.getByRole("button", { name: "Back", exact: true }).click();
  await continueButton().click();
  assert.equal(await draftName.inputValue(), "edited-after-failure");
  await copyFrom.selectOption({ label: "Repeated experiment · synthetic-source · alpha" });
  assert.equal(sourceReads, 3);
  assert.equal(olderReads, 2);
  assert.equal(await copyFrom.locator('option[value="newer"]').count(), 1);
  assert.equal(await older.count(), 0);
  assert.equal(
    await page.getByRole("textbox", { name: "Name", exact: true }).inputValue(),
    "copied",
  );
  await feedback()
    .getByText(/does not accept login/)
    .waitFor();
  await page.getByRole("combobox", { name: "Auth profile", exact: true }).selectOption("good");
  registryUnavailable = true;
  await refreshChecks();
  await feedback()
    .getByText(/Agent registry unavailable/)
    .waitFor();
  assert.equal(await continueButton().isEnabled(), true);
  assert.match(
    await page
      .getByRole("combobox", { name: "Agent or baseline", exact: true })
      .locator("option:checked")
      .innerText(),
    /not verified/,
  );
  registryUnavailable = false;
  await refreshChecks();
  await feedback()
    .getByText(/Declared configuration checks allow/)
    .waitFor();
  await page
    .getByRole("combobox", { name: "Agent or baseline", exact: true })
    .selectOption("oracle");
  assert.equal(await continueButton().isEnabled(), true);
  await page
    .getByRole("combobox", { name: "Agent or baseline", exact: true })
    .selectOption("external");
  await page
    .getByRole("textbox", { name: "Installed policy entrypoint", exact: true })
    .fill("synthetic:policy");
  await continueButton().click();
  await start.waitFor();
  registryUnavailable = true;
  const releaseListing = Promise.withResolvers<void>();
  pauseListing = releaseListing.promise;
  try {
    const pending = page.waitForRequest("**/api/v1/benchmarks/*/tasks");
    await refresh.click();
    await pending;
    await feedback()
      .getByText(/External policies/)
      .waitFor();
    assert.equal(await start.isDisabled(), true);
  } finally {
    pauseListing = undefined;
    releaseListing.resolve();
  }
  await checksReady.waitFor();
  assert.equal(await start.isEnabled(), true);
  registryUnavailable = false;
  holdAlpha = true;
  held = undefined;
  await page.goto(`${base}/bench/new?benchmark=alpha`);
  await waitHeld();
  await page
    .getByRole("combobox", { name: "Registered environment", exact: true })
    .selectOption("beta");
  await configuration();
  await feedback()
    .getByText(/Declared configuration checks allow/)
    .waitFor();
  holdAlpha = false;
  state = "blocked";
  await (await waitHeld()).fulfill({ json: response("alpha") }).catch(() => {});
  assert.equal(await continueButton().isEnabled(), true);
  assert.doesNotMatch(await feedback().innerText(), /Cannot submit/);
  await page.goto(`${base}/bench/new?from=synthetic-source&method=removed`);
  await page
    .getByRole("alert")
    .filter({ hasText: "Select a single evaluated configuration" })
    .waitFor();
  pagedTasks = true;
  await page.goto(`${base}/bench/new?benchmark=beta`);
  await page.getByRole("button", { name: "Next", exact: true }).click();
  const finalTask = page.getByRole("checkbox", { name: /task-100/ });
  assert.equal(await finalTask.isChecked(), true);
  await continueButton().click();
  assert.equal(await continueButton().isDisabled(), true);
  const types = page.getByRole("combobox", { name: "Agent or baseline", exact: true });
  await types.first().selectOption("custom");
  await page.getByRole("combobox", { name: "Auth profile", exact: true }).selectOption("good");
  await feedback()
    .getByText(/task-100.*Oracle trial only/)
    .waitFor();
  assert.equal(await continueButton().isDisabled(), true);
  await page.getByRole("button", { name: "Back", exact: true }).click();
  await finalTask.uncheck();
  await page.getByRole("button", { name: "Clear all", exact: true }).click();
  const addMatches = page.getByRole("button", { name: "Add matches" });
  assert(await addMatches.isDisabled());
  const searchTasks = page.getByRole("searchbox", { name: "Find tasks" });
  const originalWidth = (await searchTasks.boundingBox())?.width;
  await searchTasks.fill("task-99");
  assert.equal((await searchTasks.boundingBox())?.width, originalWidth);
  await page.getByText("1 matching · 1 to add", { exact: true }).waitFor();
  await page.screenshot({ path: resolve(output, "desktop-task-search.png"), fullPage: true });
  await addMatches.click();
  assert(await addMatches.isDisabled());
  await page.getByText("1 matching · 0 to add", { exact: true }).waitFor();
  await continueButton().click();
  await page.getByRole("button", { name: "Add another setup" }).click();
  await types.nth(1).selectOption("oracle");
  await continueButton().click();
  await start.waitFor();
  assert.match(
    await page.locator(".bench-trial-count").innerText(),
    /1 task × 2 setups × 1 repetition/,
  );
  assert.match(await page.locator(".bench-launch-summary").innerText(), /custom, Oracle baseline/);

  pagedTasks = false;
  capabilities.methods = ["empty", "oracle"];
  await page.goto(`${base}/bench/new?benchmark=beta`);
  await searchTasks.fill("one");
  await continueButton().click();
  const setup = page.getByRole("textbox", { name: "Name", exact: true });
  assert.equal(await setup.inputValue(), "empty");
  await setup.fill("edited name");
  await resources.click();
  assert.deepEqual(prompts.splice(0), [warning]);
  assert.equal(await setup.inputValue(), "edited name");
  await setup.fill("empty");
  await continueButton().click();
  await folder.fill("my folder");
  await resources.click();
  assert.deepEqual(prompts.splice(0), [warning]);
  assert.equal(await folder.inputValue(), "my folder");
  await folder.fill("");
  await resources.click();
  assert.deepEqual(prompts, [], "Search, automatic setup and reverted edits are clean");
  await page.getByRole("button", { name: "Retry resources" }).waitFor();
  await page.goBack();
  const task = page.getByRole("checkbox", { name: /Synthetic task/ });
  await task.uncheck();
  await page.goForward();
  await page.waitForURL(`${base}/bench/new?benchmark=beta`);
  assert.deepEqual(prompts.splice(0), [warning]);
  assert.equal(await task.isChecked(), false);
  const beforeReload = unloads;
  await page.reload();
  await task.waitFor();
  assert.equal(unloads, beforeReload + 1);
  assert(await task.isChecked());
  assert.equal(posts, 1);

  // Registration can finish in another tab or in the CLI while the launch form is open.
  const writes: string[] = [];
  page.on("request", (request) => {
    if (request.method() !== "GET") writes.push(request.url());
  });
  await page.setViewportSize({ width: 320, height: 720 });
  const list = "**/api/v1/benchmarks";
  await page.route(list, (route) => route.fulfill({ json: { benchmarks: [] } }), { times: 1 });
  await page.route("**/api/v1/benchmarks/fresh/tasks", (route) =>
    route.fulfill({
      json: {
        registration: registration("fresh"),
        capabilities: { ...capabilities, methods: ["cli", "empty"] },
        metrics: [],
        tasks: [{ id: "new", title: "New task", supported: true, reason: null, tags: {} }],
      },
    }),
  );
  await page.route(
    "**/api/v1/benchmarks/fresh/tasks",
    (route) => route.fulfill({ status: 404, json: { error: "Missing registration" } }),
    { times: 1 },
  );
  const freshCheck = "**/api/v1/bench/compatibility?benchmark=fresh";
  await page.route(
    freshCheck,
    (route) => route.fulfill({ status: 404, json: { error: "Missing compatibility" } }),
    { times: 1 },
  );
  const failedCheck = page.waitForResponse(freshCheck);
  await page.goto(`${base}/bench/new?benchmark=fresh`);
  const reload = page.getByRole("button", { name: "Refresh registrations" });
  await reload.waitFor();
  await page.route(
    list,
    (route) => route.fulfill({ status: 503, json: { error: "Registry offline" } }),
    { times: 1 },
  );
  await reload.press("Enter");
  const alert = page.getByRole("alert");
  await alert
    .filter({ hasText: "Registry offline" })
    .getByRole("button", { name: "Retry" })
    .click();
  assert.equal((await failedCheck).status(), 404);
  await alert
    .filter({ hasText: "Missing registration" })
    .getByRole("button", { name: "Retry" })
    .press("Enter");
  await page.getByText("1 selected", { exact: true }).waitFor();
  const environment = page.getByLabel("Registered environment", { exact: true });
  assert.equal(await environment.inputValue(), "fresh");
  assert.equal(await environment.locator("option:checked:disabled").count(), 0);
  await configuration();
  await feedback()
    .getByText(/Cannot submit.*Synthetic MCP/)
    .waitFor();
  assert(await continueButton().isDisabled());
  await setup.fill("kept-method");
  state = "allowed";
  await refreshChecks();
  await feedback()
    .getByText(/Declared configuration checks allow/)
    .waitFor();
  await continueButton().click();
  await folder.fill("kept-folder");
  await refreshChecks();
  assert.equal(await folder.inputValue(), "kept-folder");
  await page.getByRole("button", { name: "Back", exact: true }).click();
  assert.equal(await setup.inputValue(), "kept-method");
  assert.deepEqual(writes, []);
  assert.deepEqual(errors, []);
  console.log(
    "passed: synthetic HTTP fresh blocked despite history, selected auth kinds, unknown/error/legacy handling, method history retry and deduplication, copy recovery, import, superseded checks, special methods, refresh preservation, review blocking, late benchmark response, task pagination and restrictions, multi-setup review, unsaved edits and narrow keyboard layout",
  );
} finally {
  await browser.close();
  await server?.close();
}
