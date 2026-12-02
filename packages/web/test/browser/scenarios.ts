// Real Chromium with synthetic API states; no Docker or model execution.
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type ScenarioCalibration,
  ScenarioCreated,
  type ScenarioInspection,
  ScenarioPreview,
} from "@zjunlp/orbit/contracts";
import { chromium } from "playwright-core";
import { createServer } from "vite";

const output = await mkdtemp(join(tmpdir(), "orbit-scenarios-fixture-browser-"));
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
const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
page.setDefaultTimeout(15_000);
const key = "orbit.scenario-builder.v1";
const makeScenario = (name: string) => {
  const directory = `/synthetic/${name}`;
  const digest = "a".repeat(64);
  return ScenarioCreated.parse({
    name,
    directory,
    digest,
    image: "sha256:fixture",
    definition: { name, path: directory, adapter: "scenario", config: { digest } },
    files: [],
    nextSteps: [],
  });
};
const saved = (created: ScenarioCreated) => ({
  form: { name: created.name, directory: created.directory, json: "", mode: "template" },
  created,
  job: "",
});
const first = makeScenario("registration-race");
const preview = ScenarioPreview.parse({
  digest: "a".repeat(64),
  taskCount: 1,
  inputFiles: 1,
  checks: 1,
  draft: {
    version: 1,
    title: "Keyboard practice",
    image: "python:3.12-slim",
    tasks: [
      {
        id: "one",
        title: "Task one",
        instruction: "Copy the input to the output.",
        inputs: [{ path: "input.txt", content: "one" }],
        expected: [{ path: "output.txt", content: "one" }],
      },
    ],
    provenance: { kind: "authored", note: "Synthetic browser fixture" },
  },
});
let previewGate: Promise<void> | null = null;
let releasePreview = () => {};
let previewsStarted = 0;
let previewsCompleted = 0;
await page.addInitScript(
  ({ key, value }) => {
    if (!sessionStorage.getItem(key)) sessionStorage.setItem(key, JSON.stringify(value));
  },
  { key, value: saved(first) },
);
const registrations = new Map<string, ScenarioCreated["definition"]>();
const packages = new Map<string, ScenarioInspection>();
const latestCalibrations = new Map<string, ScenarioCalibration>();
let loseCreateResponse = false;
let createRequests = 0;
let inspectionRequests = 0;
let inspectionsCompleted = 0;
let inspectionGate: Promise<void> | null = null;
let releaseInspection = () => {};
const holdInspection = () => {
  inspectionGate = new Promise<void>((resolve) => {
    releaseInspection = resolve;
  });
};
const errors: string[] = [];
const unexpected: string[] = [];
const checks: string[] = [];
let listReads = 0;
let started = "";
let completed = "";
let release: () => void = () => undefined;
let held: Promise<void> | null = null;
const holdRegistration = () => {
  started = "";
  completed = "";
  held = new Promise<void>((resolve) => {
    release = resolve;
  });
};
page.on("pageerror", (error) => errors.push(error.message));
await page.route("**/api/v1/**", async (route) => {
  const url = new URL(route.request().url());
  if (url.pathname === "/api/v1/stream") {
    await route.fulfill({ contentType: "text/event-stream", body: ": fixture\n\n" });
    return;
  }
  if (url.pathname === "/api/v1/health") return route.fulfill({ json: { ok: true } });
  if (url.pathname === "/api/v1/runs") return route.fulfill({ json: { runs: [], next: null } });
  if (url.pathname === "/api/v1/bench/scenarios/inspect") {
    const { directory } = route.request().postDataJSON() as { directory: string };
    const result = structuredClone(packages.get(directory));
    inspectionRequests++;
    await inspectionGate;
    if (result) await route.fulfill({ json: result });
    else
      await route.fulfill({
        status: 400,
        json: { error: "No scenario package at this directory" },
      });
    inspectionsCompleted++;
    return;
  }
  if (url.pathname === "/api/v1/bench/scenarios/preview") {
    previewsStarted++;
    await previewGate;
    await route.fulfill({ json: preview });
    previewsCompleted++;
    return;
  }
  if (url.pathname === "/api/v1/bench/scenarios") {
    createRequests++;
    const input = route.request().postDataJSON() as { name: string; directory: string };
    const created = makeScenario(input.name);
    created.directory = input.directory;
    created.definition.path = input.directory;
    packages.set(created.directory, {
      scenario: created,
      preview: { ...preview, draft: { ...preview.draft, image: created.image } },
    });
    if (loseCreateResponse) return route.abort("failed");
    return route.fulfill({ status: 201, json: created });
  }
  if (url.pathname === "/api/v1/benchmarks") {
    if (route.request().method() === "POST") {
      const input = route.request().postDataJSON() as ScenarioCreated["definition"];
      started = input.name;
      await held;
      if (input.name === "same-name-conflict") {
        registrations.set(input.name, {
          ...input,
          path: "/synthetic/another-scenario",
          config: { digest: "b".repeat(64) },
        });
        await route.fulfill({ status: 400, json: { error: "benchmark already registered" } });
      } else {
        registrations.set(input.name, input);
        await route.fulfill({ status: 201, json: input });
      }
      completed = input.name;
      return;
    }
    listReads++;
    return route.fulfill({ json: { benchmarks: [...registrations.values()] } });
  }
  const match = /^\/api\/v1\/bench\/scenarios\/([^/]+)\/calibration$/.exec(url.pathname);
  if (match?.[1]) {
    const benchmark = decodeURIComponent(match[1]);
    const definition = registrations.get(benchmark);
    assert(definition);
    return route.fulfill({
      json: {
        benchmark,
        digest: definition.config?.digest,
        latest: latestCalibrations.get(benchmark) ?? null,
      },
    });
  }
  if (url.pathname.startsWith("/api/v1/bench/scenarios/calibrations/")) {
    const result = [...latestCalibrations.values()].find((item) =>
      url.pathname.endsWith(`/${item.job}`),
    );
    assert(result);
    return route.fulfill({ json: result });
  }
  unexpected.push(`${route.request().method()} ${url.pathname}`);
  return route.fulfill({ status: 404, json: { error: "Unexpected synthetic request" } });
});
const waitFor = async (check: () => boolean, description: string) => {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (check()) return;
    await page.waitForTimeout(50);
  }
  throw new Error(`Timed out: ${description}`);
};
const seed = async (created: ScenarioCreated) => {
  await page.evaluate(({ key, value }) => sessionStorage.setItem(key, JSON.stringify(value)), {
    key,
    value: saved(created),
  });
  await page.reload();
};
const leaveAndReturn = async () => {
  const priorReads = listReads;
  await page.locator('[data-workflow="environments"]').click();
  await page.locator('[data-workflow="scenarios"]').click();
  await waitFor(() => listReads > priorReads, "newly mounted registration lookup");
  await page.getByRole("button", { name: "Register benchmark", exact: true }).waitFor();
};
const openInspector = async () => {
  if (
    !(await page
      .locator(".scenario-inspection")
      .evaluate((element) => (element as HTMLDetailsElement).open))
  )
    await page.getByText("Check existing directory", { exact: true }).click();
};
try {
  holdRegistration();
  await page.goto(`http://127.0.0.1:${address.port}/evolution?tab=scenarios`);
  await page.getByRole("button", { name: "Register benchmark", exact: true }).click();
  await waitFor(() => started === first.name, "first registration started");
  await leaveAndReturn();
  release();
  await waitFor(() => completed === first.name, "first registration completed");
  await page.getByRole("button", { name: "Run calibration", exact: true }).waitFor();
  assert.equal(
    await page.getByRole("button", { name: "Register benchmark", exact: true }).count(),
    0,
  );
  checks.push(
    "Registration completing after tab return refreshes the current page without a duplicate submission",
  );
  const evaluationHref = await page
    .getByRole("link", { name: "Configure evaluation", exact: true })
    .getAttribute("href");
  assert(evaluationHref);
  const evaluationQuery = new URL(evaluationHref, page.url()).searchParams;
  assert.equal(evaluationQuery.get("benchmark"), first.name);
  assert.equal(evaluationQuery.get("scenarioDigest"), first.digest);
  checks.push(
    "Configure evaluation carries the registered scenario's exact name and content digest",
  );

  held = null;
  await seed(makeScenario("same-name-conflict"));
  await page.getByRole("button", { name: "Register benchmark", exact: true }).click();
  await page.getByRole("alert").filter({ hasText: "This name belongs to another setup" }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Run calibration", exact: true }).count(), 0);
  checks.push(
    "A failed registration refreshes the list while a different source and digest remain a conflict",
  );

  const third = makeScenario("new-draft-race");
  holdRegistration();
  await seed(third);
  await page.getByRole("button", { name: "Register benchmark", exact: true }).click();
  await waitFor(() => started === third.name, "third registration started");
  await leaveAndReturn();
  await page.getByRole("button", { name: "Create another scenario", exact: true }).click();
  await page.getByLabel("Benchmark name", { exact: true }).fill("fresh-user-draft");
  await page
    .getByLabel("New directory on the daemon machine", { exact: true })
    .fill("/synthetic/fresh");
  release();
  await waitFor(() => completed === third.name, "third registration completed");
  await page
    .getByLabel("Continue an existing scenario")
    .locator(`option[value="${third.name}"]`)
    .waitFor({ state: "attached" });
  assert.equal(
    await page.getByLabel("Benchmark name", { exact: true }).inputValue(),
    "fresh-user-draft",
  );
  const current = await page.evaluate(
    (key) => JSON.parse(sessionStorage.getItem(key) ?? "null"),
    key,
  );
  assert.equal(current.created, null);
  assert.equal(current.form.directory, "/synthetic/fresh");
  checks.push("Late registration updates available setups without replacing the user's new draft");
  await page.screenshot({ path: join(output, "retained-new-draft.png"), fullPage: true });

  const previewButton = page.getByRole("button", { name: "Preview tasks", exact: true });
  const previewHeading = page.getByRole("heading", {
    name: "Preview: Keyboard practice",
    exact: true,
  });
  await previewButton.focus();
  await page.keyboard.press("Enter");
  await previewHeading.waitFor();
  await page.waitForFunction(
    () => document.activeElement?.textContent === "Preview: Keyboard practice",
  );
  await page.getByRole("status").filter({ hasText: "Preview ready." }).waitFor();
  await page.keyboard.press("Tab");
  assert.equal(
    await page
      .getByRole("searchbox", { name: "Search preview tasks" })
      .evaluate((element) => document.activeElement === element),
    true,
  );
  checks.push(
    "Keyboard preview focuses its result heading and the next Tab reaches task search; completion is announced politely",
  );

  await page.locator(".scenario-settings > summary").click();
  previewGate = new Promise<void>((resolve) => {
    releasePreview = resolve;
  });
  await previewButton.focus();
  await page.keyboard.press("Enter");
  await waitFor(() => previewsStarted === 2, "second preview started");
  const environmentTab = page.locator('[data-workflow="environments"]');
  await environmentTab.focus();
  releasePreview();
  await waitFor(() => previewsCompleted === 2, "second preview completed");
  await page.getByRole("status").filter({ hasText: "Preview ready." }).waitFor();
  assert(await environmentTab.evaluate((element) => document.activeElement === element));
  checks.push("A delayed preview does not take focus after the user moves to another control");

  const createButton = page.getByRole("button", { name: "Create frozen scenario", exact: true });
  await createButton.focus();
  await page.keyboard.press("Enter");
  const createdHeading = page
    .getByRole("region", { name: "Created scenario", exact: true })
    .getByRole("heading", { name: "fresh-user-draft", exact: true });
  await createdHeading.waitFor();
  await page.waitForFunction(() => document.activeElement?.textContent === "fresh-user-draft");
  await page.getByRole("status").filter({ hasText: "Frozen scenario created." }).waitFor();
  held = null;
  await page.getByRole("button", { name: "Register benchmark", exact: true }).focus();
  await page.keyboard.press("Enter");
  await page.getByRole("status").filter({ hasText: "Scenario registered." }).waitFor();
  assert(await createdHeading.evaluate((element) => document.activeElement === element));
  checks.push(
    "Keyboard create and register focus the frozen scenario result without claiming calibration passed",
  );

  await page.getByRole("button", { name: "Create another scenario", exact: true }).click();
  previewGate = new Promise<void>((resolve) => {
    releasePreview = resolve;
  });
  await previewButton.focus();
  await page.keyboard.press("Enter");
  await waitFor(() => previewsStarted === 3, "third preview started");
  await environmentTab.click();
  await page.locator('[data-workflow="scenarios"]').click();
  const nameInput = page.getByLabel("Benchmark name", { exact: true });
  await nameInput.fill("new-context");
  releasePreview();
  await waitFor(() => previewsCompleted === 3, "third preview completed");
  assert.equal(await previewHeading.count(), 0);
  assert(await nameInput.evaluate((element) => document.activeElement === element));
  assert.equal(await page.getByRole("status").filter({ hasText: "Preview ready." }).count(), 0);
  checks.push(
    "A preview completing after tab remount neither announces an old result nor steals the new draft's focus",
  );

  await page.setViewportSize({ width: 390, height: 500 });
  previewGate = new Promise<void>((resolve) => {
    releasePreview = resolve;
  });
  await previewButton.focus();
  await page.keyboard.press("Enter");
  await waitFor(() => previewsStarted === 4, "wheel preview started");
  assert((await page.locator(".page").evaluate((element) => element.scrollTop)) > 0);
  await page.mouse.move(300, 350);
  await page.mouse.wheel(0, -4000);
  await page.waitForFunction(() => document.querySelector(".page")?.scrollTop === 0);
  await page.screenshot({ path: join(output, "wheel-reading-before-completion.png") });
  releasePreview();
  await waitFor(() => previewsCompleted === 4, "wheel preview completed");
  await page.getByRole("status").filter({ hasText: "Preview ready." }).waitFor();
  assert(!(await previewHeading.evaluate((element) => document.activeElement === element)));
  assert.equal(await page.locator(".page").evaluate((element) => element.scrollTop), 0);
  await page.screenshot({ path: join(output, "wheel-reading-after-completion.png") });
  checks.push(
    "Real wheel scrolling during a keyboard-triggered preview preserves the reading position and skips focus transfer while still announcing completion",
  );

  await page.setViewportSize({ width: 1200, height: 900 });
  await seed(makeScenario("inspection-start"));
  await page.getByRole("button", { name: "Create another scenario", exact: true }).click();
  await page.getByLabel("Benchmark name", { exact: true }).fill("response-lost");
  await page
    .getByLabel("New directory on the daemon machine", { exact: true })
    .fill("/synthetic/response-lost");
  previewGate = null;
  await previewButton.click();
  await previewHeading.waitFor();
  const createsBeforeLoss = createRequests;
  loseCreateResponse = true;
  await createButton.click();
  await page.getByRole("alert").filter({ hasText: "Failed to fetch" }).waitFor();
  assert(packages.has("/synthetic/response-lost"));
  await page.reload();
  await openInspector();
  const inspectionInput = page.getByLabel("Existing scenario directory", { exact: true });
  assert.equal(await inspectionInput.inputValue(), "/synthetic/response-lost");
  const inspect = page.getByRole("button", { name: "Inspect directory", exact: true });
  const inspected = page.getByRole("region", { name: "Inspected scenario package", exact: true });
  const usePackage = page.getByRole("button", { name: "Use this package", exact: true });
  await inspect.click();
  await inspected.waitFor();
  assert.equal(
    await page.getByRole("region", { name: "Created scenario", exact: true }).count(),
    0,
  );
  assert(!registrations.has("response-lost"));
  assert.equal(createRequests, createsBeforeLoss + 1);
  assert((await inspected.innerText()).includes("not confirmation of an earlier creation"));
  assert(!(await inspected.innerText()).includes("Copy the input to the output"));
  await usePackage.focus();
  await page.keyboard.press("Enter");
  await page.getByRole("region", { name: "Created scenario", exact: true }).waitFor();
  await page.waitForFunction(() => document.activeElement?.textContent === "response-lost");
  assert(!registrations.has("response-lost"));
  const adopted = await page.evaluate(
    (key) => JSON.parse(sessionStorage.getItem(key) ?? "null"),
    key,
  );
  assert.equal(adopted.form.mode, "import");
  assert.deepEqual(
    JSON.parse(adopted.form.json),
    packages.get("/synthetic/response-lost")?.preview.draft,
  );
  await page.reload();
  await page.getByRole("button", { name: "Register benchmark", exact: true }).click();
  await page.getByRole("button", { name: "Run calibration", exact: true }).waitFor();
  checks.push(
    "A lost Create response retains original inputs across refresh; inspection alone changes nothing and explicit keyboard adoption restores actual pinned contents before separate registration",
  );

  latestCalibrations.set("response-lost", {
    benchmark: "response-lost",
    digest: "a".repeat(64),
    job: "calibration-retained",
    phase: "done",
    passed: true,
    checks: [],
  });
  await page.reload();
  await page.getByText("Sampled calibration passed", { exact: true }).waitFor();
  await openInspector();
  await inspect.click();
  await usePackage.click();
  await page.getByText("Sampled calibration passed", { exact: true }).waitFor();
  assert.equal(
    await page
      .getByRole("link", { name: "Open calibration evidence", exact: true })
      .getAttribute("href"),
    "/bench/calibration-retained",
  );
  checks.push(
    "Adopting the same package rechecks latest calibration and retains access to its existing evidence without getting stuck in a loading state",
  );

  await page.getByRole("button", { name: "Create another scenario", exact: true }).click();
  await openInspector();
  await inspectionInput.fill("/synthetic/response-lost");
  holdInspection();
  const beforeEdit = inspectionRequests;
  await inspect.click();
  await waitFor(() => inspectionRequests > beforeEdit, "inspection before new draft edit");
  await page.getByLabel("Benchmark name", { exact: true }).fill("newer-draft");
  releaseInspection();
  await waitFor(
    () => inspectionsCompleted === inspectionRequests,
    "discarded edited-draft inspection",
  );
  assert.equal(await inspected.count(), 0);
  assert.equal(
    await page.getByLabel("Benchmark name", { exact: true }).inputValue(),
    "newer-draft",
  );
  checks.push("A pending inspection cannot offer adoption after the current setup is edited");

  holdInspection();
  const beforePath = inspectionRequests;
  await inspect.click();
  await waitFor(() => inspectionRequests > beforePath, "inspection before directory edit");
  await inspectionInput.fill("/synthetic/missing");
  releaseInspection();
  await waitFor(
    () => inspectionsCompleted === inspectionRequests,
    "discarded prior-directory inspection",
  );
  assert.equal(await inspected.count(), 0);
  inspectionGate = null;
  await inspect.click();
  await page
    .getByRole("alert")
    .filter({ hasText: "does not prove an earlier creation failed" })
    .waitFor();
  checks.push(
    "Changing the inspected directory discards its prior response; a missing package is not described as a failed creation",
  );

  await inspectionInput.fill("/synthetic/response-lost");
  holdInspection();
  const beforeLeave = inspectionRequests;
  await inspect.click();
  await waitFor(() => inspectionRequests > beforeLeave, "inspection before navigation");
  await environmentTab.click();
  await page.locator('[data-workflow="scenarios"]').click();
  await page.getByLabel("Benchmark name", { exact: true }).fill("after-remount");
  releaseInspection();
  await waitFor(
    () => inspectionsCompleted === inspectionRequests,
    "unmounted inspection completed",
  );
  assert.equal(await inspected.count(), 0);
  assert.equal(
    await page.getByLabel("Benchmark name", { exact: true }).inputValue(),
    "after-remount",
  );
  checks.push(
    "An inspection completing after navigation cannot replace or offer adoption into a remounted draft",
  );

  inspectionGate = null;
  const mixed = structuredClone(packages.get("/synthetic/response-lost"));
  assert(mixed);
  mixed.preview.digest = "b".repeat(64);
  packages.set("/synthetic/mixed", mixed);
  await openInspector();
  await inspectionInput.fill("/synthetic/mixed");
  await inspect.click();
  await page.getByRole("alert").filter({ hasText: "inconsistent package identities" }).waitFor();
  assert.equal(await usePackage.count(), 0);
  checks.push("Mixed package and preview identities are rejected before adoption");

  await page.evaluate(() => {
    const original = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key === "orbit.scenario-builder.v1")
        throw new DOMException("Storage unavailable", "QuotaExceededError");
      original.call(this, key, value);
    };
  });
  await inspectionInput.fill("/synthetic/response-lost");
  await inspect.click();
  await inspected.waitFor();
  for (const theme of ["light", "dark"]) {
    await page.evaluate((theme) => {
      document.documentElement.dataset.theme = theme;
    }, theme);
    await page.setViewportSize({ width: 390, height: 844 });
    await inspected.scrollIntoViewIfNeeded();
    assert(
      await page
        .locator(".page")
        .evaluate((element) => element.scrollWidth <= element.clientWidth + 1),
    );
    await page.screenshot({ path: join(output, `inspection-mobile-${theme}.png`), fullPage: true });
  }
  await usePackage.click();
  await page.getByRole("button", { name: "Run calibration", exact: true }).waitFor();
  await page
    .getByRole("status")
    .filter({ hasText: "This browser could not save the draft" })
    .waitFor();
  assert.equal(createRequests, createsBeforeLoss + 1);
  checks.push(
    "Inspection and explicit adoption work with storage unavailable and resume an exact existing registration; mobile light/dark layout has no internal horizontal overflow",
  );
  assert.deepEqual(errors, []);
  assert.deepEqual(unexpected, []);
  await writeFile(
    join(output, "checks.json"),
    JSON.stringify({ evidence: "synthetic API, real Chromium", checks }, null, 2),
  );
  console.log(JSON.stringify({ output, checks }, null, 2));
} catch (error) {
  await page
    .screenshot({ path: join(output, "failure.png"), fullPage: true })
    .catch(() => undefined);
  console.error(`Scenario fixture browser failed: ${output}`);
  throw error;
} finally {
  release();
  releasePreview();
  releaseInspection();
  await browser.close();
  await server.close();
}
