// Real Chromium interactions with synthetic API responses; no Docker or Agent is started.
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type BenchJob,
  type BenchJobSubmissionInput,
  Run,
  type WarmBundleExportResult,
} from "@zjunlp/orbit/contracts";
import { chromium, type Page, type Route } from "playwright-core";
import { createServer } from "vite";
import { splitTasks } from "../../../orbit/src/bench/task-sets.ts";
import { candidateHref, capturedCandidateHref } from "../../src/pages/bench/candidate-draft.ts";
import { conversationRun } from "../fixtures/conversation.ts";

const output = await mkdtemp(join(tmpdir(), "orbit-candidate-evaluation-browser-"));
const capture: WarmBundleExportResult = {
  version: 1,
  runId: "fixture-warm",
  requestId: "initial",
  path: "bundle",
  out: "/synthetic/候选 & saved",
  directory: "/synthetic/候选 & saved/bundle",
  manifest: "/synthetic/候选 & saved/export.json",
  bundleDigest: "a".repeat(64),
  files: 1,
  bytes: 128,
  capturedAt: "2026-12-01T00:00:00.000Z",
};
const nextCandidate = {
  directory: "/synthetic/next/bundle",
  digest: "b".repeat(64),
  runId: capture.runId,
  requestId: "second",
  capturedAt: capture.capturedAt,
};
const run = Run.parse({
  ...conversationRun(capture.runId),
  spec: { ...conversationRun(capture.runId).spec, warm: {}, timeoutMin: 30 },
  warm: {
    startupMs: 1234,
    readyAt: capture.capturedAt,
    closing: true,
    steps: [
      {
        requestId: capture.requestId,
        index: 0,
        name: "Candidate",
        command: ["true"],
        resetWorkspace: false,
        timeoutMin: 1,
        state: "succeeded",
        submittedAt: capture.capturedAt,
        startedAt: capture.capturedAt,
        endedAt: capture.capturedAt,
        exitCode: 0,
        reason: null,
        output: "warm/0000",
      },
    ],
  },
});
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
  createdAt: capture.capturedAt,
  updatedAt: capture.capturedAt,
});
const split = (name: string) =>
  splitTasks(
    tasks,
    { evolve: 0.6, gate: 0.2, final: 0.2, seed: 42, out: "/synthetic/split" },
    {
      registration: name,
      identity: { id: name, version: "1", variant: null },
      source: null,
      settingsSha256: "c".repeat(64),
    },
  );
