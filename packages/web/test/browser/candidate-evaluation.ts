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
import { scenarioEvaluationHref } from "../../src/pages/bench/scenario-evaluation-context.ts";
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
const scenario = { benchmark: "scenario", digest: "d".repeat(64) };
const secondScenario = { ...scenario, digest: "e".repeat(64) };
const scenarioReview = `sha256:${"f".repeat(64)}`;
const secondReview = `sha256:${"9".repeat(64)}`;
let currentScenario = scenario.digest;
let currentScenarioReview = scenarioReview;
let missingScenarioReview = false;
let holdScenarioInfo = false;
let heldScenarioInfo: Route | undefined;
let heldScenarioBody: unknown;
let scenarioInfoSeen = () => {};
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
let loseSubmission = false;
let saveLostSubmission = false;
let conflictSubmission = false;
const requestJobs = new Map<string, BenchJob>();
const lookupIds: string[] = [];
let delayedLookupId = "";
let heldLookup: Route | undefined;
let lookupSeen = () => {};
const submissionFolders: string[] = [];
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
      body = {
        benchmarks: ["alpha", "beta", "native-policy", "undeclared", "scenario"].map(registration),
      };
    else if (path.endsWith("/benchmarks/scenario/tasks")) {
      body = {
        tasks,
        metrics: [],
        capabilities: { ...caps, conditions: { scenarioDigest: currentScenario } },
        registration: {
          ...registration("scenario"),
          adapter: "scenario",
          config: { digest: currentScenario },
        },
        ...(missingScenarioReview ? {} : { benchmarkDigest: currentScenarioReview }),
      };
      if (holdScenarioInfo) {
        holdScenarioInfo = false;
        heldScenarioInfo = route;
        heldScenarioBody = body;
        scenarioInfoSeen();
        return;
      }
    } else if (path.endsWith("/tasks"))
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
    } else if (path.startsWith("/api/v1/bench/submissions/")) {
      const requestId = path.slice("/api/v1/bench/submissions/".length);
      lookupIds.push(requestId);
      if (requestId === delayedLookupId) {
        heldLookup = route;
        lookupSeen();
        return;
      }
      body = { job: requestJobs.get(requestId) ?? null };
    } else if (path.endsWith("/bench/jobs")) {
      if (route.request().method() === "POST") {
        const submitted = route.request().postDataJSON() as BenchJobSubmissionInput;
        submissions.push(submitted);
        submissionFolders.push(url.searchParams.get("folder") ?? "");
        if (holdSubmission) {
          heldSubmission = route;
          submissionSeen();
          return;
        }
        if (conflictSubmission)
          return route.fulfill({ status: 409, json: { error: "Synthetic request conflict" } });
        if (
          submitted.benchmark === "scenario" &&
          submitted.expectedBenchmarkDigest &&
          submitted.expectedBenchmarkDigest !== currentScenarioReview
        )
          return route.fulfill({
            status: 400,
            json: { error: "Synthetic environment changed since review" },
          });
        if (loseSubmission) {
          if (saveLostSubmission) {
            assert(submitted.requestId);
            requestJobs.set(submitted.requestId, { ...source, id: `saved-${submissions.length}` });
          }
          return route.abort("failed");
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
  const candidateRecoveryUrl = page.url();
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

  holdSubmission = false;
  const frozenCandidateBody = submissions[0];
  await page.goto(candidateRecoveryUrl);
  await page.getByRole("button", { name: "Retry same request", exact: true }).click();
  await page.getByRole("alert").filter({ hasText: "Synthetic bundle digest mismatch" }).waitFor();
  assert.deepEqual(submissions.at(-1), frozenCandidateBody);
  assert.equal(new URL(page.url()).searchParams.get("requestId"), frozenCandidateBody?.requestId);
  await page.getByRole("link", { name: "Review original setup", exact: true }).click();
  await page.getByText("Frozen gate partition", { exact: true }).waitFor();
  assert.equal(new URL(page.url()).searchParams.has("requestId"), false);
  assert.equal(
    await page.getByLabel("Candidate bundle directory", { exact: true }).inputValue(),
    capture.directory,
  );
  checks.push(
    "Candidate retry preserves the exact frozen task bytes, digest guards and request ID; reviewing its setup never submits",
  );

  loseSubmission = true;
  const setupOrdinary = async (target = page, folder = "original/folder") => {
    await target.goto(`${base}/bench/new?benchmark=alpha`);
    await target.getByLabel("Task source", { exact: true }).selectOption("manual");
    await advance(target).click();
    await advance(target).click();
    await target.getByLabel("Folder", { exact: true }).fill(folder);
  };
  const requestId = (target = page) => {
    const id = new URL(target.url()).searchParams.get("requestId");
    assert(id);
    return id;
  };
  const recovery = (target = page) =>
    target.getByRole("region", { name: "Evaluation request recovery", exact: true });

  saveLostSubmission = true;
  await setupOrdinary();
  await page.getByRole("button", { name: "Start evaluation", exact: true }).click();
  await recovery().getByRole("alert").waitFor();
  const savedRequest = requestId();
  const afterSavedStart = submissions.length;
  assert.equal(submissions.at(-1)?.requestId, savedRequest);
  await page.reload();
  await page.getByText("Evaluation found", { exact: true }).waitFor();
  assert.equal(submissions.length, afterSavedStart);
  assert.equal(lookupIds.at(-1), savedRequest);
  const savedJob = requestJobs.get(savedRequest);
  assert(savedJob);
  assert.equal(
    await page.getByRole("link", { name: "Open evaluation", exact: true }).getAttribute("href"),
    `/bench/${savedJob.id}`,
  );
  await page.waitForURL((url) => url.searchParams.get("requestJob") === savedJob.id);
  await page.screenshot({ path: join(output, "evaluation-recovered-mobile.png"), fullPage: true });
  checks.push(
    "A lost POST response recovers its exact durable evaluation on refresh using GET only",
  );

  requestJobs.delete(savedRequest);
  await page.getByRole("button", { name: "Check result", exact: true }).click();
  await page.getByText("Evaluation no longer available", { exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Retry same request" }).count(), 0);
  await page.reload();
  await page.getByText("Evaluation no longer available", { exact: true }).waitFor();
  assert.equal(submissions.length, afterSavedStart);
  checks.push(
    "A previously confirmed evaluation that was deleted or consolidated cannot be resubmitted, including after refresh",
  );

  saveLostSubmission = false;
  await setupOrdinary(page, "original/frozen-folder");
  await page.getByRole("button", { name: "Start evaluation", exact: true }).click();
  await page.getByRole("button", { name: "Retry same request", exact: true }).waitFor();
  const unknownRequest = requestId();
  const originalBody = submissions.at(-1);
  const originalFolder = submissionFolders.at(-1);
  const recoveryUrl = page.url();
  assert(originalBody);
  await setupOrdinary(page, "later/edited-folder");
  await page.goto(recoveryUrl);
  await page.getByRole("button", { name: "Retry same request", exact: true }).click();
  await recovery().getByRole("alert").waitFor();
  assert.deepEqual(submissions.at(-1), originalBody);
  assert.equal(submissionFolders.at(-1), originalFolder);
  assert.equal(requestId(), unknownRequest);
  checks.push(
    "Explicit retry sends the original request ID, body and folder after navigating through a later edited setup",
  );

  await page.evaluate(
    (id) => sessionStorage.removeItem(`orbit.evaluation-submission.v1:${id}`),
    unknownRequest,
  );
  const beforeMissingRefresh = submissions.length;
  await page.reload();
  await page.getByText(/Only result lookup is available/).waitFor();
  assert.equal(await page.getByRole("button", { name: "Retry same request" }).count(), 0);
  await page.getByRole("button", { name: "Check result", exact: true }).click();
  assert.equal(submissions.length, beforeMissingRefresh);
  assert.equal(requestId(), unknownRequest);
  checks.push(
    "A missing frozen request body permits lookup only and never rebuilds an empty or all-task evaluation",
  );

  for (const failure of ["blocked", "quota"] as const) {
    const failedStorageContext = await browser.newContext();
    await failedStorageContext.addInitScript((kind) => {
      if (kind === "blocked")
        Object.defineProperty(window, "sessionStorage", {
          configurable: true,
          get: () => {
            throw new DOMException("Synthetic blocked storage", "SecurityError");
          },
        });
      else
        Storage.prototype.setItem = () => {
          throw new DOMException("Synthetic quota failure", "QuotaExceededError");
        };
    }, failure);
    const failedStorage = await failedStorageContext.newPage();
    await mock(failedStorage);
    await setupOrdinary(failedStorage);
    await failedStorage.getByRole("button", { name: "Start evaluation", exact: true }).click();
    await failedStorage.getByText(/You can retry the original inputs while/).waitFor();
    const liveBody = submissions.at(-1);
    const liveRequest = requestId(failedStorage);
    await failedStorage.getByRole("button", { name: "Retry same request", exact: true }).click();
    await recovery(failedStorage).getByRole("alert").waitFor();
    assert.deepEqual(submissions.at(-1), liveBody);
    const beforeReload: number = submissions.length;
    await failedStorage.reload();
    await failedStorage.getByText(/Only result lookup is available/).waitFor();
    assert.equal(
      await failedStorage.getByRole("button", { name: "Retry same request" }).count(),
      0,
    );
    assert.equal(requestId(failedStorage), liveRequest);
    assert.equal(submissions.length, beforeReload);
    await failedStorageContext.close();
    checks.push(
      `${failure} storage permits exact in-memory retry but becomes lookup-only after refresh`,
    );
  }

  await setupOrdinary();
  holdSubmission = true;
  const ordinarySeen = new Promise<void>((resolve) => {
    submissionSeen = resolve;
  });
  await page.getByRole("button", { name: "Start evaluation", exact: true }).click();
  await ordinarySeen;
  assert(heldSubmission);
  const ordinaryRequest = requestId();
  await page.evaluate(() => {
    history.pushState(null, "", "/bench/new?benchmark=beta");
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
  await page.getByLabel("Registered environment", { exact: true }).waitFor();
  await heldSubmission.fulfill({ json: { ...source, id: "late-ordinary" } });
  await page.waitForTimeout(100);
  assert.equal(new URL(page.url()).searchParams.get("benchmark"), "beta");
  assert.equal(new URL(page.url()).searchParams.has("requestId"), false);
  await page.goto(`${base}/bench/new?requestId=${ordinaryRequest}`);
  await page.getByText("Evaluation no longer available", { exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Retry same request" }).count(), 0);
  checks.push(
    "A late ordinary success cannot leave a newer setup and its receipt still prevents replay",
  );

  delayedLookupId = "00000000-0000-4000-8000-000000000010";
  const newerLookupId = "00000000-0000-4000-8000-000000000011";
  const sawLookup = new Promise<void>((resolve) => {
    lookupSeen = resolve;
  });
  await page.goto(`${base}/bench/new?requestId=${delayedLookupId}`);
  await sawLookup;
  assert(heldLookup);
  await page.evaluate((id) => {
    history.pushState(null, "", `/bench/new?requestId=${id}`);
    window.dispatchEvent(new PopStateEvent("popstate"));
  }, newerLookupId);
  await page.getByText(/Only result lookup is available/).waitFor();
  await heldLookup.fulfill({ json: { job: { ...source, id: "old-lookup" } } });
  await page.waitForTimeout(100);
  assert.equal(requestId(), newerLookupId);
  assert.equal(new URL(page.url()).searchParams.has("requestJob"), false);
  assert.equal(await page.getByRole("link", { name: "Open evaluation", exact: true }).count(), 0);
  delayedLookupId = "";
  checks.push("A late result lookup cannot update a different request or its URL receipt");

  await page.goto(`${base}${capturedCandidateHref(capture)}`);
  await page.getByText("Frozen gate partition", { exact: true }).waitFor();
  await advance().click();
  await advance().click();
  const olderCandidateSeen = new Promise<void>((resolve) => {
    submissionSeen = resolve;
  });
  await page.getByRole("button", { name: "Start evaluation", exact: true }).click();
  await olderCandidateSeen;
  const olderCandidateRoute = heldSubmission;
  assert(olderCandidateRoute);
  const olderCandidateRequest = requestId();
  await page.getByRole("link", { name: "Review original setup", exact: true }).click();
  await page.getByText("Frozen gate partition", { exact: true }).waitFor();
  await advance().click();
  await advance().click();
  const newerCandidateSeen = new Promise<void>((resolve) => {
    submissionSeen = resolve;
  });
  await page.getByRole("button", { name: "Start evaluation", exact: true }).click();
  await newerCandidateSeen;
  const newerCandidateRoute = heldSubmission;
  assert(newerCandidateRoute);
  const newerCandidateRequest = requestId();
  assert.notEqual(newerCandidateRequest, olderCandidateRequest);
  await olderCandidateRoute.fulfill({ json: { ...source, id: "older-same-candidate" } });
  await page.waitForTimeout(100);
  assert.equal(requestId(), newerCandidateRequest);
  assert.equal(new URL(page.url()).searchParams.has("requestJob"), false);
  await page.getByText("Submitting evaluation", { exact: true }).waitFor();
  await newerCandidateRoute.fulfill({ status: 400, json: { error: "Synthetic newer rejection" } });
  await page.getByRole("alert").filter({ hasText: "Synthetic newer rejection" }).waitFor();
  checks.push(
    "Two explicit Starts for the same candidate keep separate IDs; an older success cannot replace the newer request",
  );

  holdSubmission = false;
  conflictSubmission = true;
  await setupOrdinary();
  await page.getByRole("button", { name: "Start evaluation", exact: true }).click();
  await page.getByText(/The daemon rejected reuse of this request ID/).waitFor();
  assert.equal(await page.getByRole("button", { name: "Retry same request" }).count(), 0);
  checks.push(
    "A request conflict offers lookup without replacing the frozen request or generating a new key",
  );
  conflictSubmission = false;

  const beforeInvalid = submissions.length;
  await page.goto(`${base}/bench/new?requestId=invalid&benchmark=alpha`);
  await page.getByText("Evaluation request cannot be recovered", { exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Start evaluation" }).count(), 0);
  assert.equal(submissions.length, beforeInvalid);
  checks.push("An invalid request link is blocked instead of silently opening a fresh evaluation");

  const beforeScenario = submissions.length;
  currentScenario = secondScenario.digest;
  currentScenarioReview = secondReview;
  await page.goto(`${base}${scenarioEvaluationHref(scenario)}`);
  await page
    .getByRole("alert")
    .filter({ hasText: "cannot be verified as the selected scenario version" })
    .waitFor();
  assert(await advance().isDisabled());
  assert(await page.getByLabel("Registered environment", { exact: true }).isDisabled());
  assert.equal(
    await page.getByLabel("Registered environment", { exact: true }).inputValue(),
    scenario.benchmark,
  );
  assert.equal(submissions.length, beforeScenario);
  currentScenario = scenario.digest;
  currentScenarioReview = scenarioReview;
  missingScenarioReview = true;
  await page.getByRole("button", { name: "Recheck scenario version", exact: true }).click();
  await page
    .getByRole("alert")
    .filter({ hasText: "environment review digest is unavailable" })
    .waitFor();
  assert(await advance().isDisabled());
  missingScenarioReview = false;
  await page.getByRole("button", { name: "Recheck scenario version", exact: true }).click();
  await page.getByRole("button", { name: "Recheck scenario version", exact: true }).waitFor();
  await advance().click();
  await advance().click();
  await page.locator(".page").evaluate((element) => {
    element.scrollTop = 0;
  });
  await page.screenshot({ path: join(output, "scenario-version-mobile.png"), fullPage: true });
  const scenarioOverflow = await page.locator(".page").evaluate((element) =>
    [...element.querySelectorAll("*")]
      .filter(
        (item) => item.getBoundingClientRect().right > element.getBoundingClientRect().right + 1,
      )
      .slice(0, 12)
      .map((item) => `${item.tagName}.${item.className}: ${item.textContent?.slice(0, 70)}`),
  );
  assert(
    await page
      .locator(".page")
      .evaluate((element) => element.scrollWidth <= element.clientWidth + 1),
    `${output}: ${JSON.stringify(scenarioOverflow)}`,
  );
  checks.push(
    "A scenario handoff fixes its registration name and blocks changed versions or missing environment review digests, including at 390px",
  );

  currentScenario = secondScenario.digest;
  currentScenarioReview = secondReview;
  await page.getByRole("button", { name: "Start evaluation", exact: true }).click();
  await recovery()
    .getByRole("alert")
    .filter({ hasText: "environment changed since review" })
    .waitFor();
  const scenarioBody = submissions.at(-1);
  assert(scenarioBody);
  assert.equal(scenarioBody.benchmark, scenario.benchmark);
  assert.equal(scenarioBody.expectedBenchmarkDigest, scenarioReview);
  const scenarioRequest = requestId();
  const beforeScenarioRefresh = submissions.length;
  await page.reload();
  await recovery().getByRole("button", { name: "Retry same request", exact: true }).waitFor();
  assert.equal(submissions.length, beforeScenarioRefresh);
  assert.equal(requestId(), scenarioRequest);
  await recovery().getByRole("button", { name: "Retry same request", exact: true }).click();
  await recovery()
    .getByRole("alert")
    .filter({ hasText: "environment changed since review" })
    .waitFor();
  assert.deepEqual(submissions.at(-1), scenarioBody);
  await page.getByRole("link", { name: "Review original setup", exact: true }).click();
  await page
    .getByRole("alert")
    .filter({ hasText: "cannot be verified as the selected scenario version" })
    .waitFor();
  assert.equal(new URL(page.url()).searchParams.get("scenarioDigest"), scenario.digest);
  await page.getByRole("link", { name: "Open ordinary setup", exact: true }).click();
  await page.getByLabel("Registered environment", { exact: true }).waitFor();
  assert.equal(new URL(page.url()).searchParams.has("scenarioDigest"), false);
  assert(await page.getByLabel("Registered environment", { exact: true }).isEnabled());
  checks.push(
    "Ordinary scenario evaluations send the reviewed environment guard; drift rejection and exact retry preserve D1 until explicit opt-out",
  );

  currentScenario = scenario.digest;
  currentScenarioReview = scenarioReview;
  holdScenarioInfo = true;
  const sawScenarioInfo = new Promise<void>((resolve) => {
    scenarioInfoSeen = resolve;
  });
  await page.goto(`${base}${scenarioEvaluationHref(scenario)}`);
  await sawScenarioInfo;
  assert(heldScenarioInfo);
  currentScenario = secondScenario.digest;
  currentScenarioReview = secondReview;
  await page.evaluate((href) => {
    history.pushState(null, "", href);
    window.dispatchEvent(new PopStateEvent("popstate"));
  }, scenarioEvaluationHref(secondScenario));
  await advance().click();
  await heldScenarioInfo.fulfill({ json: heldScenarioBody });
  await advance().click();
  assert.equal(new URL(page.url()).searchParams.get("scenarioDigest"), secondScenario.digest);
  assert.equal(
    await page.getByRole("alert").filter({ hasText: "selected scenario version" }).count(),
    0,
  );
  await page.getByRole("button", { name: "Start evaluation", exact: true }).click();
  await recovery().getByRole("alert").waitFor();
  assert.equal(submissions.at(-1)?.expectedBenchmarkDigest, secondReview);
  checks.push(
    "A delayed D1 info response cannot overwrite D2 context or its submitted guard under the same registration name",
  );

  currentScenario = scenario.digest;
  currentScenarioReview = scenarioReview;
  const candidateScenarioHref = scenarioEvaluationHref(scenario, capturedCandidateHref(capture));
  await page.goto(`${base}${candidateScenarioHref}&from=source&parent=123456789012`);
  await page.getByRole("alert").filter({ hasText: "cannot be combined" }).waitFor();
  const pinnedCandidateLink = await page
    .getByRole("link", { name: "Open candidate setup", exact: true })
    .getAttribute("href");
  assert(pinnedCandidateLink);
  assert.equal(
    new URL(pinnedCandidateLink, base).searchParams.get("scenarioDigest"),
    scenario.digest,
  );
  await page.getByRole("link", { name: "Open candidate setup", exact: true }).click();
  await page.getByLabel("Registered environment", { exact: true }).waitFor();
  assert.equal(
    await page.getByLabel("Registered environment", { exact: true }).inputValue(),
    "scenario",
  );
  await importTasks(page, "scenario");
  await advance().click();
  assert.equal(await page.getByLabel("CLI Agent", { exact: true }).inputValue(), "");
  await chooseAgent();
  await page.getByLabel("Name", { exact: true }).fill("pinned-candidate");
  await page.reload();
  await page.getByText("Frozen gate partition", { exact: true }).waitFor();
  await advance().click();
  assert.equal(await page.getByLabel("Name", { exact: true }).inputValue(), "pinned-candidate");
  currentScenario = secondScenario.digest;
  currentScenarioReview = secondReview;
  await page.goto(
    `${base}${scenarioEvaluationHref(secondScenario, capturedCandidateHref(capture))}`,
  );
  await page.getByLabel("Task source", { exact: true }).waitFor();
  assert.equal(await page.getByText("Frozen gate partition", { exact: true }).count(), 0);
  assert(await advance().isDisabled());
  await importTasks(page, "scenario");
  await advance().click();
  assert.equal(await page.getByLabel("CLI Agent", { exact: true }).inputValue(), "");
  assert.equal(await page.getByLabel("Name", { exact: true }).inputValue(), "candidate");
  checks.push(
    "Choosing a candidate from a conflict retains the scenario constraint; candidate and task drafts are isolated across scenario versions",
  );

  currentScenario = scenario.digest;
  currentScenarioReview = scenarioReview;
  await page.goto(`${base}${candidateScenarioHref}`);
  await page.getByText("Frozen gate partition", { exact: true }).waitFor();
  await advance().click();
  await advance().click();
  saveLostSubmission = true;
  await page.getByRole("button", { name: "Start evaluation", exact: true }).click();
  await recovery().getByRole("alert").waitFor();
  const boundCandidateBody = submissions.at(-1);
  assert(boundCandidateBody);
  assert.deepEqual(boundCandidateBody.expectedBundleDigests, {
    "pinned-candidate": capture.bundleDigest,
  });
  assert.equal(boundCandidateBody.expectedBenchmarkDigest, scenarioReview);
  const boundCandidateRequest = requestId();
  const beforeBoundRefresh = submissions.length;
  currentScenario = secondScenario.digest;
  currentScenarioReview = secondReview;
  await page.reload();
  await page.getByText("Evaluation found", { exact: true }).waitFor();
  assert.equal(submissions.length, beforeBoundRefresh);
  await page.goto(`${base}/bench/new?requestId=${boundCandidateRequest}&scenarioDigest=invalid`);
  await page.getByText("Evaluation found", { exact: true }).waitFor();
  assert.equal(
    await page.getByText("Scenario version cannot be identified", { exact: true }).count(),
    0,
  );
  checks.push(
    "Candidate submissions preserve both bundle and environment guards; accepted-request lookup takes priority over changed or invalid scenario links",
  );
  saveLostSubmission = false;

  currentScenario = scenario.digest;
  currentScenarioReview = scenarioReview;
  await page.goto(`${base}${scenarioEvaluationHref(scenario)}&from=source`);
  await page.getByRole("alert").filter({ hasText: "copied evaluation uses alpha" }).waitFor();
  await page.getByRole("link", { name: "Open scenario setup", exact: true }).click();
  await page.getByLabel("Registered environment", { exact: true }).waitFor();
  assert.equal(
    await page.getByLabel("Registered environment", { exact: true }).inputValue(),
    "scenario",
  );
  assert.equal(new URL(page.url()).searchParams.has("from"), false);
  assert.equal(new URL(page.url()).searchParams.get("scenarioDigest"), scenario.digest);
  checks.push(
    "A copied evaluation from another environment cannot override the pinned scenario name without an explicit context choice",
  );

  const constrainedStorage = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await constrainedStorage.addInitScript(() =>
    Object.defineProperty(window, "sessionStorage", {
      configurable: true,
      get: () => {
        throw new DOMException("Synthetic blocked storage", "SecurityError");
      },
    }),
  );
  const constrained = await constrainedStorage.newPage();
  await mock(constrained);
  await constrained.goto(`${base}${scenarioEvaluationHref(scenario)}`);
  await constrained.getByLabel("Registered environment", { exact: true }).waitFor();
  assert(await constrained.getByLabel("Registered environment", { exact: true }).isDisabled());
  currentScenario = secondScenario.digest;
  currentScenarioReview = secondReview;
  await constrained.reload();
  await constrained
    .getByRole("alert")
    .filter({ hasText: "cannot be verified as the selected scenario version" })
    .waitFor();
  assert.equal(new URL(constrained.url()).searchParams.get("scenarioDigest"), scenario.digest);
  assert(await advance(constrained).isDisabled());
  await constrainedStorage.close();
  checks.push(
    "The scenario version constraint survives blocked storage and refresh, and still blocks same-name replacement",
  );

  await page.goto(`${base}/bench/new?benchmark=scenario&scenarioDigest=invalid`);
  await page.getByText("Scenario version cannot be identified", { exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Continue", exact: true }).count(), 0);
  checks.push(
    "Malformed scenario contexts require explicit opt-out instead of silently opening unrestricted setup",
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
