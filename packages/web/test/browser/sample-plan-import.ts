// Explicit native-policy HTTP fixtures and controlled file reads; no simulator or model runs.
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  BenchCapabilities,
  BenchJob,
  Benchmark,
  BenchTaskList,
  SamplePlan,
} from "@zjunlp/orbit/contracts";
import { chromium } from "playwright-core";
import { createServer } from "vite";
import { contentDigest } from "../../../orbit/src/lib/content-digest.ts";

const output = await mkdtemp(join(tmpdir(), "orbit-sample-plan-import-"));
const checks: string[] = [],
  errors: string[] = [],
  unexpected: string[] = [];
const at = "2026-12-02T00:00:00Z";
const registrations = ["alpha", "beta"].map((name) =>
  Benchmark.parse({
    name,
    adapter: "/fixture/adapter",
    path: "/fixture",
    createdAt: at,
    updatedAt: at,
  }),
);
const capabilities = BenchCapabilities.parse({
  methods: ["policy"],
  scoreKind: "binary",
  rescore: "evidence",
  conditions: {},
  embodied: {
    profile: "fixture",
    observationMap: {},
    batch: { maxEpisodes: 5 },
    semanticProfile: {
      id: "fixture",
      observations: {},
      action: {
        semantic: "control",
        shape: [1],
        controller: "native",
        frame: "world",
        unit: "normalized",
        rotation: "none",
        gripper: "native",
      },
    },
  },
});
const plan = (count: number) => {
  const items = Array.from({ length: count }, (_, i) => {
    const item = {
      taskId: i % 2 ? "two" : "one",
      benchmarkProfile: "fixture",
      initialStateId: String(i),
      initialStateDigest: `sha256:${"a".repeat(64)}`,
      environmentSeed: 42,
      policySeed: 0,
      repetition: 0,
    };
    return { ...item, sampleId: contentDigest(item) };
  });
  return SamplePlan.parse({ version: 1, items, digest: contentDigest(items) });
};
const oldPlan = plan(2),
  newPlan = plan(3);
const copied = BenchJob.parse({
  id: "copied",
  state: "done",
  createdAt: at,
  endedAt: at,
  capabilities,
  benchmarkSnapshot: registrations[0],
  spec: {
    benchmark: "alpha",
    methods: [{ name: "fixture", agent: "policy", policyRef: "fixture" }],
    samplePlan: oldPlan,
  },
});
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
page.setDefaultTimeout(12000);
page.on("pageerror", (error) => errors.push(error.message));
await page.route("**/api/v1/**", async (route) => {
  const path = new URL(route.request().url()).pathname;
  if (route.request().method() !== "GET") {
    unexpected.push(`${route.request().method()} ${path}`);
    return route.fulfill({ status: 400, json: { error: "No experiment submission is expected" } });
  }
  if (path.endsWith("/stream"))
    return route.fulfill({ contentType: "text/event-stream", body: ": fixture\n\n" });
  if (path === "/api/v1/benchmarks") return route.fulfill({ json: { benchmarks: registrations } });
  if (path === "/api/v1/bench/jobs") return route.fulfill({ json: { jobs: [copied] } });
  if (path === "/api/v1/bench/jobs/copied") return route.fulfill({ json: { job: copied } });
  if (path === "/api/v1/runs") return route.fulfill({ json: { runs: [], next: null } });
  if (path === "/api/v1/auth") return route.fulfill({ json: { profiles: [] } });
  if (path === "/api/v1/agents") return route.fulfill({ json: { agents: [] } });
  if (path === "/api/v1/policies")
    return route.fulfill({ json: { policies: [], policyDigests: {} } });
  if (path === "/api/v1/bench/compatibility")
    return route.fulfill({ json: { agents: [], rows: [] } });
  const registration = registrations.find((b) => path === `/api/v1/benchmarks/${b.name}/tasks`);
  if (registration)
    return route.fulfill({
      json: BenchTaskList.parse({
        registration,
        capabilities,
        benchmarkDigest: `sha256:${"b".repeat(64)}`,
        tasks: ["one", "two"].map((id) => ({
          id,
          title: null,
          supported: true,
          reason: null,
          tags: {},
        })),
      }),
    });
  unexpected.push(path);
  return route.fulfill({ status: 404, json: { error: "Unexpected fixture request" } });
});
const base = `http://127.0.0.1:${address.port}`;
const file = page.getByLabel("Frozen sample plan", { exact: true });
const next = page.getByRole("button", { name: "Continue", exact: true });
const review = page.getByRole("region", { name: "Selected sample plan", exact: true });
const upload = (name: string, contents = JSON.stringify(newPlan)) =>
  file.setInputFiles({ name, mimeType: "application/json", buffer: Buffer.from(contents) });
