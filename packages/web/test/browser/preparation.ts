// Real Chromium with explicit preparation replies. No downloads, Docker, registration or model execution.
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  PreparationCatalog,
  PreparationGuide,
  PreparationInput,
  PreparationPreview,
  PreparationStatus,
} from "@zjunlp/orbit/contracts";
import { chromium } from "playwright-core";
import { createServer } from "vite";
import { conversationRun } from "../fixtures/conversation.ts";

const output = await mkdtemp(join(tmpdir(), "orbit-preparation-browser-"));
const checks: string[] = [],
  errors: string[] = [],
  unexpected: string[] = [];
const recipe = {
  id: "fixture",
  name: "Fixture benchmark",
  description: "Explicit preparation UI fixture",
  integrations: [
    { id: "primary", name: "Primary", preparation: "family" },
    { id: "secondary", name: "Secondary", preparation: "import" },
  ],
  guide: "https://example.invalid/guide",
  resources: [
    {
      id: "data",
      label: "Original data",
      kind: "file",
      url: "https://example.invalid/data",
      access: "authorization",
      instructions: "Complete official access before downloading.",
      revision: "pinned-fixture-revision",
    },
  ],
  fields: [
    {
      id: "image",
      label: "Simulator image",
      kind: "image",
      help: "Use the prepared native image.",
    },
  ],
  steps: ["Review original resources", "Check inputs before registration"],
  registrationNames: [],
};
const catalog = PreparationCatalog.parse({
  directory: "/tmp/fixture-resources",
  recipes: [
    recipe,
    { ...recipe, id: "another", name: "Another benchmark" },
    {
      ...recipe,
      id: "manual",
      name: "Manual fixture benchmark",
      resources: [{ ...recipe.resources[0], kind: "manual", access: "public" }],
      fields: [
        {
          id: "registration",
          label: "Prepared benchmark JSON definition",
          kind: "path",
          required: true,
          help: "Complete native setup before importing its definition.",
        },
      ],
      steps: [
        "Prepare original resources using the linked guide",
        "Validate task listing and register with Orbit",
      ],
    },
  ],
});
function status(id: string, family = "fixture", state = "needs_input"): PreparationStatus {
  const running = state === "running";
  return PreparationStatus.parse({
    run: {
      ...conversationRun(id),
      state: running ? "running" : "succeeded",
      cleanup: running ? "pending" : "done",
      endedAt: running ? null : "2026-12-02T00:01:00Z",
    },
    family,
    state,
    registrations: [],
    resources: {},
    pending: running ? [] : ["Supply a prepared simulator image"],
    input: { directory: "/tmp/restored-destination", values: { image: "restored-image" } },
  });
}
let failCatalog = false,
  failStatus = false,
  holdSubmit = false,
  holdCancel = false;
let cleanupDone = false;
let failGuide = false,
  wrongGuide = false,
  guideReads = 0;
const guideRead = Promise.withResolvers<void>(),
  releaseGuide = Promise.withResolvers<void>();
let holdGuide = false;
let submissions = 0,
  cancellations = 0;
const requests: unknown[] = [];
const createdRecords = new Map<string, PreparationStatus>();
const submitted = Promise.withResolvers<void>(),
  releaseSubmit = Promise.withResolvers<void>();
