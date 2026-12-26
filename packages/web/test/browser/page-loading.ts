// Built Web and real isolated daemon. Only slow/failed asset downloads are intercepted.
// No fake API, experiment submission, benchmark calibration or model execution.
import assert from "node:assert/strict";
import { mkdtemp, readdir, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Page } from "playwright-core";
import { OrbitClient } from "../../../orbit/src/client/index.ts";
import { orbitPaths } from "../../../orbit/src/config/paths.ts";
import { startDaemon } from "../../../orbit/src/daemon/server.ts";

const output = await mkdtemp(join(tmpdir(), "orbit-page-loading-browser-"));
const daemon = await startDaemon(orbitPaths({ ORBIT_HOME: join(output, "home") }), { port: 0 });
const client = new OrbitClient({ url: daemon.url, token: daemon.token, pid: process.pid });
const browser = await chromium.launch({
  ...(process.env.ORBIT_CHROMIUM_PATH ? { executablePath: process.env.ORBIT_CHROMIUM_PATH } : {}),
  args: ["--no-sandbox"],
});
const assets = fileURLToPath(new URL("../../dist/assets", import.meta.url));
const files = await readdir(assets);
assert(
  files.some((name) => /^Configurations-.*\.js$/.test(name)),
  "Build the split Web application first",
);
const errors: string[] = [];
const mutations: string[] = [];
const checks: string[] = [];
let initialBytes = 0;
const initialAssets: string[] = [];
const watch = (page: Page, pageErrors = errors) => {
  page.setDefaultTimeout(15000);
  page.on("pageerror", (error) => pageErrors.push(`${error.name}: ${error.message}`));
  page.on("request", (request) => {
    if (request.url().includes("/api/") && request.method() !== "GET")
      mutations.push(request.url());
  });
};
const login = async (page: Page) => {
  const code = await client.loginCode();
  await page.goto(`${daemon.url}/login?code=${encodeURIComponent(code.code)}&next=%2F`);
  await page.getByRole("heading", { name: "Evaluations", exact: true }).waitFor();
  await page.getByRole("link", { name: "Add a benchmark", exact: true }).waitFor();
  assert.equal(new URL(page.url()).pathname, "/bench");
  assert.equal(
    await page.locator('.rail a[href="/configurations"], .rail a[href="/overview"]').count(),
    0,
  );
};
const rail = (page: Page, path: string) => page.locator(`.rail a[href="${path}"]`);
async function routeReady(page: Page, path: string) {
  await page.evaluate((value) => {
    history.pushState(null, "", value);
    dispatchEvent(new PopStateEvent("popstate"));
  }, path);
  await page.waitForFunction(() => {
    const main = document.querySelector("main");
    return Boolean(main?.textContent?.trim()) && !main?.textContent?.includes("Loading page…");
  });
  assert.equal(
    await page.getByRole("heading", { name: "This page could not be loaded", exact: true }).count(),
    0,
    path,
  );
  assert.equal(
    await page.getByRole("heading", { name: "This page failed to render", exact: true }).count(),
    0,
    path,
  );
  await page.waitForFunction(() =>
    Boolean(document.querySelector("main .topbar, main .page, main .empty h3")),
  );
}
try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  watch(page);
  const scripts = new Set<string>();
  page.on("request", (request) => {
    if (new URL(request.url()).pathname.startsWith("/assets/") && request.url().endsWith(".js"))
      scripts.add(basename(new URL(request.url()).pathname));
  });
  await login(page);
  initialAssets.push(...scripts);
  for (const name of initialAssets) initialBytes += (await stat(join(assets, name))).size;
  assert(
    !initialAssets.some((name) =>
      /^(Configurations|Trial|RunDetail|Trajectory|NewJob)-/.test(name),
    ),
    "Unopened workflow pages must not load with Evaluations",
  );
  await page.screenshot({ path: join(output, "evaluations-desktop.png") });
  const paths = [
    "/overview",
    "/benchmarks",
    "/benchmarks?mode=add",
    "/benchmarks?mode=resources",
    "/benchmarks?mode=local",
    "/agents",
    "/configurations",
    "/bench",
    "/bench/new",
    "/bench/compare",
    "/bench/missing",
    "/bench/missing/trials/missing",
    "/runs",
    "/runs/missing",
    "/compare",
    "/resources",
    "/settings",
  ];
  for (const path of paths) {
    await routeReady(page, path);
    await page.setViewportSize({ width: 390, height: 900 });
    assert(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      `Page overflow: ${path}`,
    );
    await page.setViewportSize({ width: 1280, height: 900 });
  }
  for (const query of ["candidateRun=legacy", "scenarioDigest=legacy&benchmark=legacy"]) {
    await routeReady(page, `/bench/new?${query}`);
    await page
      .getByRole("heading", { name: "This evaluation draft uses a retired workflow", exact: true })
      .waitFor();
  }
  await rail(page, "/benchmarks").click();
  await page.getByRole("heading", { name: "Benchmarks", exact: true }).waitFor();
  await page.getByRole("searchbox", { name: "Search benchmarks" }).fill("humaneval");
  await rail(page, "/resources").click();
  await page.getByRole("button", { name: "Refresh resources", exact: true }).waitFor();
  await page.goBack();
  await page.getByRole("searchbox", { name: "Search benchmarks" }).waitFor();
  assert.equal(
    await page.getByRole("searchbox", { name: "Search benchmarks" }).inputValue(),
    "humaneval",
  );
  await page.reload();
  await page.getByRole("searchbox", { name: "Search benchmarks" }).waitFor();
  assert.equal(
    await page.getByRole("searchbox", { name: "Search benchmarks" }).inputValue(),
    "humaneval",
  );
  await page.getByRole("button", { name: "Toggle theme", exact: true }).click();
  await page.setViewportSize({ width: 390, height: 900 });
  await page.screenshot({ path: join(output, "library-mobile-dark.png") });
  checks.push(
    `initial Evaluations ${initialBytes} JavaScript bytes; ${paths.length} routes/subviews, mobile width, back navigation and direct refresh`,
  );
  console.log(`passed: ${checks.at(-1)}`);

  // Missing entry files fail before the React page boundary can provide recovery.
  const freshPage = async (pageErrors = errors) => {
    const boot = await context.newPage();
    watch(boot, pageErrors);
    await boot.setViewportSize({ width: 320, height: 568 });
    return boot;
  };
  const address = `${daemon.url}/configurations?q=example#history`;
  const entries = await page.evaluate(() =>
    [
      document.querySelector<HTMLScriptElement>('head script[type="module"][src]')?.src,
      document.querySelector<HTMLLinkElement>('head link[rel="modulepreload"]')?.href,
      document.querySelector<HTMLLinkElement>('head link[rel="stylesheet"]')?.href,
    ].filter((url): url is string => Boolean(url)),
  );
  const script = entries.find((entry) => entry.endsWith(".js"));
  const stylesheet = entries.find((entry) => entry.endsWith(".css"));
  assert(script && stylesheet);
  const failures: { entry: string; body?: string; error?: RegExp }[] = [
    ...entries.map((entry) => ({ entry })),
    { entry: script, body: "const =", error: /^SyntaxError:/ },
    { entry: script, body: 'throw new Error("broken startup")', error: /^Error: broken startup$/ },
  ];
  for (const { entry, body, error } of failures) {
    const pageErrors: string[] = [];
    const boot = await freshPage(pageErrors);
    let apiReads = 0;
    let navigations = 0;
    boot.on("request", (req) => {
      if (req.isNavigationRequest() && req.frame() === boot.mainFrame()) navigations++;
      if (new URL(req.url()).pathname.startsWith("/api/")) apiReads++;
    });
    let intercepted = false;
    const scriptRead = entry === stylesheet ? boot.waitForResponse(script) : null;
    await boot.route(entry, async (route) => {
      intercepted = true;
      if (body) return route.fulfill({ contentType: "application/javascript", body });
      // A slow stylesheet can fail after the browser has already fetched the module.
      if (scriptRead) {
        await (await scriptRead).finished();
        return route.abort("failed");
      }
      return route.fulfill({ status: 404, contentType: "text/plain", body: "Missing asset" });
    });
    await boot.goto(address);
    await boot.getByRole("heading", { name: "Orbit could not load" }).waitFor();
    // The browser can fetch the same asset twice within one navigation.
    assert(intercepted, `Missing test interception for ${basename(entry)}`);
    assert.equal(navigations, 1, "A startup failure must wait for an explicit reload");
    assert.equal(boot.url(), address);
    assert.equal(apiReads, 0);
    assert.equal(await boot.locator("main").count(), 0);
    assert.equal(
      await boot.evaluate(() => getComputedStyle(document.documentElement).colorScheme),
      "dark",
    );
    assert(await boot.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await boot.unroute(entry);
    await boot.getByRole("button", { name: "Reload page", exact: true }).click();
    await boot.getByRole("heading", { name: "Setup history", exact: true }).waitFor();
    assert.equal(navigations, 2, "Reload page should navigate exactly once");
    assert.equal(boot.url(), address);
    await boot.close();
    assert.equal(pageErrors.length, error ? 1 : 0);
    if (error) assert.match(pageErrors[0] ?? "", error);
  }
  const boot = await freshPage();
  const releaseStyle = Promise.withResolvers<void>();
  await boot.route(stylesheet, async (route) => {
    await releaseStyle.promise;
    return route.continue();
  });
  await boot.route("**/assets/*.woff2", (route) => route.abort());
  const pending = boot.waitForRequest(stylesheet);
  try {
    await boot.goto(address, { waitUntil: "commit" });
    await pending;
    assert.equal(await boot.getByRole("heading", { name: "Orbit could not load" }).count(), 0);
  } finally {
    releaseStyle.resolve();
  }
  await boot.getByRole("heading", { name: "Setup history", exact: true }).waitFor();
  checks.push(
    "missing or broken scripts and failed styles allow explicit reload before API reads; delayed CSS and missing fonts still open the workbench at 320px",
  );
  console.log(`passed: ${checks.at(-1)}`);
  await context.close();

  const slowContext = await browser.newContext({ viewport: { width: 390, height: 900 } });
  const slow = await slowContext.newPage();
  watch(slow);
  await login(slow);
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  await slow.route("**/assets/Configurations-*.js", async (route) => {
    entered.resolve();
    await gate.promise;
    await route.continue();
  });
  try {
    await slow.getByRole("link", { name: "Setup history" }).click();
    await entered.promise;
    await slow.getByRole("status").filter({ hasText: "Loading page" }).waitFor();
    await slow.getByRole("button", { name: "Open navigation" }).click();
    const menu = slow.getByRole("dialog", { name: "Navigation" });
    assert(await menu.getByRole("link", { name: "Settings" }).isVisible());
    await slow.screenshot({ path: join(output, "loading-mobile.png") });
    await menu.getByRole("link", { name: "Settings" }).click();
    await slow.getByRole("heading", { name: "Settings", exact: true }).waitFor();
    const arrived = slow.waitForResponse((response) =>
      /\/assets\/Configurations-.*\.js$/.test(response.url()),
    );
    gate.resolve();
    await (await arrived).finished();
    assert(await slow.getByRole("heading", { name: "Settings", exact: true }).isVisible());
    assert.equal(new URL(slow.url()).pathname, "/settings");
    await slow.keyboard.press("g");
    await slow.keyboard.press("m");
    await slow.getByRole("button", { name: "Refresh configurations", exact: true }).waitFor();
    await slow.screenshot({ path: join(output, "configurations-mobile.png") });
    checks.push(
      "slow asset keeps navigation available; late load does not replace the selected page; later revisit succeeds",
    );
    console.log(`passed: ${checks.at(-1)}`);
  } finally {
    gate.resolve();
    await slowContext.close();
  }

  const retryContext = await browser.newContext({ viewport: { width: 900, height: 900 } });
  const retry = await retryContext.newPage();
  watch(retry);
  await login(retry);
  const resourceModule = "**/assets/Resources-*.js";
  let blocked = false;
  // Keep the module unavailable across preload and import attempts until the user retries.
  await retry.route(resourceModule, (route) => {
    blocked = true;
    return route.abort("failed");
  });
  await rail(retry, "/resources").click();
  await retry
    .getByRole("heading", { name: "This page could not be loaded", exact: true })
    .waitFor();
  assert(blocked);
  assert(await rail(retry, "/benchmarks").isVisible());
  await retry.screenshot({ path: join(output, "load-failure.png") });
  await retry.setViewportSize({ width: 320, height: 256 });
  await retry.getByRole("alert").filter({ hasText: "connection to Orbit" }).waitFor();
  await retry.mouse.move(160, 150);
  await retry.mouse.wheel(0, 400);
  await retry.waitForFunction(() => {
    const reload = document.querySelector("main .empty button");
    if (!reload) return false;
    const { left, top, width, height } = reload.getBoundingClientRect();
    return (
      top + height <= innerHeight &&
      document.elementFromPoint(left + width / 2, top + height / 2) === reload
    );
  });
  await retry.unroute(resourceModule);
  await retry.getByRole("button", { name: "Reload page", exact: true }).click();
  await retry.getByRole("button", { name: "Refresh resources", exact: true }).waitFor();
  assert.equal(new URL(retry.url()).pathname, "/resources");
  checks.push("failed asset announces recovery and keeps reload reachable in a short viewport");
  console.log(`passed: ${checks.at(-1)}`);
  await retryContext.close();

  const directContext = await browser.newContext({ viewport: { width: 1200, height: 900 } });
  const direct = await directContext.newPage();
  watch(direct);
  const code = await client.loginCode();
  await direct.goto(`${daemon.url}/login?code=${encodeURIComponent(code.code)}&next=%2Fagents`);
  await direct.getByRole("heading", { name: "Agents", exact: true }).waitFor();
  const catalog = await client.agentCatalog();
  assert(catalog.agents.length > 0);
  await direct.locator(".agent-card").first().waitFor();
  assert.equal(await direct.locator(".agent-card").count(), catalog.agents.length);
  const name = catalog.agents[0]?.definition.name;
  assert(name);
  await direct.getByRole("searchbox", { name: "Find an Agent" }).fill(name);
  await direct.getByRole("button", { name: `Expand ${name}`, exact: true }).click();
  await direct.getByRole("button", { name: "Refresh Agents", exact: true }).click();
  await direct.waitForFunction(
    () => !document.querySelector<HTMLButtonElement>(".agent-refresh button")?.disabled,
  );
  await direct.reload();
  await direct.getByRole("button", { name: `Collapse ${name}`, exact: true }).waitFor();
  assert.equal(await direct.getByRole("searchbox", { name: "Find an Agent" }).inputValue(), name);
  const columns = direct.locator(".catalog-columns").first();
  assert.equal(await columns.evaluate((element) => getComputedStyle(element).display), "grid");
  await columns.scrollIntoViewIfNeeded();
  await direct.screenshot({ path: join(output, "agents-direct-desktop.png") });
  await direct.setViewportSize({ width: 320, height: 900 });
  assert.equal(
    await columns.evaluate(
      (element) => getComputedStyle(element).gridTemplateColumns.split(" ").length,
    ),
    1,
  );
  assert(await direct.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  assert(
    await direct
      .getByRole("tablist", { name: "Agents view" })
      .evaluate((element) => element.scrollWidth <= element.clientWidth + 1),
  );
  assert(
    await direct
      .locator(".agent-card.is-open")
      .evaluate((element) => element.scrollWidth <= element.clientWidth + 1),
  );
  await direct.screenshot({ path: join(output, "agents-direct-mobile.png") });
  await directContext.close();
  checks.push(
    "real Agent catalog search, refresh and direct reload retain expanded details and fit desktop/320px; shared form styles retained",
  );
  console.log(`passed: ${checks.at(-1)}`);
  assert.deepEqual(errors, []);
  assert.deepEqual(mutations, []);
  assert.deepEqual(await client.list(), []);
  assert.deepEqual(await client.benchJobs(), []);
  await writeFile(
    join(output, "result.json"),
    JSON.stringify(
      { status: "passed", checks, initialAssets, initialBytes, errors, mutations },
      null,
      2,
    ),
  );
} catch (error) {
  await writeFile(
    join(output, "failure.json"),
    JSON.stringify(
      { error: String(error), checks, initialAssets, initialBytes, errors, mutations },
      null,
      2,
    ),
  );
  for (const context of browser.contexts())
    for (const page of context.pages())
      await page.screenshot({ path: join(output, "failure.png") }).catch(() => undefined);
  throw error;
} finally {
  console.log(`artifacts: ${output}`);
  await browser.close();
  await daemon.stop();
}