try {
  await page.goto(`${base}/bench/new?benchmark=alpha`);
  await upload("initial.json", JSON.stringify(oldPlan));
  await page.getByText(/2 samples across 2 tasks/).waitFor();
  await file.setInputFiles([]);
  assert(
    await next.isDisabled(),
    "Clearing the input must remove the previous plan and prevent continuing with it",
  );
  assert.equal(await page.getByText(/2 samples across 2 tasks/).count(), 0);
  const choosing = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Choose sample plan", exact: true }).click();
  await (await choosing).setFiles({
    name: "chosen.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(newPlan)),
  });
  await review.getByText("chosen.json", { exact: true }).waitFor();
  checks.push(
    "Clearing a file removes the previous plan and disables Continue; Choose sample plan opens the native picker",
  );

  await page.evaluate(() => {
    const original = File.prototype.text;
    const pending = new Map<string, () => void>();
    const reads: string[] = [],
      completed: string[] = [];
    Reflect.set(window, "planReads", reads);
    Reflect.set(window, "planCompleted", completed);
    Reflect.set(window, "releasePlan", (name: string) => pending.get(name)?.());
    File.prototype.text = function () {
      reads.push(this.name);
      if (this.name.startsWith("held-"))
        return new Promise<string>((resolve, reject) => {
          pending.set(this.name, () => {
            void original.call(this).then((text) => {
              completed.push(this.name);
              resolve(text);
            }, reject);
          });
        });
      if (this.name === "unreadable.json")
        return Promise.reject(new Error("Explicit file read failure"));
      return original.call(this);
    };
  });
  await upload("held-replaced.json", JSON.stringify(oldPlan));
  await page.waitForFunction(() => Reflect.get(window, "planReads").includes("held-replaced.json"));
  assert(await next.isDisabled());
  await review.getByText("held-replaced.json", { exact: true }).waitFor();
  await upload("new.json");
  await review.getByText(/3 samples across 2 tasks/).waitFor();
  await page.evaluate(() => Reflect.get(window, "releasePlan")("held-replaced.json"));
  await page.waitForFunction(() =>
    Reflect.get(window, "planCompleted").includes("held-replaced.json"),
  );
  await page.waitForTimeout(80);
  await review.getByText("new.json", { exact: true }).waitFor();
  checks.push(
    "Replacing a delayed read keeps only the newest file and disables Continue while reading",
  );

  await upload("held-removed.json");
  await page.waitForFunction(() => Reflect.get(window, "planReads").includes("held-removed.json"));
  await review.getByRole("button", { name: "Remove sample plan", exact: true }).click();
  assert(
    await page
      .getByRole("button", { name: "Choose sample plan", exact: true })
      .evaluate((el) => el === document.activeElement),
  );
  await page.evaluate(() => Reflect.get(window, "releasePlan")("held-removed.json"));
  await page.waitForFunction(() =>
    Reflect.get(window, "planCompleted").includes("held-removed.json"),
  );
  await page.waitForTimeout(80);
  assert.equal(await review.count(), 0);
  assert(await next.isDisabled());
  checks.push("Remove cancels a pending import and returns keyboard focus to the file picker");

  for (const [name, contents, message] of [
    ["invalid.json", "{", "valid JSON"],
    ["shape.json", "{}", "version 1 frozen sample plan"],
    ["unreadable.json", JSON.stringify(newPlan), "Explicit file read failure"],
  ] as const) {
    await upload(name, contents);
    await review.getByRole("alert").filter({ hasText: message }).waitFor();
    assert(await next.isDisabled());
    assert.equal(
      await file.inputValue(),
      "",
      "The file input must allow reselecting the same file",
    );
  }
  await upload("invalid.json");
  await review.getByText(/3 samples across 2 tasks/).waitFor();
  assert.equal(await review.getByRole("alert").count(), 0);
  assert(!(await next.isDisabled()));
  await review.getByText("Plan digest", { exact: true }).click();
  await review.getByText(newPlan.digest, { exact: true }).waitFor();
  checks.push(
    "Failed reads cannot reuse a previous plan, name their file and recover by selecting the repaired file again",
  );

  await upload("held-environment.json");
  await page.waitForFunction(() =>
    Reflect.get(window, "planReads").includes("held-environment.json"),
  );
  await page
    .getByRole("combobox", { name: "Registered environment", exact: true })
    .selectOption("beta");
  await page.evaluate(() => Reflect.get(window, "releasePlan")("held-environment.json"));
  await page.waitForFunction(() =>
    Reflect.get(window, "planCompleted").includes("held-environment.json"),
  );
  await page.waitForTimeout(80);
  assert.equal(await review.count(), 0);
  assert(await next.isDisabled());
  checks.push("Changing environments invalidates pending file reads");

  await page.goto(`${base}/bench/new?from=copied`);
  await review.getByText("Copied sample plan", { exact: true }).waitFor();
  await review.getByRole("button", { name: "Remove sample plan", exact: true }).focus();
  await page.keyboard.press("Enter");
  assert(await next.isDisabled());
  const longName = `sample-plan-${"review-".repeat(18)}.json`;
  await upload(longName);
  await review.getByText(longName, { exact: true }).waitFor();
  await review.getByText("Plan digest", { exact: true }).click();
  for (const theme of ["light", "dark"]) {
    await page.setViewportSize({ width: 320, height: 900 });
    await page.evaluate((value) => {
      document.documentElement.dataset.theme = value;
    }, theme);
    await review.scrollIntoViewIfNeeded();
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1),
      false,
    );
    assert(await review.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
    await page.screenshot({ path: join(output, `plan-${theme}.png`) });
  }
  await next.click();
  await page.getByRole("button", { name: "Back", exact: true }).click();
  await review.getByText(longName, { exact: true }).waitFor();
  checks.push(
    "Copied plans can be removed by keyboard; long file names and digest review fit 320px layouts and survive step navigation",
  );
  assert.deepEqual(errors, []);
  assert.deepEqual(unexpected, []);
  await writeFile(
    join(output, "result.json"),
    JSON.stringify({ result: "passed", checks }, null, 2),
  );
  console.log(JSON.stringify({ output, checks }));
} catch (error) {
  await writeFile(
    join(output, "failure.json"),
    JSON.stringify({ error: String(error), checks, errors, unexpected }, null, 2),
  );
  await page.screenshot({ path: join(output, "failure.png"), fullPage: true });
  console.error(`Sample plan import artifacts: ${output}`);
  throw error;
} finally {
  await browser.close();
  await server.close();
}
