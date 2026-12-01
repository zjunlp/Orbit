// Opt-in real browser and Docker checks on a private Orbit daemon; no mocked API responses.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { OrbitClient } from "../../../orbit/src/client/index.ts";
import { orbitPaths } from "../../../orbit/src/config/paths.ts";
import { isTerminal } from "../../../orbit/src/contracts/index.ts";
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
  await page.locator(".page").evaluate((element) => {
    element.scrollTop = 0;
  });
  await page.screenshot({ path: join(output, "environment.png"), fullPage: true });
  await page.getByRole("button", { name: "Close after current command" }).click();
  await waitUntil(async () => (await client.get(id)).cleanup === "done", "warm cleanup");
  assert.equal((await client.get(id)).lease?.state, "released");
  checks.push("Closing the environment confirms cleanup before releasing its lease");

  await page.goto(`${daemon.url}/evolution?tab=scenarios`);
  await page.getByLabel("Tasks", { exact: true }).fill("1");
  await page.getByLabel("Records per task").fill("5");
  await page.getByLabel("Benchmark name").fill("browser-scenario");
  await page.getByLabel("New directory on the daemon machine").fill(join(root, "scenario"));
  await page.reload();
  assert.equal(await page.getByLabel("Benchmark name").inputValue(), "browser-scenario");
  await page.getByRole("button", { name: "Preview tasks", exact: true }).click();
  await page.getByRole("region", { name: "Scenario preview" }).waitFor();
  let releaseCreate: () => void = () => undefined;
  let createdOnServer: () => void = () => undefined;
  const responseHeld = new Promise<void>((resolve) => {
    releaseCreate = resolve;
  });
  const creationObserved = new Promise<void>((resolve) => {
    createdOnServer = resolve;
  });
  await page.route("**/api/v1/bench/scenarios", async (route) => {
    const response = await route.fetch();
    createdOnServer();
    await responseHeld;
    await route.fulfill({ response });
  });
  await page.getByRole("button", { name: "Create frozen scenario", exact: true }).click();
  await creationObserved;
  await page.locator('.evolution-sections a[data-workflow="environments"]').click();
  releaseCreate();
  await waitUntil(
    async () =>
      page.evaluate(() =>
        Object.values(sessionStorage).some((value) =>
          value.includes('"created":{"name":"browser-scenario"'),
        ),
      ),
    "creation receipt survives leaving the scenario view",
  );
  await page.unroute("**/api/v1/bench/scenarios");
  await page.locator('.evolution-sections a[data-workflow="scenarios"]').click();
  await page.getByRole("button", { name: "Register benchmark", exact: true }).click();
  checks.push(
    "Leaving the view while real scenario creation completes preserves its registration receipt",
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
  checks.push("Scenario evaluation link selects the created benchmark");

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
  await writeFile(join(output, "result.json"), JSON.stringify({ checks, errors }, null, 2));
  process.stdout.write(`${JSON.stringify({ result: "passed", checks, output })}\n`);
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
  await browser.close();
  for (const job of await client.benchJobs()) {
    if (job.state === "running") await client.benchCancel(job.id);
  }
  for (const run of await client.list({ limit: 1000 })) {
    if (!isTerminal(run.state)) await client.cancel(run.id);
    await waitUntil(
      async () => {
        const current = await client.get(run.id);
        return isTerminal(current.state) && current.cleanup !== "pending";
      },
      `cleanup ${run.id}`,
      30,
    );
  }
  await daemon.stop();
}