const cancelled = Promise.withResolvers<void>(),
  releaseCancel = Promise.withResolvers<void>();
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
const context = await browser.newContext({ viewport: { width: 1280, height: 960 } });
await context.grantPermissions(["clipboard-read", "clipboard-write"]);
const page = await context.newPage();
page.setDefaultTimeout(15000);
page.on("pageerror", (e) => errors.push(e.message));
await page.route("**/api/v1/**", async (route) => {
  const request = route.request(),
    path = new URL(request.url()).pathname;
  if (path === "/api/v1/stream")
    return route.fulfill({ contentType: "text/event-stream", body: ": fixture\n\n" });
  if (path.endsWith("/health")) return route.fulfill({ json: { ok: true } });
  if (path === "/api/v1/runs" && request.method() === "GET")
    return route.fulfill({ json: { runs: [], next: null } });
  if (path === "/api/v1/bench/resources" && request.method() === "GET")
    return failCatalog
      ? route.fulfill({ status: 503, json: { error: "Synthetic catalog unavailable" } })
      : route.fulfill({ json: catalog });
  if (path.startsWith("/api/v1/bench/resources/") && path.endsWith("/guide")) {
    guideReads++;
    const family = path.split("/").at(-2) as string;
    if (holdGuide) {
      guideRead.resolve();
      await releaseGuide.promise;
    }
    return failGuide
      ? route.fulfill({ status: 503, json: { error: "Synthetic guide unavailable" } })
      : route.fulfill({
          json: PreparationGuide.parse({
            family: wrongGuide ? "another" : family,
            name: "Fixture benchmark",
            sourceUrl: "https://example.invalid/docs/guide.md",
            markdown: `# Guide for ${family}\n\nRead the supported scope before preparing resources.\n\n## Setup\n\n[Related guide](other.md) · [Configuration](#config) · [Unsafe](javascript:test)\n\n![Optional figure](figure.png)\n\n\`\`\`bash\norbit bench prepare ${family} --registration-file /data/a-long-path-to-a-prepared-benchmark-definition.json\n\`\`\`\n\n| Step | Meaning |\n| --- | --- |\n| Registration | Discover tasks |\n| Calibration | Run selected controls |`,
          }),
        });
  }
  if (path.startsWith("/api/v1/bench/preparations/") && request.method() === "GET") {
    const id = path.split("/").at(-1) as string;
    if (createdRecords.has(id)) return route.fulfill({ json: createdRecords.get(id) });
    if (id.startsWith("manual-")) {
      const record = status(id, "manual");
      record.input = PreparationInput.parse({
        values: { registration: "/tmp/legacy-definition.json" },
        ...(id === "manual-conflict" ? { registrationFile: "/tmp/effective-definition.json" } : {}),
      });
      return route.fulfill({ json: record });
    }
    if (id === "missing")
      return route.fulfill({ status: 404, json: { error: "Preparation run not found: missing" } });
    if (failStatus)
      return route.fulfill({ status: 503, json: { error: "Synthetic status unavailable" } });
    if (id === "cleanup-record") {
      const record = status(id, "fixture", "cancelled");
      record.run.state = "cancelled";
      record.run.cleanup = cleanupDone ? "done" : "failed";
      return route.fulfill({ json: record });
    }
    return route.fulfill({
      json: status(
        id,
        id === "wrong-family" ? "another" : "fixture",
        id.startsWith("running") ? "running" : "needs_input",
      ),
    });
  }
  if (path.endsWith("/plan") && request.method() === "POST") {
    const body = PreparationInput.parse(request.postDataJSON());
    return route.fulfill({
      json: PreparationPreview.parse({
        family: "fixture",
        integration: body.integration ?? "primary",
        directory: body.directory,
        registrationNames: ["existing-fixture"],
        mode: body.integration === "secondary" ? "import" : "recipe",
        fields: [],
        resources: [],
        pending: ["Fixture input needed"],
        checks: ["Fixture verification"],
        actions: [],
      }),
    });
  }
  if (path.endsWith("/prepare") && request.method() === "POST") {
    submissions++;
    requests.push(request.postDataJSON());
    if (holdSubmit) {
      submitted.resolve();
      await releaseSubmit.promise;
    }
    const family = path.split("/").at(-2) as string;
    const record = status(`created-${submissions}`, family);
    record.input = PreparationInput.parse(request.postDataJSON());
    createdRecords.set(record.run.id, record);
    return route.fulfill({ json: record.run });
  }
  if (path.endsWith("/cancel") && request.method() === "POST") {
    cancellations++;
    if (holdCancel) {
      cancelled.resolve();
      await releaseCancel.promise;
    }
    return route.fulfill({ json: status("running-cancel").run });
  }
  unexpected.push(`${request.method()} ${path}`);
  return route.fulfill({ status: 404, json: { error: "Unexpected fixture request" } });
});
const base = `http://127.0.0.1:${address.port}`;
const go = async (query: string) => {
  await page.evaluate((path) => {
    history.pushState(null, "", path);
    dispatchEvent(new PopStateEvent("popstate"));
  }, `/benchmarks?mode=resources&${query}`);
};
try {
  const firstRead = page.waitForResponse((r) =>
    r.url().endsWith("/bench/preparations/wrong-family"),
  );
  await page.goto(`${base}/benchmarks?mode=resources&family=fixture&preparation=wrong-family`);
  await page.getByRole("heading", { name: "Fixture benchmark", exact: true }).waitFor();
  await (await firstRead).finished();
  assert.equal(
    await page.getByRole("button", { name: "Cancel preparation", exact: true }).count(),
    0,
    "Unverified or mismatched records must not expose cancellation",
  );
  await page.getByRole("alert").filter({ hasText: "another" }).waitFor();
  assert(
    await page.getByRole("button", { name: "Continue preparation", exact: true }).isDisabled(),
  );
  await page.getByRole("link", { name: "Open matching benchmark", exact: true }).click();
  assert.equal(new URL(page.url()).searchParams.get("family"), "another");
  checks.push(
    "Mismatched preparation identity cannot cancel or continue and offers the matching benchmark",
  );

  await go("family=fixture&preparation=missing");
  await page.getByRole("alert").filter({ hasText: "Preparation run not found" }).waitFor();
  assert.equal(
    await page.getByRole("button", { name: "Cancel preparation", exact: true }).count(),
    0,
  );
  assert.equal(submissions, 0);
  assert.equal(cancellations, 0);
  await page.getByRole("button", { name: "New preparation", exact: true }).click();
  assert.equal(new URL(page.url()).searchParams.get("preparation"), null);
  assert(
    await page
      .getByRole("button", { name: "Download, prepare and register", exact: true })
      .isEnabled(),
  );
  checks.push(
    "Missing records expose retry and a new draft without cancelling or submitting a Run",
  );

  await go("family=fixture&integration=secondary");
  const alternate = page.getByRole("combobox", { name: "Integration" });
  await alternate.waitFor();
  assert.equal(await alternate.inputValue(), "secondary");
  assert.equal(await page.getByLabel("Simulator image", { exact: false }).count(), 0);
  assert(
    await page.getByRole("button", { name: "Check setup and register", exact: true }).isDisabled(),
  );
  await page.getByRole("button", { name: "Preview preparation", exact: true }).click();
  await page.getByText("Preparation preview · secondary", { exact: true }).waitFor();
  await page.getByText("Fixture input needed", { exact: true }).waitFor();
  await page
    .getByLabel("Import an existing benchmark JSON definition", { exact: true })
    .fill("/tmp/import.json");
  assert.equal(await page.getByText("Fixture input needed", { exact: true }).count(), 0);
  assert.equal(submissions, 0);
  await go("family=fixture");
  checks.push(
    "Alternate paths preview an import only and changing the form drops the preview without a Run",
  );

  failCatalog = true;
  await page.reload();
  await page.getByRole("alert").filter({ hasText: "Synthetic catalog unavailable" }).waitFor();
  failCatalog = false;
  await page.getByRole("button", { name: "Retry benchmarks", exact: true }).click();
  await page.getByLabel("Preparation directory", { exact: true }).fill("/tmp/user-draft");
  await page.getByLabel("Simulator image", { exact: false }).fill("user-image");
  failCatalog = true;
  await page.getByRole("button", { name: "Refresh benchmarks", exact: true }).click();
  await page.getByRole("alert").filter({ hasText: "Showing the last loaded benchmarks" }).waitFor();
  assert.equal(
    await page.getByLabel("Preparation directory", { exact: true }).inputValue(),
    "/tmp/user-draft",
  );
  assert.equal(await page.locator(".preparation-read-status time").count(), 1);
  failCatalog = false;
  await page.getByRole("button", { name: "Retry benchmarks", exact: true }).click();
  await page.getByRole("alert").waitFor({ state: "detached" });
  assert.equal(
    await page.getByLabel("Simulator image", { exact: false }).inputValue(),
    "user-image",
  );
  checks.push(
    "Initial and refresh catalog failures recover with dated retained recipes and unchanged form inputs",
  );

  assert.equal(guideReads, 0, "Reading the catalog does not fetch every guide");
  failGuide = true;
  await page.getByText("Read preparation guide", { exact: true }).click();
  await page.getByRole("alert").filter({ hasText: "Synthetic guide unavailable" }).waitFor();
  assert.equal(
    await page
      .getByRole("link", { name: "View online source ↗", exact: true })
      .getAttribute("href"),
    recipe.guide,
  );
  failGuide = false;
  await page.getByRole("button", { name: "Retry guide", exact: true }).click();
  await page.getByRole("heading", { name: "Guide for fixture", exact: true }).waitFor();
  assert.equal(
    await page.getByLabel("Simulator image", { exact: false }).inputValue(),
    "user-image",
  );
  assert.equal(
    await page.getByLabel("Preparation directory", { exact: true }).inputValue(),
    "/tmp/user-draft",
  );
  assert.equal(
    await page.getByRole("link", { name: "Related guide", exact: true }).getAttribute("href"),
    "https://example.invalid/docs/other.md",
  );
  assert.equal(
    await page.getByRole("link", { name: "Configuration", exact: true }).getAttribute("href"),
    "https://example.invalid/docs/guide.md#config",
  );
  const codeBlock = page.locator(".preparation-guide .md-code-block").first();
  const codeText = await codeBlock.locator("pre").innerText();
  await codeBlock.getByRole("button", { name: "Copy code", exact: true }).click();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), codeText);
  assert(!codeText.includes("# Guide"));
  assert.equal(submissions, 0, "Copying a command never submits it");
  await page.getByRole("button", { name: "Copy guide", exact: true }).click();
  assert(
    (await page.evaluate(() => navigator.clipboard.readText())).startsWith("# Guide for fixture"),
  );
  assert.equal(await page.locator(".preparation-guide img").count(), 0);
  assert.equal(await page.getByRole("link", { name: "Unsafe", exact: true }).count(), 0);
  await page.getByText("Read preparation guide", { exact: true }).click();
  await page.getByText("Read preparation guide", { exact: true }).click();
  assert.equal(guideReads, 2, "Reopening a loaded guide reuses its content");
  for (const theme of ["light", "dark"]) {
    await page.setViewportSize({ width: 320, height: 900 });
    await page.evaluate((value) => {
      document.documentElement.dataset.theme = value;
    }, theme);
    await page.locator(".preparation-guide").scrollIntoViewIfNeeded();
    assert(
      await page
        .locator(".preparation-page")
        .evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
    );
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await codeBlock.scrollIntoViewIfNeeded();
    await codeBlock.locator("pre").focus();
    await page.keyboard.press("ArrowRight");
    await page.waitForTimeout(100);
    assert(await codeBlock.locator("pre").evaluate((el) => el.scrollLeft > 0));
    assert(await codeBlock.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
    assert(await codeBlock.getByRole("button", { name: "Copy code", exact: true }).isVisible());
    await page.screenshot({ path: join(output, `guide-mobile-${theme}.png`) });
  }
  assert.equal(submissions, 0);
  assert.equal(cancellations, 0);
  checks.push(
    "Guides load on demand, retry independently, retain drafts and resolve safe source links; code-only and whole-guide clipboard contents verified without submitting commands; code scrolls with the keyboard at 320px in both themes",
  );
  await page.setViewportSize({ width: 1280, height: 960 });
  await go("family=manual");
  wrongGuide = true;
  await page.getByText("Read preparation guide", { exact: true }).click();
  await page
    .getByRole("alert")
    .filter({ hasText: "does not match the selected benchmark" })
    .waitFor();
  assert.equal(
    await page.getByRole("heading", { name: "Guide for manual", exact: true }).count(),
    0,
  );
  wrongGuide = false;
  holdGuide = true;
  await page.getByRole("button", { name: "Retry guide", exact: true }).click();
  await guideRead.promise;
  await page.getByText("Loading preparation guide", { exact: false }).waitFor();
  await go("family=another");
  releaseGuide.resolve();
  holdGuide = false;
  await page.getByRole("heading", { name: "Another benchmark", exact: true }).waitFor();
  assert.equal(await page.locator(".preparation-guide .md").count(), 0);
  checks.push(
    "Mismatched guide identity stays hidden and a delayed read cannot replace another benchmark's guide",
  );

  await go("family=fixture&preparation=existing");
  await page.getByRole("heading", { name: "Action needed", exact: true }).waitFor();
  assert.equal(
    await page.getByLabel("Simulator image", { exact: false }).inputValue(),
    "restored-image",
  );
  await page.getByLabel("Simulator image", { exact: false }).fill("edited-image");
  failStatus = true;
  await page.getByRole("button", { name: "Refresh preparation", exact: true }).click();
  await page.getByRole("alert").filter({ hasText: "Synthetic status unavailable" }).waitFor();
  assert(await page.getByRole("heading", { name: "Action needed", exact: true }).isVisible());
  assert(
    await page.getByRole("button", { name: "Continue preparation", exact: true }).isDisabled(),
  );
  failStatus = false;
  await page.getByRole("button", { name: "Retry preparation", exact: true }).click();
  await page.getByRole("alert").waitFor({ state: "detached" });
  assert.equal(
    await page.getByLabel("Simulator image", { exact: false }).inputValue(),
    "edited-image",
  );
  assert(await page.getByRole("button", { name: "Continue preparation", exact: true }).isEnabled());
  checks.push(
    "Status retry retains the dated result and newer edits, and continuation requires a confirmed current record",
  );

  await page
    .getByRole("heading", { name: "Prepare a benchmark", exact: true })
    .scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(output, "desktop.png") });
  for (const width of [320, 390])
    for (const theme of ["light", "dark"]) {
      await page.setViewportSize({ width, height: 900 });
      await page.evaluate((value) => {
        document.documentElement.dataset.theme = value;
      }, theme);
      await page.locator(".preparation-actions").scrollIntoViewIfNeeded();
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      assert(
        await page
          .locator(".preparation-page")
          .evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
      );
      await page.screenshot({ path: join(output, `mobile-${width}-${theme}.png`) });
    }
  checks.push("Sources, inputs, status and actions fit 320/390px in both themes");

  await page.setViewportSize({ width: 1280, height: 960 });
  await page.getByRole("button", { name: "New preparation", exact: true }).click();
  await page.getByLabel("Preparation directory", { exact: true }).fill("/tmp/submitted-draft");
  holdSubmit = true;
  await page.getByRole("button", { name: "Download, prepare and register", exact: true }).click();
  await submitted.promise;
  assert(await page.getByRole("button", { name: "Starting…", exact: true }).isDisabled());
  await page.locator("form").evaluate((form) => {
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  assert.equal(submissions, 1);
  await page.getByRole("combobox", { name: "Benchmark", exact: true }).selectOption("another");
  await page.getByLabel("Preparation directory", { exact: true }).fill("/tmp/another-draft");
  const response = page.waitForResponse((r) => r.url().endsWith("/fixture/prepare"));
  releaseSubmit.resolve();
  await (await response).finished();
  await page.getByText("Preparation started:", { exact: false }).waitFor();
  assert.equal(new URL(page.url()).searchParams.get("family"), "another");
  assert.equal(new URL(page.url()).searchParams.get("preparation"), null);
  assert.equal(
    await page.getByLabel("Preparation directory", { exact: true }).inputValue(),
    "/tmp/another-draft",
  );
  assert.equal((requests[0] as { directory: string }).directory, "/tmp/submitted-draft");
  checks.push(
    "Duplicate submits are suppressed; a late accepted Run cannot attach to another benchmark or replace its draft",
  );

  await go("family=fixture&preparation=running-cancel");
  await page.getByRole("heading", { name: "Preparing resources", exact: true }).waitFor();
  holdCancel = true;
  await page.getByRole("button", { name: "Cancel preparation", exact: true }).click();
  await cancelled.promise;
  assert(await page.getByRole("button", { name: "Cancelling…", exact: true }).isDisabled());
  await page.getByRole("combobox", { name: "Benchmark", exact: true }).selectOption("another");
  const cancelledResponse = page.waitForResponse((r) => r.url().endsWith("/running-cancel/cancel"));
  releaseCancel.resolve();
  await (await cancelledResponse).finished();
  assert.equal(new URL(page.url()).searchParams.get("family"), "another");
  assert.equal(new URL(page.url()).searchParams.get("preparation"), null);
  assert.equal(cancellations, 1);
  checks.push(
    "Only a verified running preparation can be cancelled; pending cancellation stays attached to its original record",
  );

  await go("family=fixture&preparation=cleanup-record");
  await page.getByText("Cleanup is not confirmed.", { exact: false }).waitFor();
  assert(
    await page.getByRole("button", { name: "Continue preparation", exact: true }).isDisabled(),
  );
  assert.equal(
    await page.getByRole("button", { name: "Cancel preparation", exact: true }).count(),
    0,
  );
  cleanupDone = true;
  await page.getByRole("button", { name: "Refresh preparation", exact: true }).click();
  await page
    .getByText("Cleanup is not confirmed.", { exact: false })
    .waitFor({ state: "detached" });
  assert(await page.getByRole("button", { name: "Continue preparation", exact: true }).isEnabled());
  checks.push(
    "Terminal execution cannot continue preparation until cleanup is confirmed; a fresh status restores the action",
  );

  await go("family=manual");
  await page.getByText("Manual setup required", { exact: true }).waitFor();
  assert(
    await page.getByRole("button", { name: "Check setup and register", exact: true }).isEnabled(),
  );
  assert.equal(await page.getByLabel("Download proxy (optional)").count(), 0);
  assert.equal(await page.getByLabel("Token environment variable name (optional)").count(), 0);
  assert.equal(
    await page.getByLabel("Import an existing benchmark JSON definition", { exact: true }).count(),
    0,
  );
  assert.equal(
    await page.getByRole("button", { name: "Download, prepare and register", exact: true }).count(),
    0,
  );
  await page.setViewportSize({ width: 320, height: 900 });
  await page.locator(".toast").waitFor({ state: "detached" });
  await page.locator(".preparation-mode").evaluate((el) => el.scrollIntoView({ block: "center" }));
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.screenshot({ path: join(output, "manual-mobile.png") });
  checks.push(
    "Manual-only recipes explain local setup without promising downloads or offering duplicate definition fields",
  );

  await page.setViewportSize({ width: 1280, height: 960 });
  await go("family=fixture");
  await page.getByLabel("Simulator image", { exact: false }).fill("preserved-image");
  await page
    .getByLabel("I have completed the official access requirements", { exact: true })
    .check();
  await page.getByText("Registration and download settings", { exact: true }).click();
  await page.getByLabel("Download proxy (optional)").fill("http://proxy.example.org:8080");
  const definition = page.getByLabel("Import an existing benchmark JSON definition", {
    exact: true,
  });
  await definition.fill("/tmp/import.json");
  await page.getByText("Using an existing definition.", { exact: false }).waitFor();
  assert(
    await page.getByRole("button", { name: "Validate and register", exact: true }).isEnabled(),
  );
  assert(await page.getByLabel("Simulator image", { exact: false }).isDisabled());
  assert.equal(
    await page
      .getByLabel("I have completed the official access requirements", { exact: true })
      .count(),
    0,
  );
  assert.equal(await page.getByLabel("Download proxy (optional)").count(), 0);
  await definition.fill("");
  assert.equal(
    await page.getByLabel("Simulator image", { exact: false }).inputValue(),
    "preserved-image",
  );
  assert(await page.getByLabel("Simulator image", { exact: false }).isEnabled());
  assert(
    await page
      .getByLabel("I have completed the official access requirements", { exact: true })
      .isChecked(),
  );
  assert.equal(
    await page.getByLabel("Download proxy (optional)").inputValue(),
    "http://proxy.example.org:8080",
  );
  checks.push(
    "Definition import explains skipped preparation and clearing it restores the download/input draft",
  );

  await definition.fill("/tmp/import.json");
  const automaticImport = page.waitForResponse(
    (r) => r.url().endsWith("/fixture/prepare") && r.request().method() === "POST",
  );
  await page.getByRole("button", { name: "Validate and register", exact: true }).click();
  await (await automaticImport).finished();
  assert.deepEqual(requests.at(-1), {
    directory: "/tmp/fixture-resources/fixture",
    reuse: {},
    values: {},
    authorized: [],
    registrationFile: "/tmp/import.json",
  });
  checks.push(
    "Import submissions omit retained recipe inputs, authorization and download proxy settings",
  );

  await go("family=manual&preparation=manual-legacy");
  const preparedDefinition = page.getByLabel("Prepared benchmark JSON definition", {
    exact: false,
  });
  await page.waitForFunction(
    () =>
      document.querySelector<HTMLInputElement>(".preparation-settings input")?.value ===
      "/tmp/legacy-definition.json",
  );
  assert.equal(await preparedDefinition.inputValue(), "/tmp/legacy-definition.json");
  await go("family=manual&preparation=manual-conflict");
  await page.waitForFunction(
    () =>
      document.querySelector<HTMLInputElement>(".preparation-settings input")?.value ===
      "/tmp/effective-definition.json",
  );
  assert.equal(await preparedDefinition.inputValue(), "/tmp/effective-definition.json");
  await preparedDefinition.fill("/tmp/corrected-definition.json");
  const importResponse = page.waitForResponse(
    (r) => r.url().endsWith("/manual/prepare") && r.request().method() === "POST",
  );
  await page.getByRole("button", { name: "Continue preparation", exact: true }).click();
  await (await importResponse).finished();
  assert.deepEqual(requests.at(-1), {
    directory: "/tmp/fixture-resources/manual",
    reuse: {},
    values: {},
    authorized: [],
    registrationFile: "/tmp/corrected-definition.json",
  });
  checks.push(
    "Legacy definition values and conflicting old inputs restore the effective path in one editable field; submission uses only the corrected definition",
  );

  await go("family=unknown");
  await page.getByRole("alert").filter({ hasText: "Unknown benchmark" }).waitFor();
  assert.equal(await page.locator("form").count(), 0);
  assert.equal(submissions, 3);
  assert.equal(cancellations, 1);
  assert.deepEqual(unexpected, []);
  assert.deepEqual(errors, []);
  await writeFile(
    join(output, "result.json"),
    JSON.stringify(
      {
        result: "passed",
        checks,
        scope: "Explicit API/Run fixtures only",
        submissions,
        cancellations,
      },
      null,
      2,
    ),
  );
  console.log(JSON.stringify({ output, checks }));
} finally {
  releaseSubmit.resolve();
  releaseCancel.resolve();
  await context.close();
  await browser.close();
  await server.close();
}
