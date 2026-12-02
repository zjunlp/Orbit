// Built Web and an actual daemon with an explicit local adapter; no task execution or API fixtures.
import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { OrbitClient } from "../../../orbit/src/client/index.ts";
import { orbitPaths } from "../../../orbit/src/config/paths.ts";
import { startDaemon } from "../../../orbit/src/daemon/server.ts";

const output = await mkdtemp(join(tmpdir(), "orbit-catalog-live-"));
const mode = join(output, "mode"),
  calls = join(output, "calls"),
  adapter = join(output, "adapter.mjs");
await writeFile(mode, "ready");
await writeFile(
  adapter,
  `#!${process.execPath}
import { readFileSync, appendFileSync } from "node:fs";
const request = JSON.parse(readFileSync(0, "utf8"));
if (request.op !== "tasks") throw new Error("This development fixture only lists tasks");
appendFileSync(${JSON.stringify(calls)}, "tasks\\n");
if (readFileSync(${JSON.stringify(mode)}, "utf8") === "fail") {
  console.error("Explicit development adapter listing failure");
  process.exit(1);
}
console.log(JSON.stringify({tasks:[{id:"development-task",title:"Explicit catalog fixture",supported:true,reason:null}]}));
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
  await browser.close();
  await daemon.stop();
}
