// Opt-in real browser and Docker checks on a private Orbit daemon; no mocked API responses.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { OrbitClient } from "../../../orbit/src/client/index.ts";
import { orbitPaths } from "../../../orbit/src/config/paths.ts";
import { isTerminal, type ScenarioCreated } from "../../../orbit/src/contracts/index.ts";
import { startDaemon } from "../../../orbit/src/daemon/server.ts";

if (process.env.ORBIT_E2E !== "1") throw new Error("Set ORBIT_E2E=1 to run real Docker checks.");
const root = await mkdtemp(join(tmpdir(), "orbit-evolution-browser-"));
const paths = orbitPaths({ ORBIT_HOME: join(root, "home") });
const output = process.env.ORBIT_BROWSER_OUTPUT ?? join(root, "browser");
await mkdir(output, { recursive: true });
const daemon = await startDaemon(paths, {
  port: 0,
  tickMs: 100,
  self: [process.execPath, fileURLToPath(new URL("../../../orbit/src/bin.ts", import.meta.url))],
});
const client = new OrbitClient({ url: daemon.url, token: daemon.token, pid: process.pid });
const checks: string[] = [];
const errors: string[] = [];
const cleanupErrors: unknown[] = [];
let releaseWarmCreation = () => {};
let releaseScenarioCreation = () => {};
const browser = await chromium.launch({
  ...(process.env.ORBIT_CHROMIUM_PATH ? { executablePath: process.env.ORBIT_CHROMIUM_PATH } : {}),
  args: ["--no-sandbox"],
});
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
page.setDefaultTimeout(20000);
page.on("pageerror", (error) => errors.push(error.message));
const waitUntil = async (predicate: () => Promise<boolean>, label: string, seconds = 90) => {
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`Timed out: ${label}`);
};
try {
  const doctor = await client.doctor();
  assert(
    doctor.checks.some((check) => /docker/i.test(check.name) && check.ok),
    "Docker must pass doctor",
  );
  const login = await client.loginCode();
  await page.goto(
    `${daemon.url}/login?code=${encodeURIComponent(login.code)}&next=${encodeURIComponent("/evolution?tab=environments")}`,
  );
  await page.getByRole("button", { name: "New environment", exact: true }).click();
  await page.getByLabel("Name", { exact: true }).fill("Browser reuse check");
  await page.getByLabel("Docker image", { exact: true }).fill("alpine:latest");
  await page
    .getByLabel("Initial command", { exact: true })
    .fill("printf 'first' > /workspace/marker");
  await page.getByLabel("Environment lifetime (minutes)").fill("5");
  await page.getByLabel("Close after idle (minutes)").fill("2");
  await page.getByRole("button", { name: "Create environment", exact: true }).click();
  await page.waitForURL(/environment=/);
  const id = new URL(page.url()).searchParams.get("environment");
  assert(id);
  await waitUntil(
    async () => (await client.warm(id)).warm?.steps[0]?.state === "succeeded",
    "initial warm command",
  );
  const first = await client.warm(id);
  assert(first.containerId);
  assert(first.submission);
  assert.equal((await client.runSubmission(first.submission.requestId)).run?.id, id);
  await waitUntil(
    () =>
      page.locator(".warm-creation-details").evaluate((element) => !element.hasAttribute("open")),
    "confirmed selected environment receipt is compact",
  );
  await page
    .getByLabel("Command", { exact: true })
    .fill('cat /workspace/marker > "$ORBIT_OUTPUT/observed.txt"');
  await page.reload();
  assert.match(await page.getByLabel("Command", { exact: true }).inputValue(), /observed/);
  await page.getByLabel("Label", { exact: true }).fill("Candidate two");
  await page.getByRole("button", { name: "Run command in this container" }).click();
  await waitUntil(
    async () => (await client.warm(id)).warm?.steps[1]?.state === "succeeded",
    "reused warm command",
  );
  const reused = await client.warm(id);
  assert.equal(reused.containerId, first.containerId);
  assert.equal(
    await readFile(join(paths.runs, id, "orbit/output/warm/0001/output/observed.txt"), "utf8"),
    "first",
  );
  checks.push(
    "Warm environment creation, draft refresh and second command reuse the same real container",
  );
  await page.locator('.evolution-sections a[data-workflow="scenarios"]').click();
  await page.locator('.evolution-sections a[data-workflow="environments"]').click();
  assert.equal(new URL(page.url()).searchParams.get("environment"), id);
  await page.getByLabel("Command", { exact: true }).waitFor();
  checks.push("Switching workflows retains the selected environment and its command draft");
  await page.getByLabel("Label", { exact: true }).fill("Long log failure");
  await page
    .getByLabel("Command", { exact: true })
    .fill(
      "printf 'LOG_BEGIN\\n'; head -c 80000 /dev/zero | tr '\\000' x; printf '\\nFINAL_FAILURE_DETAIL\\n'; exit 7",
    );
  await page.getByRole("button", { name: "Run command in this container" }).click();
  await waitUntil(
    async () => (await client.warm(id)).warm?.steps[2]?.state === "failed",
    "long warm command fails while the reusable container stays alive",
  );
  const failedStep = page.locator(".warm-step").filter({ hasText: "Long log failure" });
  await failedStep.getByRole("button", { name: "Show step log", exact: true }).click();
  const logRegion = page.getByRole("region", { name: "Log for Long log failure", exact: true });
  const logText = logRegion.getByLabel("Step log output", { exact: true });
  await waitUntil(
    async () => (await logText.textContent())?.includes("FINAL_FAILURE_DETAIL") === true,
    "default warm log tail contains the real failure detail",
  );
  await logRegion.getByRole("button", { name: "Beginning", exact: true }).click();
  await waitUntil(
    async () => (await logText.textContent())?.includes("LOG_BEGIN") === true,
    "warm log beginning",
  );
  assert.equal((await logText.textContent())?.includes("FINAL_FAILURE_DETAIL"), false);
  await logRegion.getByRole("button", { name: "Next", exact: true }).click();
  await waitUntil(
    async () => (await logText.textContent())?.includes("FINAL_FAILURE_DETAIL") === true,
    "next warm log window reaches the final error",
  );
  const afterFailure = await client.warm(id);
  assert.equal(afterFailure.containerId, first.containerId);
  assert.equal(afterFailure.state, "running");
  checks.push(
    "A long failed command is directly diagnosable through latest, beginning and next log windows while its real container remains reusable",
  );
  await page.locator(".page").evaluate((element) => {
    element.scrollTop = 0;
  });
  await page.screenshot({ path: join(output, "environment.png"), fullPage: true });
  await page.getByRole("button", { name: "Close after current command" }).click();
  await waitUntil(async () => (await client.get(id)).cleanup === "done", "warm cleanup");
  assert.equal((await client.get(id)).lease?.state, "released");
  checks.push("Closing the environment confirms cleanup before releasing its lease");

  await page.getByRole("button", { name: "New environment", exact: true }).click();
  await page.getByLabel("Name", { exact: true }).fill("Lost response recovery check");
  let delayedRun = "";
  let creationPosts = 0;
  let creationResponseLost = false;
  const warmResponseHeld = new Promise<void>((resolve) => {
    releaseWarmCreation = resolve;
  });
  await page.route("**/api/v1/runs", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    creationPosts++;
    const response = await route.fetch();
    assert(response.ok(), "The real daemon must accept the warm environment");
    const accepted = (await response.json()) as { id: string };
    assert(accepted.id);
    delayedRun = accepted.id;
    await warmResponseHeld;
    await route.abort("failed");
    creationResponseLost = true;
  });
  await page.getByRole("button", { name: "Create environment", exact: true }).click();
  await waitUntil(async () => Boolean(delayedRun), "held real environment creation");
  await page.locator('.evolution-sections a[data-workflow="scenarios"]').click();
  releaseWarmCreation();
  await waitUntil(async () => creationResponseLost, "lost creation response");
  assert.equal(new URL(page.url()).searchParams.get("tab"), "scenarios");
  assert.equal(new URL(page.url()).searchParams.get("environment"), id);
  const recoveryRequest = new URL(page.url()).searchParams.get("warmRequest");
  assert(recoveryRequest);
  const receipt = await client.runSubmission(recoveryRequest);
  assert.equal(receipt.run?.id, delayedRun);
  await page.locator('.evolution-sections a[data-workflow="environments"]').click();
  const recovery = page.getByRole("region", { name: "Environment request recovery" });
  const recoveredEnvironment = recovery.getByRole("link", {
    name: "Open environment",
    exact: true,
  });
  await recoveredEnvironment.waitFor();
  assert.equal(new URL(page.url()).searchParams.get("environment"), id);
  await page.reload();
  await recoveredEnvironment.waitFor();
  assert.equal(new URL(page.url()).searchParams.get("environment"), id);
  const recoveredHref = await recoveredEnvironment.getAttribute("href");
  assert(recoveredHref);
  assert.equal(new URL(recoveredHref, daemon.url).searchParams.get("environment"), delayedRun);
  await recoveredEnvironment.click();
  await page.unroute("**/api/v1/runs");
  assert.equal(new URL(page.url()).searchParams.get("environment"), delayedRun);
  assert.equal((await client.list({ limit: 1000 })).length, 2);
  assert.equal(creationPosts, 1);
  await waitUntil(
    async () => (await client.warm(delayedRun)).warm?.steps[0]?.state === "succeeded",
    "delayed environment initial command",
  );
  await page.getByRole("button", { name: "Close after current command" }).click();
  await waitUntil(
    async () => (await client.get(delayedRun)).cleanup === "done",
    "delayed warm cleanup",
  );
  assert.equal((await client.get(delayedRun)).lease?.state, "released");
  checks.push(
    "A lost real creation response survives workflow changes and refresh, recovers the same Run without another POST, and cleans up after explicit opening",
  );

  await page.goto(`${daemon.url}/evolution?tab=scenarios`);
  await page.getByLabel("Tasks", { exact: true }).fill("1");
  await page.getByLabel("Records per task").fill("5");
  await page.getByLabel("Benchmark name").fill("browser-scenario");
  await page.getByLabel("New directory on the daemon machine").fill(join(root, "scenario"));
  await page.reload();
  assert.equal(await page.getByLabel("Benchmark name").inputValue(), "browser-scenario");
  await page.getByRole("button", { name: "Preview tasks", exact: true }).click();
  await page.getByRole("region", { name: "Scenario preview" }).waitFor();
  let publishedScenario: ScenarioCreated | null = null;
  let scenarioPosts = 0;
  let scenarioResponseLost = false;
  const responseHeld = new Promise<void>((resolve) => {
    releaseScenarioCreation = resolve;
  });
  await page.route("**/api/v1/bench/scenarios", async (route) => {
    scenarioPosts++;
    const response = await route.fetch();
    assert(response.ok(), "The real daemon must publish the scenario package");
    publishedScenario = (await response.json()) as ScenarioCreated;
    await responseHeld;
    await route.abort("failed");
    scenarioResponseLost = true;
  });
  await page.getByRole("button", { name: "Create frozen scenario", exact: true }).click();
  await waitUntil(async () => Boolean(publishedScenario), "held real scenario creation");
  const packageFiles = ["benchmark.json", "scenario.json", "runtime.py", "README.md"];
  const originalFiles = await Promise.all(
    packageFiles.map((file) => readFile(join(root, "scenario", file))),
  );
  await page.locator('.evolution-sections a[data-workflow="environments"]').click();
  releaseScenarioCreation();
  await waitUntil(async () => scenarioResponseLost, "lost real scenario creation response");
  await page.unroute("**/api/v1/bench/scenarios");
  await page.locator('.evolution-sections a[data-workflow="scenarios"]').click();
  await page.reload();
  assert.equal(
    await page.getByRole("button", { name: "Register benchmark", exact: true }).count(),
    0,
  );
  await page.locator("summary").filter({ hasText: "Check existing directory" }).click();
  await page
    .getByLabel("Existing scenario directory", { exact: true })
    .fill(join(root, "scenario"));
  await page.getByRole("button", { name: "Inspect directory", exact: true }).click();
  const inspection = page.getByRole("region", { name: "Inspected scenario package", exact: true });
  await inspection.waitFor();
  const packageResult = await client.scenarioInspect({ directory: join(root, "scenario") });
  assert(publishedScenario);
  assert.equal(packageResult.scenario.digest, (publishedScenario as ScenarioCreated).digest);
  assert.equal(packageResult.scenario.name, "browser-scenario");
  assert.equal((await client.benchmarks()).length, 0);
  assert.equal((await client.benchJobs()).length, 0);
  await page.screenshot({ path: join(output, "scenario-recovery.png"), fullPage: true });
  await inspection.getByRole("button", { name: "Use this package", exact: true }).click();
  assert.equal((await client.benchmarks()).length, 0);
  assert.equal(scenarioPosts, 1);
  assert.deepEqual(
    await Promise.all(packageFiles.map((file) => readFile(join(root, "scenario", file)))),
    originalFiles,
  );
  await page.getByRole("button", { name: "Register benchmark", exact: true }).click();
  checks.push(
    "A published scenario with a lost creation response is recovered after refresh through read-only inspection and explicit adoption, without changing its files or creating another package",
  );
  await page.getByRole("button", { name: "Run calibration", exact: true }).click();
  await waitUntil(
    async () =>
      (await page
        .getByRole("heading", { name: "Sampled calibration passed", exact: true })
        .count()) > 0,
    "real scenario calibration",
    180,
  );
  checks.push(
    "Scenario draft survives refresh; preview, immutable create, registration and real control calibration succeed",
  );
  await page.evaluate(() => sessionStorage.clear());
  await page.reload();
  await page.getByLabel("Continue an existing scenario").selectOption("browser-scenario");
  await page.getByRole("heading", { name: "Sampled calibration passed", exact: true }).waitFor();
  checks.push(
    "A registered scenario and its calibration can be reopened without a saved browser draft",
  );
  await page.locator(".page").evaluate((element) => {
    element.scrollTop = 0;
  });
  await page.screenshot({ path: join(output, "scenario.png"), fullPage: true });
  await page.getByRole("link", { name: "Configure evaluation", exact: true }).click();
  assert.equal(new URL(page.url()).searchParams.get("benchmark"), "browser-scenario");
  const reviewedScenario = await client.benchInfo("browser-scenario");
  assert.equal(
    new URL(page.url()).searchParams.get("scenarioDigest"),
    reviewedScenario.registration?.config.digest,
  );
  await page.getByRole("region", { name: "Selected scenario version", exact: true }).waitFor();
  assert.equal(await page.getByLabel("Registered environment", { exact: true }).isDisabled(), true);
  checks.push(
    "Scenario evaluation preserves the created version and locks its reviewed environment",
  );

  await page.goto(`${daemon.url}/evolution?tab=order`);
  await page.getByRole("heading", { name: "Benchmark order", exact: true }).waitFor();
  await page.getByRole("button", { name: "Set up orders", exact: true }).click();
  await page.getByRole("button", { name: "Move stage a later in a-then-b" }).click();
  await page.screenshot({ path: join(output, "order.png"), fullPage: true });
  checks.push(
    "Benchmark-order setup opens with real API data and supports reordering; no RSI experiment is claimed",
  );
  await page.setViewportSize({ width: 390, height: 844 });
  for (const tab of ["environments", "scenarios", "order"]) {
    await page.goto(`${daemon.url}/evolution?tab=${tab}`);
    await page.locator(".evolution-sections").waitFor();
    const overflow = await page.evaluate(() => {
      const content = document.querySelector(".page");
      return (
        document.documentElement.scrollWidth > window.innerWidth + 2 ||
        Boolean(content && content.scrollWidth > content.clientWidth + 2)
      );
    });
    assert.equal(overflow, false, `mobile page overflow: ${tab}`);
    await page.screenshot({ path: join(output, `${tab}-mobile.png`), fullPage: true });
  }
  checks.push("All three Evolution views fit a 390px mobile viewport");
  assert.deepEqual(errors, []);
} catch (error) {
  await page
    .screenshot({ path: join(output, "failure.png"), fullPage: true })
    .catch(() => undefined);
  await writeFile(
    join(output, "result.json"),
    JSON.stringify({ checks, errors, failure: String(error) }, null, 2),
  );
  process.stderr.write(`Browser check artifacts: ${output}\n`);
  throw error;
} finally {
  releaseWarmCreation();
  releaseScenarioCreation();
  const attemptCleanup = async (action: () => Promise<unknown>) => {
    try {
      await action();
    } catch (error) {
      cleanupErrors.push(error);
    }
  };
  try {
    await attemptCleanup(() => browser.close());
    for (const job of await client.benchJobs()) {
      if (job.state === "running") await attemptCleanup(() => client.benchCancel(job.id));
    }
    for (const run of await client.list({ limit: 1000 })) {
      if (!isTerminal(run.state)) await attemptCleanup(() => client.cancel(run.id));
      await attemptCleanup(() =>
        waitUntil(
          async () => {
            const current = await client.get(run.id);
            return (
              isTerminal(current.state) &&
              current.cleanup === "done" &&
              (!current.lease || current.lease.state === "released")
            );
          },
          `confirmed cleanup and lease release ${run.id}`,
          30,
        ),
      );
    }
  } finally {
    await attemptCleanup(() => daemon.stop());
  }
  if (cleanupErrors.length) {
    await writeFile(
      join(output, "result.json"),
      JSON.stringify(
        {
          checks,
          errors,
          cleanupErrors: cleanupErrors.map(String),
        },
        null,
        2,
      ),
    );
  }
}
if (cleanupErrors.length)
  throw new AggregateError(cleanupErrors, "Private browser check resource cleanup failed");
await writeFile(join(output, "result.json"), JSON.stringify({ checks, errors }, null, 2));
process.stdout.write(`${JSON.stringify({ result: "passed", checks, output })}\n`);
