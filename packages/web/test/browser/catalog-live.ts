// Built Web and an actual daemon with an explicit local adapter; no task execution or API fixtures.
import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { chromium } from "playwright-core";
import { OrbitClient } from "../../../orbit/src/client/index.ts";
import { orbitPaths } from "../../../orbit/src/config/paths.ts";
import { startDaemon } from "../../../orbit/src/daemon/server.ts";

const output = await mkdtemp(join(tmpdir(), "orbit-catalog-live-"));
const mode = join(output, "mode"),
  calls = join(output, "calls"),
  started = join(output, "started"),
  released = join(output, "released"),
  adapter = join(output, "adapter.mjs");
await writeFile(mode, "ready");
await writeFile(
  adapter,
  `#!${process.execPath}
import { readFileSync, appendFileSync, writeFileSync, existsSync } from "node:fs";
import { setTimeout } from "node:timers/promises";
const request = JSON.parse(readFileSync(0, "utf8"));
if (request.op !== "tasks") throw new Error("This development fixture only lists tasks");
appendFileSync(${JSON.stringify(calls)}, "tasks\\n");
if (readFileSync(${JSON.stringify(mode)}, "utf8") === "fail") {
  console.error("Explicit development adapter listing failure");
  process.exit(1);
}
const config = request.benchmark.config;
if (config.version === "initial" && readFileSync(${JSON.stringify(mode)}, "utf8") === "hold") {
  writeFileSync(${JSON.stringify(started)}, "started");
  const deadline = Date.now() + 30000;
  while (!existsSync(${JSON.stringify(released)})) {
    if (Date.now() > deadline) throw new Error("Development check was not released within 30 seconds");
    await setTimeout(25);
  }
}
console.log(JSON.stringify({tasks:Array.from({length:Number(config.count ?? 1)}, (_,i)=>({id:"development-task-"+i,title:"Explicit catalog fixture",supported:true,reason:null}))}));
`,
);
await chmod(adapter, 0o755);
const daemon = await startDaemon(orbitPaths({ ORBIT_HOME: join(output, "home") }), { port: 0 });
const client = new OrbitClient({ url: daemon.url, token: daemon.token, pid: process.pid });
const browser = await chromium.launch({
  ...(process.env.ORBIT_CHROMIUM_PATH ? { executablePath: process.env.ORBIT_CHROMIUM_PATH } : {}),
  args: ["--no-sandbox"],
});
const page = await browser.newPage({ viewport: { width: 1280, height: 960 } });
page.setDefaultTimeout(20000);
const errors: string[] = [],
  checks: string[] = [];
