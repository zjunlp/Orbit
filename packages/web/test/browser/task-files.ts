// Real Chromium interactions with synthetic HTTP responses; no Agent or evaluation is executed.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  BenchJob,
  BenchJobSubmissionInput,
  BenchSplitRequest,
  TaskFileInput,
  TaskPartition,
} from "@zjunlp/orbit/contracts";
import { chromium, type Route } from "playwright-core";
import { createServer } from "vite";
import { splitTasks } from "../../../orbit/src/bench/task-sets.ts";

const output = await mkdtemp(join(tmpdir(), "orbit-task-files-browser-"));
const tasks = Array.from({ length: 12 }, (_, i) => ({
  id: `task-${i}`,
  title: null,
  supported: true,
  reason: null,
  tags: {},
}));
const registration = (name: string) => ({
  name,
  path: "/synthetic",
  adapter: "/synthetic/adapter.py",
  config: {},
  env: {},
  passEnv: [],
  createdAt: "2026-12-01T00:00:00Z",
  updatedAt: "2026-12-01T00:00:00Z",
});
const fingerprint = {
  registration: "alpha",
  identity: { id: "alpha", version: "1", variant: null },
  source: null,
  settingsSha256: "a".repeat(64),
};
const split = splitTasks(
  tasks,
  { evolve: 0.6, gate: 0.2, final: 0.2, seed: 42, out: "/synthetic/split" },
  fingerprint,
);
const input = (partition: TaskPartition): TaskFileInput => ({
  content: split.content[partition],
  sha256: split.manifest.files[partition].sha256,
  frozen: { partition, manifest: split.manifest },
});
const caps = {
  methods: ["empty", "oracle"],
  conditions: {},
  requires: [],
  scoreKind: "binary" as const,
  rescore: "evidence" as const,
};
const source: BenchJob = {
  id: "source",
  spec: {
    benchmark: "alpha",
    tasks: split.content.gate.trim().split("\n"),
    methods: [{ name: "empty", agent: "empty" }],
    seeds: 1,
    options: {},
    lineage: {},
  },
  taskFile: { sha256: input("gate").sha256, frozen: input("gate").frozen },
  taskSet: split.manifest.files.gate.taskSet,
  revisions: {},
  resources: null,
  capabilities: caps,
  benchmarkSnapshot: registration("alpha"),
  source: null,
  folder: "",
  metrics: [],
  state: "done",
  createdAt: "2026-12-01T00:00:00Z",
  endedAt: "2026-12-01T00:01:00Z",
};
let submission: BenchJobSubmissionInput | undefined;
let hold = false;
let splitContents = true;
let held: Route | undefined;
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
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
page.setDefaultTimeout(15000);
const errors: string[] = [];
page.on("pageerror", (error) => errors.push(error.message));
await page.route("**/api/v1/**", async (route) => {
  const path = new URL(route.request().url()).pathname;
  let body: unknown = {};
  if (path.endsWith("/stream"))
    return route.fulfill({ status: 200, contentType: "text/event-stream", body: ": fixture\n\n" });
  if (path.endsWith("/benchmarks"))
    body = { benchmarks: [registration("alpha"), registration("beta")] };
  else if (path.endsWith("/tasks")) body = { tasks, capabilities: caps, metrics: [] };
  else if (path.endsWith("/split")) {
    const request = route.request().postDataJSON() as BenchSplitRequest;
    assert.equal(request.includeContent, true);
    body = {
      out: request.out,
      manifest: split.manifest,
      ...(splitContents
        ? { taskFiles: { evolve: input("evolve"), gate: input("gate"), final: input("final") } }
        : {}),
    };
  } else if (path.endsWith("/tasks-file")) {
    if (path.includes("/legacy/"))
      return route.fulfill({
        status: 404,
        json: {
          error:
            "The original task file is unavailable. Import the original file or switch to manual task selection.",
        },
      });
    if (hold) {
      held = route;
      return;
    }
    body = input("gate");
  } else if (path.endsWith("/agents")) body = { agents: [] };
  else if (path.endsWith("/auth")) body = { profiles: [] };
  else if (path.endsWith("/compatibility")) body = { agents: [], rows: [] };
  else if (path.includes("/bench/submissions/")) body = { job: null };
  else if (path.endsWith("/bench/jobs")) {
    if (route.request().method() === "POST") {
      submission = route.request().postDataJSON() as BenchJobSubmissionInput;
      body = { ...source, id: "submitted" };
    } else body = { jobs: [] };
  } else if (path.match(/\/bench\/jobs\/(source|legacy|held|submitted)$/))
    body = { job: { ...source, id: path.split("/").at(-1) }, trials: [], summary: [] };
  else if (path.endsWith("/runs")) body = { runs: [], next: null };
  await route.fulfill({ json: body });
});
const base = `http://127.0.0.1:${address.port}`;
const checks: string[] = [];
async function open(query = "?benchmark=alpha") {
  await page.goto(`${base}/bench/new${query}`);
  await page.getByLabel("Task source", { exact: true }).waitFor();
}
async function reviewAndSubmit() {
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await page.getByRole("button", { name: "Start evaluation", exact: true }).click();
  await page.waitForURL("**/bench/submitted");
  assert.match(submission?.requestId ?? "", /^[0-9a-f-]{36}$/i);
}
try {
  await open();
  await page.getByLabel("Task source", { exact: true }).selectOption("generate");
  await page.getByLabel("Split output directory", { exact: true }).fill("/synthetic/new-split");
  await page.getByRole("button", { name: "Create frozen split", exact: true }).click();
  await page.getByText("Frozen gate partition", { exact: true }).waitFor();
  await page.getByLabel("Frozen partition", { exact: true }).selectOption("final");
  assert(
    await page.getByRole("button", { name: "Select all supported", exact: true }).isDisabled(),
  );
  await page.reload();
  await page.getByText("Frozen final partition", { exact: true }).waitFor();
  await page.screenshot({ path: join(output, "generated-restored.png"), fullPage: true });
  await reviewAndSubmit();
  assert.deepEqual(submission?.tasksFile, input("final"));
  checks.push("Generate via split API, select final, refresh, and submit exact frozen contents");

  await open("?from=source");
  await page.getByText("Frozen gate partition", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await page.getByRole("button", { name: "Back", exact: true }).click();
  await page.getByText("Frozen gate partition", { exact: true }).waitFor();
  await reviewAndSubmit();
  assert.deepEqual(submission?.tasksFile, input("gate"));
  checks.push("Copy reads exact original content and preserves its hash and manifest through Back");

  await open("?from=legacy");
  await page.getByRole("alert").filter({ hasText: "original task file is unavailable" }).waitFor();
  assert(await page.getByRole("button", { name: "Continue", exact: true }).isDisabled());
  await page.getByLabel("Task file and optional split manifest", { exact: true }).setInputFiles({
    name: "gate.txt",
    mimeType: "text/plain",
    buffer: Buffer.from(split.content.gate),
  });
  await page.getByRole("button", { name: "Use imported task file", exact: true }).click();
  await page.getByText("Frozen gate partition", { exact: true }).waitFor();
  await reviewAndSubmit();
  assert.deepEqual(submission?.tasksFile, input("gate"));
  checks.push(
    "Legacy copy blocks without original content and recovers its saved frozen manifest on exact import",
  );

  await open();
  await page
    .getByRole("button", { name: "Remove task file and use manual selection", exact: true })
    .click();
  await page.getByLabel("Task source", { exact: true }).selectOption("import");
  const manifestFile = {
    name: "split.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(split.manifest)),
  };
  await page
    .getByLabel("Task file and optional split manifest", { exact: true })
    .setInputFiles([
      { name: "gate.txt", mimeType: "text/plain", buffer: Buffer.from("task-1\r\n") },
      manifestFile,
    ]);
  await page.getByRole("button", { name: "Use imported task file", exact: true }).click();
  await page.getByRole("alert").filter({ hasText: "SHA-256" }).waitFor();
  assert(await page.getByRole("button", { name: "Continue", exact: true }).isDisabled());
  await page
    .getByLabel("Task file and optional split manifest", { exact: true })
    .setInputFiles([
      { name: "gate.txt", mimeType: "text/plain", buffer: Buffer.from(split.content.gate) },
      manifestFile,
    ]);
  await page.getByRole("button", { name: "Use imported task file", exact: true }).click();
  await page.getByText("Frozen gate partition", { exact: true }).waitFor();
  await reviewAndSubmit();
  assert.deepEqual(submission?.tasksFile, input("gate"));
  checks.push(
    "Frozen file plus manifest import rejects changed bytes and submits exact matching provenance",
  );

  await open();
  await page
    .getByRole("button", { name: "Remove task file and use manual selection", exact: true })
    .click();
  await page.getByLabel("Task source", { exact: true }).selectOption("import");
  const content = "\uFEFF  task-1  \r\n\r\n";
  await page
    .getByLabel("Task file and optional split manifest", { exact: true })
    .setInputFiles({ name: "tasks.txt", mimeType: "text/plain", buffer: Buffer.from(content) });
  await page.getByRole("button", { name: "Use imported task file", exact: true }).click();
  await page.getByText("Imported task file (not a frozen split)", { exact: true }).waitFor();
  await reviewAndSubmit();
  assert.deepEqual(submission?.tasksFile, {
    content,
    sha256: createHash("sha256").update(content).digest("hex"),
  });
  checks.push(
    "Plain import preserves BOM, CRLF and whitespace exactly without claiming frozen provenance",
  );

  hold = true;
  await open("?from=held");
  await page.waitForFunction(() =>
    document.body.textContent?.includes("Loading exact task-file contents"),
  );
  const environment = page.getByLabel("Registered environment", { exact: true });
  await environment.selectOption("beta");
  assert(held);
  await held.fulfill({ json: input("gate") }).catch(() => {});
  hold = false;
  assert.equal(await page.getByLabel("Task source", { exact: true }).inputValue(), "manual");
  assert.equal(await page.getByText("Frozen gate partition", { exact: true }).count(), 0);
  await environment.selectOption("alpha");
  const gate = page.getByText("Frozen gate partition", { exact: true });
  await gate.waitFor();
  await page
    .getByRole("button", { name: "Remove task file and use manual selection", exact: true })
    .click();
  await open("?from=held");
  await gate.waitFor();
  checks.push("Ignore delayed files across benchmarks and restore the partition on reopen");

  await open(`?from=source&task=${source.spec.tasks[0]}`);
  await environment.selectOption("beta");
  await page.reload();
  await page.getByText("1 selected", { exact: true }).waitFor();
  assert.equal(await environment.inputValue(), "alpha");
  checks.push("Reloading a task subset keeps it on its source benchmark");

  await open();
  await page
    .getByRole("button", { name: "Remove task file and use manual selection", exact: true })
    .click();
  await page.evaluate(() => {
    const original = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key.startsWith("orbit.evaluation-task-file") && value.includes('"content"'))
        throw new Error("synthetic quota");
      original.call(this, key, value);
    };
  });
  await page.getByLabel("Task source", { exact: true }).selectOption("generate");
  await page.getByLabel("Split output directory", { exact: true }).fill("/synthetic/quota-split");
  await page.getByRole("button", { name: "Create frozen split", exact: true }).click();
  await page.getByText("Frozen gate partition", { exact: true }).waitFor();
  await page.reload();
  await page.getByRole("alert").filter({ hasText: "could not be restored" }).waitFor();
  assert(await page.getByRole("button", { name: "Continue", exact: true }).isDisabled());
  checks.push(
    "Storage quota leaves a required-file descriptor and refresh cannot silently switch to manual tasks",
  );
  await page
    .getByRole("button", { name: "Remove task file and use manual selection", exact: true })
    .click();
  await page.getByLabel("Task source", { exact: true }).selectOption("generate");
  splitContents = false;
  await page
    .getByLabel("Split output directory", { exact: true })
    .fill("/synthetic/old-daemon-split");
  await page.getByRole("button", { name: "Create frozen split", exact: true }).click();
  await page.getByRole("alert").filter({ hasText: "Update the daemon" }).waitFor();
  assert.equal(await page.getByLabel("Frozen partition", { exact: true }).count(), 0);
  assert(await page.getByRole("button", { name: "Continue", exact: true }).isDisabled());
  checks.push(
    "An older daemon without content returns a recoverable error and no broken partition selector",
  );
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByLabel("Split output directory", { exact: true }).scrollIntoViewIfNeeded();
  for (const label of ["Split output directory", "Evolve %", "Gate %", "Final %", "Split seed"]) {
    const bounds = await page.getByLabel(label, { exact: true }).boundingBox();
    assert(bounds && bounds.x >= 0 && bounds.x + bounds.width <= 390);
  }
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  await page.screenshot({ path: join(output, "mobile-generator.png"), fullPage: true });
  checks.push("Generator fits a 390px viewport");
  assert.deepEqual(errors, []);
  await writeFile(
    join(output, "result.json"),
    JSON.stringify({ kind: "real-browser-synthetic-api", result: "passed", checks }, null, 2),
  );
  console.log(JSON.stringify({ output, checks }, null, 2));
} catch (error) {
  await page.screenshot({ path: join(output, "failure.png"), fullPage: true }).catch(() => {});
  console.error(JSON.stringify({ output, checks, errors }));
  throw error;
} finally {
  await browser.close();
  await server.close();
}