const caps = {
  methods: ["empty", "external", "cli", "oracle"],
  conditions: {},
  requires: [],
  scoreKind: "binary" as const,
  rescore: "evidence" as const,
};
const source: BenchJob = {
  id: "source",
  spec: {
    benchmark: "alpha",
    tasks: ["task-0"],
    methods: [{ name: "original", agent: "custom", auth: "good" }],
    seeds: 1,
    options: {},
    lineage: {},
  },
  revisions: {},
  resources: null,
  capabilities: caps,
  benchmarkSnapshot: registration("alpha"),
  source: null,
  folder: "",
  metrics: [],
  state: "done",
  createdAt: capture.capturedAt,
  endedAt: capture.capturedAt,
};
let holdSubmission = false;
let heldSubmission: Route | undefined;
let submissionSeen = () => {};
let heldSplit: Route | undefined;
let splitSeen = () => {};
const submissions: BenchJobSubmissionInput[] = [];
const errors: string[] = [];
const unexpected: string[] = [];
const checks: string[] = [];
const server = await createServer({
  root: fileURLToPath(new URL("../..", import.meta.url)),
  logLevel: "error",
  server: { host: "127.0.0.1", port: 0, watch: null, hmr: false },
});
await server.listen();
const address = server.httpServer?.address();
assert(address && typeof address === "object");
const base = `http://127.0.0.1:${address.port}`;
const browser = await chromium.launch({
  ...(process.env.ORBIT_CHROMIUM_PATH ? { executablePath: process.env.ORBIT_CHROMIUM_PATH } : {}),
  args: ["--no-sandbox"],
});
const context = await browser.newContext({ viewport: { width: 1440, height: 1100 } });
await context.addInitScript((result) => {
  sessionStorage.setItem(
    `orbit:warm:capture:${result.runId}:${result.requestId}`,
    JSON.stringify({ path: result.path, out: result.out, expectedDigest: "", result }),
  );
}, capture);
async function mock(page: Page) {
  page.setDefaultTimeout(15000);
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route("**/api/v1/**", async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    if (path.endsWith("/stream"))
      return route.fulfill({ contentType: "text/event-stream", body: ": fixture\n\n" });
    let body: unknown;
    if (path.endsWith("/health")) body = { ok: true };
    else if (path.endsWith("/runs")) body = { runs: [run], next: null };
    else if (path === `/api/v1/runs/${run.id}/warm`) body = run;
    else if (path.endsWith("/benchmarks"))
      body = { benchmarks: ["alpha", "beta", "native-policy", "undeclared"].map(registration) };
    else if (path.endsWith("/tasks"))
      body = {
        tasks,
        metrics: [],
        ...(path.includes("undeclared")
          ? {}
          : {
              capabilities: path.includes("native-policy")
                ? { ...caps, methods: ["policy"], embodied: {} }
                : caps,
            }),
      };
    else if (path.endsWith("/agents"))
      body = { agents: [{ definition: { name: "custom", auth: { kinds: ["api-key"] } } }] };
    else if (path.endsWith("/auth"))
      body = { profiles: [{ name: "good", harness: "custom", kind: "api-key" }] };
    else if (path.endsWith("/compatibility")) body = { agents: ["custom"], rows: [] };
    else if (path.endsWith("/split")) {
      heldSplit = route;
      splitSeen();
      return;
    } else if (path.endsWith("/bench/jobs")) {
      if (route.request().method() === "POST") {
        submissions.push(route.request().postDataJSON() as BenchJobSubmissionInput);
        if (holdSubmission) {
          heldSubmission = route;
          submissionSeen();
          return;
        }
        return route.fulfill({
          status: 400,
          json: { error: "Synthetic bundle digest mismatch; no job was created" },
        });
      }
      body = { jobs: [source] };
    } else if (path.endsWith("/bench/jobs/source")) body = { job: source, trials: [], summary: [] };
    else {
      unexpected.push(`${route.request().method()} ${path}`);
      return route.fulfill({ status: 404, json: { error: "Unexpected fixture request" } });
    }
    await route.fulfill({ json: body });
  });
}
const page = await context.newPage();
await mock(page);
const advance = (target = page) => target.getByRole("button", { name: "Continue", exact: true });
async function importTasks(target: Page, benchmark: string, withManifest = true, accepted = true) {
  const frozen = split(benchmark);
  await target.getByLabel("Task file and split manifest", { exact: true }).setInputFiles([
    { name: "gate.txt", mimeType: "text/plain", buffer: Buffer.from(frozen.content.gate) },
    ...(withManifest
      ? [
          {
            name: "split.json",
            mimeType: "application/json",
            buffer: Buffer.from(JSON.stringify(frozen.manifest)),
          },
        ]
      : []),
  ]);
  await target.getByRole("button", { name: "Use imported task file", exact: true }).click();
  if (withManifest && accepted)
    await target.getByText("Frozen gate partition", { exact: true }).waitFor();
}
async function chooseAgent(target = page) {
  await target.getByLabel("CLI Agent", { exact: true }).selectOption("custom");
  await target.getByLabel("Auth profile", { exact: true }).selectOption("good");
}
try {
  await page.goto(`${base}/evolution?tab=environments&environment=${run.id}`);
  await page.getByText("Save candidate bundle", { exact: true }).click();
  await page.getByRole("link", { name: "Open evaluation setup", exact: true }).click();
  await page.getByRole("region", { name: "Candidate for evaluation", exact: true }).waitFor();
  assert.equal(new URL(page.url()).searchParams.get("candidateBundle"), capture.directory);
  assert.equal(submissions.length, 0);
  await page.getByLabel("Registered environment", { exact: true }).selectOption("alpha");
  await page.getByLabel("Task source", { exact: true }).waitFor();
  assert.equal(await advance().isDisabled(), true);
  assert.equal(
    await page.getByLabel("Task source", { exact: true }).locator('option[value="manual"]').count(),
    0,
  );
  await importTasks(page, "alpha", false);
  await page
    .getByText("Choose the task file and its split.json manifest for this candidate.", {
      exact: true,
    })
    .waitFor();
  assert.equal(await advance().isDisabled(), true);
  await importTasks(page, "alpha");
  await advance().click();
  assert.equal(await page.getByLabel("CLI Agent", { exact: true }).inputValue(), "");
  assert.equal(await advance().isDisabled(), true);
  assert.deepEqual(
    await page
      .getByLabel("CLI Agent", { exact: true })
      .locator("option")
      .evaluateAll((options) => options.map((option) => (option as HTMLOptionElement).value)),
    ["", "custom"],
  );
  await chooseAgent();
  await page.getByLabel("Name", { exact: true }).fill("checked-candidate");
  await page.getByLabel("Model", { exact: true }).fill("fixture-model");
  checks.push(
    "Saved candidate opens without submitting and requires a frozen manifest and an explicit CLI Agent",
  );

  await page.reload();
  await page.getByText("Frozen gate partition", { exact: true }).waitFor();
  assert.equal(
    await page.getByLabel("Registered environment", { exact: true }).inputValue(),
    "alpha",
  );
  await advance().click();
  assert.equal(await page.getByLabel("CLI Agent", { exact: true }).inputValue(), "custom");
  assert.equal(await page.getByLabel("Auth profile", { exact: true }).inputValue(), "good");
  assert.equal(await page.getByLabel("Name", { exact: true }).inputValue(), "checked-candidate");
  assert.equal(await page.getByLabel("Model", { exact: true }).inputValue(), "fixture-model");
  assert.equal(
    await page.getByLabel("Candidate bundle directory", { exact: true }).inputValue(),
    capture.directory,
  );
  checks.push(
    "Refresh restores candidate, CLI settings and exact frozen tasks without reverting to an empty baseline",
  );

  await page.getByRole("button", { name: "Back", exact: true }).click();
  await page.getByLabel("Registered environment", { exact: true }).selectOption("native-policy");
  await page
    .getByRole("alert")
    .filter({ hasText: "does not accept CLI instruction bundles" })
    .waitFor();
  assert.equal(await advance().isDisabled(), true);
  await page.getByLabel("Registered environment", { exact: true }).selectOption("beta");
  await page.getByLabel("Task source", { exact: true }).waitFor();
  assert.equal(await page.getByText("Frozen gate partition", { exact: true }).count(), 0);
  assert.equal(await advance().isDisabled(), true);
  await importTasks(page, "alpha", true, false);
  await page
    .getByText("This split belongs to a different registered benchmark.", { exact: true })
    .waitFor();
  await importTasks(page, "beta");
  await advance().click();
  assert.equal(await page.getByLabel("Name", { exact: true }).inputValue(), "checked-candidate");
  await advance().click();
  assert.equal(await page.getByLabel("Based on version", { exact: true }).count(), 0);
  assert.equal(submissions.length, 0);
  await page.locator(".page").evaluate((element) => {
    element.scrollTop = 0;
  });
  await page.screenshot({ path: join(output, "candidate-review-desktop.png"), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator(".page").evaluate((element) => {
    element.scrollTop = 0;
  });
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.screenshot({ path: join(output, "candidate-review-mobile.png"), fullPage: true });
  checks.push(
    "Changing benchmarks invalidates tasks, preserves the candidate and CLI, and blocks native-policy evaluation",
  );

  await page.getByRole("button", { name: "Start evaluation", exact: true }).click();
  await page.getByRole("alert").filter({ hasText: "Synthetic bundle digest mismatch" }).waitFor();
  assert.equal(submissions.length, 1);
  assert.deepEqual(submissions[0]?.expectedBundleDigests, {
    "checked-candidate": capture.bundleDigest,
  });
  assert.equal(submissions[0]?.methods[0]?.bundle, capture.directory);
  assert.equal(submissions[0]?.tasksFile?.frozen?.manifest.benchmark.registration, "beta");
  assert.equal(submissions[0]?.lineage, undefined);
  assert.equal(
    await page.getByLabel("Candidate bundle directory", { exact: true }).inputValue(),
    capture.directory,
  );
  checks.push(
    "Only explicit Start submits the captured digest guard and exact tasks; rejection keeps the candidate draft",
  );

  await page.goto(`${base}${candidateHref(nextCandidate)}`);
  await page.getByLabel("Registered environment", { exact: true }).waitFor();
  assert.equal(await page.getByLabel("Registered environment", { exact: true }).inputValue(), "");
  await page.getByLabel("Registered environment", { exact: true }).selectOption("alpha");
  await importTasks(page, "alpha");
  await advance().click();
  assert.equal(await page.getByLabel("CLI Agent", { exact: true }).inputValue(), "");
  assert.equal(await page.getByLabel("Name", { exact: true }).inputValue(), "candidate");
  checks.push("Another capture has separate Agent and task drafts");

  await page.goto(
    `${base}${capturedCandidateHref(capture)}&from=source&parent=123456789012&informedBy=source.00001`,
  );
  await page.getByRole("alert").filter({ hasText: "cannot be combined" }).waitFor();
  const original = await page
    .getByRole("link", { name: "Open setup without candidate", exact: true })
    .getAttribute("href");
  assert.equal(original, "/bench/new?from=source&parent=123456789012&informedBy=source.00001");
  await page.getByRole("link", { name: "Open candidate setup", exact: true }).click();
  await page.getByText("Frozen gate partition", { exact: true }).waitFor();
  assert.equal(
    await page.getByLabel("Registered environment", { exact: true }).inputValue(),
    "beta",
  );
  checks.push(
    "Mixed copy and lineage inputs require an explicit choice and preserve the original source link",
  );

  await advance().click();
  await advance().click();
  holdSubmission = true;
  const seen = new Promise<void>((resolve) => {
    submissionSeen = resolve;
  });
  await page.getByRole("button", { name: "Start evaluation", exact: true }).click();
  await seen;
  assert(heldSubmission);
  await page.evaluate((href) => {
    history.pushState(null, "", href);
    window.dispatchEvent(new PopStateEvent("popstate"));
  }, candidateHref(nextCandidate));
  await page.getByLabel("Registered environment", { exact: true }).waitFor();
  await heldSubmission.fulfill({ json: { ...source, id: "late-submission" } });
  await page.waitForTimeout(100);
  assert.equal(new URL(page.url()).searchParams.get("candidateStep"), "second");
  assert.equal(
    await page.getByLabel("Candidate bundle directory", { exact: true }).inputValue(),
    nextCandidate.directory,
  );
  checks.push("A late successful submission cannot navigate away from a newer candidate draft");

  await page.getByLabel("Task source", { exact: true }).selectOption("generate");
  await page.getByLabel("Split output directory", { exact: true }).fill("/synthetic/delayed-split");
  const sawSplit = new Promise<void>((resolve) => {
    splitSeen = resolve;
  });
  await page.getByRole("button", { name: "Create frozen split", exact: true }).click();
  await sawSplit;
  assert(heldSplit);
  await page.getByLabel("Registered environment", { exact: true }).selectOption("beta");
  await page.getByLabel("Task source", { exact: true }).waitFor();
  const oldSplit = split("alpha");
  await heldSplit.fulfill({
    json: {
      out: "/synthetic/delayed-split",
      manifest: oldSplit.manifest,
      taskFiles: Object.fromEntries(
        (["evolve", "gate", "final"] as const).map((partition) => [
          partition,
          {
            content: oldSplit.content[partition],
            sha256: oldSplit.manifest.files[partition].sha256,
            frozen: { partition, manifest: oldSplit.manifest },
          },
        ]),
      ),
    },
  });
  await page.waitForTimeout(100);
  assert.equal(await page.getByText("Frozen gate partition", { exact: true }).count(), 0);
  assert.equal(await advance().isDisabled(), true);
  assert.equal(
    await page.getByLabel("Registered environment", { exact: true }).inputValue(),
    "beta",
  );
  checks.push(
    "A delayed split for the previous environment cannot populate the new environment's candidate task draft",
  );

  await page.getByLabel("Registered environment", { exact: true }).selectOption("undeclared");
  await importTasks(page, "undeclared");
  await advance().click();
  await chooseAgent();
  assert.equal(await page.getByText(/does not accept CLI instruction bundles/).count(), 0);
  await advance().click();
  assert.equal(
    await page.getByRole("button", { name: "Start evaluation", exact: true }).isEnabled(),
    true,
  );
  assert.equal(submissions.length, 2);
  checks.push(
    "An adapter without capabilities declarations can review a CLI candidate using normal compatibility checks, without auto-submission",
  );

  const blockedContext = await browser.newContext();
  await blockedContext.addInitScript(() =>
    Object.defineProperty(window, "sessionStorage", {
      configurable: true,
      get: () => {
        throw new DOMException("Synthetic blocked storage", "SecurityError");
      },
    }),
  );
  const blocked = await blockedContext.newPage();
  await mock(blocked);
  await blocked.goto(`${base}${capturedCandidateHref(capture)}`);
  await blocked.getByText(/Browser draft storage is unavailable/).waitFor();
  await blocked.getByLabel("Registered environment", { exact: true }).selectOption("alpha");
  await importTasks(blocked, "alpha");
  await advance(blocked).click();
  await chooseAgent(blocked);
  await blocked.reload();
  await blocked.getByLabel("Candidate bundle directory", { exact: true }).waitFor();
  assert.equal(
    await blocked.getByLabel("Candidate bundle directory", { exact: true }).inputValue(),
    capture.directory,
  );
  assert.equal(await advance(blocked).isDisabled(), true);
  await importTasks(blocked, "alpha");
  await advance(blocked).click();
  assert.equal(await blocked.getByLabel("CLI Agent", { exact: true }).inputValue(), "");
  assert.equal(await advance(blocked).isDisabled(), true);
  await blockedContext.close();
  checks.push(
    "Blocked browser storage retains the candidate URL and requires tasks and Agent selection again after refresh",
  );
  assert.deepEqual(errors, []);
  assert.deepEqual(unexpected, []);
  await writeFile(
    join(output, "checks.json"),
    JSON.stringify({ kind: "synthetic-api-real-chromium", checks, errors, unexpected }, null, 2),
  );
  console.log(JSON.stringify({ output, checks }, null, 2));
} finally {
  await browser.close();
  await server.close();
}