page.on("pageerror", (e) => errors.push(e.message));
const callCount = async () => (await readFile(calls, "utf8")).trim().split("\n").length;
try {
  assert((await client.doctor()).ok);
  await client.benchmarkPut(
    {
      name: "catalog-development-fixture",
      adapter,
      path: output,
      config: { version: "initial", count: "1" },
      labels: {
        identity: { id: "catalog-development-fixture", name: "Catalog development fixture" },
      },
    },
    { createOnly: true },
  );
  const login = await client.loginCode();
  await page.goto(
    `${daemon.url}/login?code=${encodeURIComponent(login.code)}&next=${encodeURIComponent("/benchmarks?mode=local")}`,
  );
  await page.getByRole("heading", { name: "Catalog development fixture", exact: true }).waitFor();
  await page.locator(".benchmark-task-count b").filter({ hasText: "1" }).waitFor();
  const first = (await client.benchCatalog()).entries[0];
  assert(first?.listing);
  const count = await callCount();
  await writeFile(mode, "fail");
  await page.getByRole("button", { name: "Recheck task lists", exact: true }).click();
  const notice = page.locator(".catalog-listing-status");
  await notice.getByText("Task refresh failed.", { exact: true }).waitFor();
  const failed = (await client.benchCatalog()).entries[0];
  assert(failed?.listingError);
  assert.deepEqual(failed.listing, first.listing);
  assert.equal(await notice.locator("time").getAttribute("datetime"), first.listing.at);
  assert.equal(await callCount(), count + 1);
  for (let i = 0; i < 3; i++) await client.benchCatalog();
  assert.equal(await callCount(), count + 1);
  checks.push(
    "Real external adapter failure retains its successful coverage timestamp in API and built Web; repeated catalog reads respect failure backoff",
  );
  await page.setViewportSize({ width: 320, height: 900 });
  await notice.scrollIntoViewIfNeeded();
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.screenshot({ path: join(output, "retained-mobile.png") });
  await writeFile(mode, "ready");
  await page.getByRole("button", { name: "Recheck task lists", exact: true }).click();
  await notice.waitFor({ state: "detached" });
  const recovered = (await client.benchCatalog()).entries[0];
  assert(recovered?.listing);
  assert.equal(recovered.listingError, null);
  assert(Date.parse(recovered.listing.at) > Date.parse(first.listing.at));
  assert.equal(await callCount(), count + 2);
  await writeFile(mode, "hold");
  await client.benchCatalog([first.benchmark.name]);
  const deadline = Date.now() + 15000;
  while (!(await readFile(started, "utf8").catch(() => ""))) {
    assert(Date.now() < deadline, "Old adapter process did not reach its held check");
    await setTimeout(25);
  }
  const replacement = { ...first.benchmark, config: { version: "replacement", count: "2" } };
  await client.benchmarkPut(replacement);
  const pending = (await client.benchCatalog()).entries[0];
  assert(pending);
  assert.equal(pending.listing, null);
  assert.equal(pending.listingError, null);
  assert(pending.refreshing);
  await page.getByRole("button", { name: "Refresh local setups", exact: true }).click();
  await notice.getByText("No task list loaded yet.", { exact: true }).waitFor();
  assert.equal(await page.locator(".benchmark-task-count b").count(), 0);
  await writeFile(released, "released");
  await page.locator(".benchmark-task-count b").filter({ hasText: "2" }).waitFor();
  await notice.waitFor({ state: "detached" });
  const replaced = (await client.benchCatalog()).entries[0];
  assert.equal(replaced?.listing?.coverage.total, 2);
  assert.equal(replaced?.benchmark.config.version, "replacement");
  checks.push(
    "Replacing a registration during an actual held adapter check clears old coverage in API/Web; the late old reply cannot populate the replacement",
  );
  const labelCount = await callCount();
  await client.benchLabel(first.benchmark.name, {
    identity: { id: "catalog-development-fixture", name: "Renamed catalog fixture" },
  });
  await page.getByRole("button", { name: "Refresh local setups", exact: true }).click();
  await page.getByRole("heading", { name: "Renamed catalog fixture", exact: true }).waitFor();
  assert.equal((await client.benchCatalog()).entries[0]?.listing?.at, replaced?.listing?.at);
  assert.equal(await callCount(), labelCount);
  await client.benchmarkRemove(first.benchmark.name);
  assert.deepEqual((await client.benchCatalog()).entries, []);
  await client.benchmarkPut(
    { ...replacement, config: { version: "recreated", count: "3" } },
    { createOnly: true },
  );
  await page.getByRole("button", { name: "Refresh local setups", exact: true }).click();
  await page.locator(".benchmark-task-count b").filter({ hasText: "3" }).waitFor();
  assert.equal((await client.benchCatalog()).entries[0]?.listing?.coverage.total, 3);
  checks.push(
    "Display-label edits preserve successful data without another adapter call; deletion and recreation receive their own task evidence",
  );
  assert.deepEqual(await client.list(), []);
  assert.deepEqual(await client.benchJobs(), []);
  assert.deepEqual((await client.ledger()).leases, []);
  checks.push(
    "Explicit recheck recovers the actual adapter, updates successful data time and clears feedback; no Runs, evaluation jobs or resource leases were created",
  );
  assert.deepEqual(errors, []);
  await writeFile(
    join(output, "result.json"),
    JSON.stringify(
      {
        result: "passed",
        checks,
        scope: "Local development adapter only; no native benchmark, Docker/GPU/model execution",
      },
      null,
      2,
    ),
  );
  console.log(JSON.stringify({ output, checks }));
} finally {
  await writeFile(released, "released");
  await browser.close();
  await daemon.stop();
}
