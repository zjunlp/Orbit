// Real browser interactions against explicit synthetic API fixtures, not an RSI experiment.
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  CurriculumEvidence,
  CurriculumEvidenceInput,
  CurriculumOptions,
  CurriculumPlan,
} from "@zjunlp/orbit/contracts";
import { chromium } from "playwright-core";
import { createServer } from "vite";
import {
  curriculumEditorFixture,
  curriculumGateFixture,
  curriculumViewFixture,
} from "../fixtures/curriculum.ts";

const output = await mkdtemp(join(tmpdir(), "orbit-curriculum-fixture-browser-"));
const data = curriculumViewFixture();
const options: CurriculumOptions = { reports: [], policies: [] };
const key = (job: string) => `${job}@1:candidate`;
const firstStage = data.plan.stages[0];
const firstInput = data.plan.input.stages[0];
const firstChain = data.next[0];
const firstCell = data.comparison[0];
assert(firstStage && firstInput && firstChain && firstCell);
for (const id of ["a", "b"]) {
  const registration = `practice-${id}`;
  const benchmark = `canonical-${id}`;
  for (const partition of ["evolve", "gate", "final"] as const) {
    options.reports.push({
      ref: { job: `${registration}-${partition}`, revision: 1, method: "candidate" },
      benchmark,
      registration,
      name: `${registration} ${partition} baseline`,
      revision: data.plan.initial.revision,
      tasks: 40,
      validTasks: 40,
      taskFile: id.repeat(64),
      partition,
      createdAt: data.plan.createdAt,
    });
  }
  options.policies.push({
    id: `policy-${id}`,
    policy: {
      ...firstInput.policy,
      gate: { benchmark, tasks: { file: `${id}-gate.txt`, sha256: id.repeat(64) } },
    },
  });
}
data.plan.stages = ["a", "b"].map((id) => {
  const snapshot = structuredClone(firstStage);
  snapshot.id = id;
  snapshot.evidence.job.id = `practice-${id}-evolve`;
  snapshot.evidence.job.spec.benchmark = `practice-${id}`;
  const admission = structuredClone(snapshot.evidence);
  admission.job.id = `practice-${id}-gate`;
  snapshot.admission = [{ set: "gate", evidence: admission }];
  return snapshot;
});
data.next = [
  {
    ...firstChain,
    order: "a-then-b",
    benchmark: "canonical-b",
    template: data.plan.stages[1]?.evidence ?? null,
  },
  {
    ...firstChain,
    order: "b-then-a",
    benchmark: "canonical-a",
    template: data.plan.stages[0]?.evidence ?? null,
  },
];
data.comparison = data.next.map((chain) => ({ ...firstCell, order: chain.order }));
const partialBaseline = options.reports.find((report) => report.ref.job === "practice-a-final");
assert(partialBaseline);
options.reports.push({
  ...partialBaseline,
  ref: { ...partialBaseline.ref, job: "incomplete-baseline" },
  name: "Incomplete baseline",
  validTasks: 39,
});
let frozen: CurriculumPlan["input"] | null = null;
let releaseFreeze: () => void = () => undefined;
let freezeObserved: () => void = () => undefined;
const freezeHeld = new Promise<void>((resolve) => {
  releaseFreeze = resolve;
});
const freezeSeen = new Promise<void>((resolve) => {
  freezeObserved = resolve;
});
const oldEditor = curriculumEditorFixture("Old-Editor-ABC", {
  "editor-model": "fixture-editor",
  "evolve-job": "practice-b-evolve",
});
const oldGate = curriculumGateFixture("Old-Gate-ABC");
oldGate.policy = options.policies[1]?.policy ?? oldGate.policy;
oldGate.verdict.decision = "accept";
const rejectedGate = structuredClone(oldGate);
rejectedGate.id = "Old-Gate-Rejected";
rejectedGate.verdict.decision = "reject";
const nextEditor = curriculumEditorFixture("Old-Next-Editor", {
  "editor-model": "fixture-editor",
  "evolve-parent": oldGate.verdict.inputs.child,
  "evolve-job": "practice-b-child",
});
const recentRuns = Array.from({ length: 1000 }, (_, i) => ({
  ...oldEditor,
  id: `recent-solve-${i}`,
  spec: { ...oldEditor.spec, tags: {} },
}));
const recentGates = Array.from({ length: 100 }, (_, i) => ({
  ...oldGate,
  id: `recent-gate-${i}`,
  policy: { ...oldGate.policy, gate: { ...oldGate.policy.gate, benchmark: "another-benchmark" } },
}));
let releaseGate: () => void = () => undefined;
let gateObserved: () => void = () => undefined;
const gateHeld = new Promise<void>((resolve) => {
  releaseGate = resolve;
});
const gateSeen = new Promise<void>((resolve) => {
  gateObserved = resolve;
});
const attached: CurriculumEvidenceInput[] = [];
let holdEvidence: { seen: () => void; gate: Promise<void> } | null = null;
let evidenceStored: (() => void) | null = null;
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
const context = await browser.newContext({
  viewport: { width: 1440, height: 1000 },
  permissions: ["clipboard-read", "clipboard-write"],
});
const page = await context.newPage();
page.setDefaultTimeout(15000);
const errors: string[] = [];
const unexpected: string[] = [];
page.on("pageerror", (error) => errors.push(error.message));
await page.route("**/api/v1/**", async (route) => {
  const path = new URL(route.request().url()).pathname;
  let body: unknown;
  if (path === "/api/v1/stream") {
    await route.fulfill({ status: 200, contentType: "text/event-stream", body: ": fixture\n\n" });
    return;
  }
  if (path === "/api/v1/runs") body = { runs: recentRuns, next: null };
  else if (path === "/api/v1/bench/gates") body = { records: recentGates };
  else if (path === `/api/v1/runs/${oldEditor.id}`) body = oldEditor;
  else if (path === `/api/v1/runs/${nextEditor.id}`) body = nextEditor;
  else if (path === "/api/v1/runs/wrong-parent")
    body = {
      ...oldEditor,
      id: "wrong-parent",
      spec: { ...oldEditor.spec, tags: { ...oldEditor.spec.tags, "evolve-parent": "wrong" } },
    };
  else if (path === `/api/v1/bench/gates/${oldGate.id}`) body = oldGate;
  else if (path === `/api/v1/bench/gates/${rejectedGate.id}`) body = rejectedGate;
  else if (path === "/api/v1/bench/gates/Delayed-Gate") {
    gateObserved();
    await gateHeld;
    body = { ...rejectedGate, id: "Delayed-Gate" };
  } else if (path === "/api/v1/bench/gates/missing-gate") {
    await route.fulfill({ status: 404, json: { error: "Gate record not found" } });
    return;
  } else if (path === "/api/v1/bench/curricula/plan/evidence") {
    const input = route.request().postDataJSON() as CurriculumEvidenceInput;
    attached.push(input);
    if (holdEvidence) {
      const pending = holdEvidence;
      holdEvidence = null;
      pending.seen();
      await pending.gate;
    }
    evidenceStored?.();
    evidenceStored = null;
    body = { id: "fixture-attached" };
  } else if (path === "/api/v1/health") body = { ok: true };
  else if (path === "/api/v1/benchmarks")
    body = {
      benchmarks: ["a", "b"].map((id) => ({
        name: `practice-${id}`,
        labels: { identity: { name: `Practice ${id.toUpperCase()}` } },
      })),
    };
  else if (path === "/api/v1/bench/curricula/options") body = options;
  else if (path === "/api/v1/bench/curricula/plan") body = data;
  else if (path === "/api/v1/bench/curricula") {
    if (route.request().method() === "POST") {
      frozen = route.request().postDataJSON() as CurriculumPlan["input"];
      data.plan.input = frozen;
      data.next = data.next.map((chain) => {
        const id = data.plan.input.orders.find((order) => order.id === chain.order)?.stages[0];
        const stage = data.plan.input.stages.find((stage) => stage.id === id);
        assert(stage);
        return {
          ...chain,
          benchmark: stage.policy.gate.benchmark,
          policy: stage.policy,
          rounds: stage.rounds,
          tokens: stage.tokens,
          template: data.plan.stages.find((stage) => stage.id === id)?.evidence ?? null,
        };
      });
      freezeObserved();
      await freezeHeld;
      body = data.plan;
    } else body = { plans: frozen ? [data.plan] : [] };
  } else {
    unexpected.push(path);
    await route.fulfill({ status: 404, json: { error: "Unexpected synthetic fixture request" } });
    return;
  }
  await route.fulfill({ status: 200, json: body });
});
const checks: string[] = [];
try {
  await page.goto(`http://127.0.0.1:${address.port}/evolution?tab=order`);
  await page.getByRole("button", { name: "Set up orders", exact: true }).click();
  await page.getByRole("navigation", { name: "Comparison setup" }).waitFor();
  await page.getByLabel("Common starting configuration").selectOption(key("practice-a-evolve"));
  assert.equal(
    await page
      .getByLabel("Held-out baseline 1")
      .locator('option[value="incomplete-baseline@1:candidate"]')
      .count(),
    0,
  );
  checks.push("Incomplete final baselines are excluded from the frozen baseline selector.");
  await page.getByLabel("Registered benchmark").nth(0).selectOption("practice-a");
  await page.getByLabel("Registered benchmark").nth(1).selectOption("practice-b");
  assert.equal(
    await page.getByLabel("Reuse a saved admission policy").nth(0).inputValue(),
    "policy-a",
  );
  assert.equal(
    await page.getByLabel("Reuse a saved admission policy").nth(1).inputValue(),
    "policy-b",
  );
  await page.getByLabel("Held-out baseline 1").selectOption(key("practice-a-final"));
  await page.getByLabel("Editor model", { exact: true }).fill("fixture-editor");
  await page.getByRole("button", { name: "Add reversed copy", exact: true }).click();
  await page.locator('button[aria-label^="Remove order "]').last().click();
  assert.equal(await page.locator(".curriculum-order").count(), 2);
  await page.getByRole("button", { name: "Add benchmark", exact: true }).click();
  await page.locator('button[aria-label^="Remove benchmark "]').last().click();
  assert.equal(await page.getByLabel("Registered benchmark").count(), 2);
  await page.getByRole("button", { name: "Add final dataset", exact: true }).click();
  await page.getByRole("button", { name: "Remove final dataset 2", exact: true }).click();
  assert.equal(await page.locator(".curriculum-final-editor").count(), 1);
  checks.push(
    "Accidentally added orders, benchmarks and final datasets can be removed without resetting the draft",
  );
  await page.getByRole("button", { name: "Move stage b earlier in a-then-b" }).click();
  await page.getByText("Two orders have the same sequence.", { exact: false }).waitFor();
  await page.getByRole("button", { name: "Move stage a earlier in b-then-a" }).click();
  assert.equal(
    await page.getByText("Two orders have the same sequence.", { exact: false }).count(),
    0,
  );
  await page.reload();
  await page.getByRole("button", { name: "Set up orders", exact: true }).click();
  assert.equal(
    await page.getByLabel("Editor model", { exact: true }).inputValue(),
    "fixture-editor",
  );
  assert.equal(
    await page.getByLabel("Reuse a saved admission policy").nth(0).inputValue(),
    "policy-a",
  );
  assert.match(
    await page.locator(".curriculum-order").first().locator("li").first().innerText(),
    /practice-b/,
  );
  checks.push(
    "Saved policy selection and reordered form drafts survive refresh without editing JSON",
  );
  await page.locator(".page").evaluate((element) => {
    element.scrollTop = 0;
  });
  await page.screenshot({ path: join(output, "setup-desktop.png"), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  assert(
    await page
      .locator(".page")
      .evaluate((element) => element.scrollWidth <= element.clientWidth + 1),
  );
  await page.screenshot({ path: join(output, "setup-mobile.png"), fullPage: true });
  await page.locator('a[href="#curriculum-practice"]').click();
  assert(
    await page.evaluate(() => {
      const heading = document.querySelector("#curriculum-practice h3");
      const navigation = document.querySelector(".evolution-sections");
      return (
        heading &&
        navigation &&
        heading.getBoundingClientRect().top >= navigation.getBoundingClientRect().bottom
      );
    }),
  );
  await page.screenshot({ path: join(output, "practice-mobile.png"), fullPage: true });
  checks.push(
    "Setup anchors leave the section heading visible beneath the sticky navigation on mobile",
  );
  await page.getByRole("button", { name: "Freeze comparison", exact: true }).click();
  await freezeSeen;
  assert(await page.getByLabel("Editor model", { exact: true }).isDisabled());
  await page.getByRole("button", { name: "Close editor", exact: true }).click();
  await page.getByRole("button", { name: "New comparison", exact: true }).click();
  await page.getByLabel("Name", { exact: true }).fill("New draft after freeze");
  releaseFreeze();
  await page.locator(".curriculum-plan").first().waitFor();
  assert(!new URL(page.url()).searchParams.has("curriculum"));
  assert.equal(
    await page.getByLabel("Name", { exact: true }).inputValue(),
    "New draft after freeze",
  );
  assert.equal(
    await page.evaluate(() => sessionStorage.getItem("orbit.curriculum-draft.v1:name")),
    JSON.stringify("New draft after freeze"),
  );
  checks.push(
    "A delayed freeze response preserves a newer draft and does not navigate away from it",
  );
  await page.getByRole("button", { name: "Close editor", exact: true }).click();
  await page.locator(".curriculum-plan").first().click();
  await page.waitForURL(/curriculum=plan/);
  assert(frozen);
  const submitted = frozen as CurriculumPlan["input"];
  assert.deepEqual(
    submitted.orders.map((order) => order.stages),
    [
      ["b", "a"],
      ["a", "b"],
    ],
  );
  assert.deepEqual(submitted.stages[0]?.policy, options.policies[0]?.policy);
  assert.deepEqual(submitted.stages[0]?.admission, [
    { job: "practice-a-gate", revision: 1, method: "candidate" },
  ]);
  assert.equal(submitted.stages[0]?.tokens, 200000);
  checks.push(
    "Freeze sends exact selected reports, admission policy, order and token budgets to the API fixture",
  );
  const chain = page.getByRole("region", { name: "a-then-b, replicate 1", exact: true });
  await chain.getByRole("button", { name: "Copy command" }).click();
  assert.equal(
    await page.evaluate(() => navigator.clipboard.readText()),
    "orbit bench curriculum next plan --order a-then-b --replicate 1 --json",
  );
  checks.push(
    "Copy command retrieves the exact frozen order and replicate without launching evaluations",
  );
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.locator(".page").evaluate((element) => {
    element.scrollTop = 0;
  });
  await page.screenshot({ path: join(output, "plan-desktop.png"), fullPage: true });
  const stat = { mean: 50, se: 1, ci: [48, 52] as [number, number], tasks: 4, trials: 4 };
  data.comparison = data.comparison.map((cell, i) => ({
    ...cell,
    status: i ? "unchanged" : "incomplete",
    result: stat,
    diff: i ? null : { ...stat, mean: 123.45 },
  }));
  await page.getByRole("button", { name: "Refresh evidence", exact: true }).click();
  await page.getByText("Incomplete evidence", { exact: true }).waitFor();
  await page.getByText("Baseline reused", { exact: true }).waitFor();
  assert.equal(await page.getByText("123.45", { exact: true }).count(), 0);
  await page.getByText("Provisional", { exact: true }).waitFor();
  checks.push(
    "Final matrix distinguishes incomplete evidence and shared baselines, hiding incomplete deltas",
  );
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator(".page").evaluate((element) => {
    element.scrollTop = 0;
  });
  assert(
    await page
      .locator(".page")
      .evaluate((element) => element.scrollWidth <= element.clientWidth + 1),
  );
  await page.screenshot({ path: join(output, "plan-mobile.png"), fullPage: true });
  await page.locator(".curriculum-next-action").first().scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(output, "next-action-mobile.png"), fullPage: true });
  await page.locator(".curriculum-comparison").scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(output, "matrix-mobile.png"), fullPage: true });
  checks.push(
    "Setup and frozen plan stay within the page at 390px; the result table scrolls locally",
  );
  await page.setViewportSize({ width: 1440, height: 1000 });
  const continuing = data.next[0];
  assert(continuing);
  continuing.rounds = 2;
  const training = options.reports.find((report) => report.ref.job === "practice-b-evolve");
  assert(training);
  options.reports.push({
    ...training,
    ref: { ...training.ref, job: "practice-b-child" },
    revision: oldGate.verdict.inputs.child,
  });
  await page.getByRole("button", { name: "Refresh evidence", exact: true }).click();
  await chain.getByRole("button", { name: "Attach existing stage evidence" }).click();
  const form = chain.locator(".curriculum-evidence");
  const round = form.getByRole("group", { name: "Round 1", exact: true });
  await round
    .getByLabel("Evolve report used by this editor")
    .selectOption(key("practice-b-evolve"));
  assert.equal(await round.getByLabel("Isolated editor Run").locator("option").count(), 1);
  assert.equal(await round.getByLabel("Saved admission verdict").locator("option").count(), 1);
  await round.getByText("Find editor Run by ID", { exact: true }).click();
  await round.getByLabel("editor Run ID", { exact: true }).fill("wrong-parent");
  await round.getByRole("button", { name: "Find editor Run", exact: true }).click();
  await round.getByText("The editor uses a different parent revision.", { exact: true }).waitFor();
  assert(await round.getByRole("button", { name: "Use editor Run", exact: true }).isDisabled());
  await round.getByLabel("editor Run ID", { exact: true }).fill(`  ${oldEditor.id}  `);
  await round.getByRole("button", { name: "Find editor Run", exact: true }).click();
  await round.getByRole("button", { name: "Use editor Run", exact: true }).click();
  assert.equal(await round.getByLabel("Isolated editor Run").inputValue(), oldEditor.id);
  await round.getByText("Find gate record by ID", { exact: true }).click();
  await round.getByLabel("gate record ID", { exact: true }).fill("Delayed-Gate");
  await round.getByRole("button", { name: "Find gate record", exact: true }).click();
  await gateSeen;
  await round.getByLabel("gate record ID", { exact: true }).fill(oldGate.id);
  await round.getByRole("button", { name: "Find gate record", exact: true }).click();
  await round.getByRole("button", { name: "Use gate record", exact: true }).click();
  releaseGate();
  await page.waitForResponse((response) => response.url().endsWith("/bench/gates/Delayed-Gate"));
  assert.equal(await round.getByLabel("Saved admission verdict").inputValue(), oldGate.id);
  assert.equal(
    await round.locator(".curriculum-lookup-result").filter({ hasText: "Delayed-Gate" }).count(),
    0,
  );
  checks.push(
    "Older editor and gate IDs remain selectable beyond 1000 recent Runs and 100 gates; mismatched parent metadata is rejected",
  );
  await round.getByLabel("gate record ID", { exact: true }).fill("missing-gate");
  await round.getByRole("button", { name: "Find gate record", exact: true }).click();
  await round.getByText("Gate record not found", { exact: true }).waitFor();
  assert.equal(await round.getByLabel("Saved admission verdict").inputValue(), oldGate.id);
  checks.push("A delayed lookup or a 404 does not overwrite the current evidence selection");
  await form.getByRole("button", { name: "Add round", exact: true }).click();
  const second = form.getByRole("group", { name: "Round 2", exact: true });
  await second
    .getByLabel("Evolve report used by this editor")
    .selectOption(key("practice-b-child"));
  await second.getByText("Find editor Run by ID", { exact: true }).click();
  await second.getByLabel("editor Run ID", { exact: true }).fill(nextEditor.id);
  await second.getByRole("button", { name: "Find editor Run", exact: true }).click();
  await second.getByRole("button", { name: "Use editor Run", exact: true }).click();
  await round.getByLabel("gate record ID", { exact: true }).fill(rejectedGate.id);
  await round.getByRole("button", { name: "Find gate record", exact: true }).click();
  await round.getByRole("button", { name: "Use gate record", exact: true }).click();
  assert.equal(await second.getByLabel("Evolve report used by this editor").inputValue(), "");
  assert.equal(await second.getByLabel("Isolated editor Run").inputValue(), "");
  await second.getByText("The editor uses a different parent revision.", { exact: true }).waitFor();
  assert(await second.getByRole("button", { name: "Use editor Run", exact: true }).isDisabled());
  checks.push(
    "Changing an earlier verdict revokes incompatible later-round selections and lookup results",
  );
  await form.getByLabel("Stage closure").selectOption("user-stop");
  await form.getByRole("button", { name: "Check and attach evidence", exact: true }).click();
  await form.waitFor({ state: "detached" });
  const submittedEvidence = attached[0];
  assert(submittedEvidence?.kind === "stage");
  assert.deepEqual(submittedEvidence.rounds, [
    {
      editorRun: oldEditor.id,
      training: [{ job: "practice-b-evolve", revision: 1, method: "candidate" }],
      gate: rejectedGate.id,
    },
  ]);
  continuing.status = "blocked";
  continuing.parent = { ...continuing.parent, revision: oldGate.verdict.inputs.child };
  data.evidence = [
    {
      id: "repair-old",
      curriculum: data.plan.id,
      createdAt: data.plan.createdAt,
      input: {
        ...submittedEvidence,
        extraJobs: submittedEvidence.extraJobs ?? [],
        extraRuns: submittedEvidence.extraRuns ?? [],
        rounds: [
          {
            ...submittedEvidence.rounds[0],
            editorRun: oldEditor.id,
            training: [{ job: "practice-b-evolve", revision: 1, method: "candidate" }],
            gate: oldGate.id,
          },
        ],
      },
      parent: data.plan.initial.revision,
      endpoint: oldGate.verdict.inputs.child,
      accepted: 1,
      tokens: 120,
      unknownRuns: ["pending-cost"],
      pendingJobs: [],
      complete: false,
      jobs: [],
      reports: [],
      gates: [oldGate],
      runs: [oldEditor],
    },
  ];
  await page.getByRole("button", { name: "Refresh evidence", exact: true }).click();
  await chain.getByRole("button", { name: "Correct incomplete evidence", exact: true }).click();
  const retained = chain.getByRole("group", { name: "Round 1", exact: true });
  assert.equal(await retained.getByLabel("Isolated editor Run").inputValue(), oldEditor.id);
  assert.equal(await retained.getByLabel("Saved admission verdict").inputValue(), oldGate.id);
  assert(await retained.getByLabel("Isolated editor Run").isDisabled());
  assert.match(await retained.innerText(), new RegExp(`Parent: ${data.plan.initial.revision}`));
  await page.setViewportSize({ width: 390, height: 844 });
  await retained.scrollIntoViewIfNeeded();
  assert(
    await page
      .locator(".page")
      .evaluate((element) => element.scrollWidth <= element.clientWidth + 1),
  );
  await page.screenshot({ path: join(output, "retained-evidence-mobile.png"), fullPage: true });
  checks.push(
    "Corrections retain old evidence beyond recent lists and start from the recorded stage parent, not its endpoint",
  );

  await page.setViewportSize({ width: 1440, height: 1000 });
  const finalTemplate = data.plan.finals[0];
  assert(finalTemplate);
  const finalStats = { mean: 50, se: 1, ci: [48, 52] as [number, number], tasks: 40, trials: 40 };
  const finalOptions = ["a", "b"].map((id) => {
    const baseline = options.reports.find((report) => report.ref.job === `practice-${id}-final`);
    assert(baseline);
    const result = {
      ...baseline,
      ref: { ...baseline.ref, job: `endpoint-${id}` },
      name: `Endpoint ${id}`,
    };
    options.reports.push(result);
    return { id: `final-${id}`, baseline, result };
  });
  const finalA = finalOptions[0],
    finalB = finalOptions[1];
  assert(finalA && finalB);
  const invalidOption = {
    ...finalA.result,
    ref: { ...finalA.result.ref, job: "endpoint-a-invalid" },
    validTasks: 39,
  };
  options.reports.push(
    invalidOption,
    { ...finalA.result, ref: { ...finalA.result.ref, job: "wrong-task-file" }, taskFile: "wrong" },
    { ...finalA.result, ref: { ...finalA.result.ref, job: "wrong-endpoint" }, revision: "wrong" },
  );
  data.plan.input.finals = finalOptions.map((final) => ({
    id: final.id,
    baseline: final.baseline.ref,
  }));
  data.plan.finals = finalOptions.map((final) => {
    const snapshot = structuredClone(finalTemplate);
    snapshot.id = final.id;
    snapshot.evidence.job.id = final.baseline.ref.job;
    snapshot.evidence.job.spec.benchmark = final.baseline.registration;
    snapshot.evidence.job.taskFile = {
      ...snapshot.evidence.job.taskFile,
      sha256: final.baseline.taskFile ?? "",
    };
    snapshot.evidence.report.jobId = final.baseline.ref.job;
    return snapshot;
  });
  data.evidence = [];
  data.next = data.next.map((chain) => ({
    ...chain,
    status: "final",
    stage: null,
    parent: data.plan.initial,
    reasons: [],
    instructions: ["Evaluate the fixed endpoint on the common final tasks."],
  }));
  data.comparison = data.next.flatMap((chain) =>
    finalOptions.map((final) => ({
      ...firstCell,
      order: chain.order,
      dataset: final.id,
      benchmark: final.baseline.benchmark,
      status: "not_run",
      baseline: finalStats,
      result: null,
      diff: null,
      plannedTasks: 40,
      evidence: null,
    })),
  );
  await page.getByRole("button", { name: "Refresh evidence", exact: true }).click();
  await chain.getByRole("button", { name: "Attach existing final evidence", exact: true }).click();
  const finalForm = chain.locator(".curriculum-evidence");
  assert.equal(
    await finalForm.getByLabel("Final dataset", { exact: true }).inputValue(),
    finalA.id,
  );
  const offered = await finalForm
    .getByLabel("Endpoint's final report", { exact: true })
    .locator("option")
    .evaluateAll((nodes) => nodes.map((node) => (node as HTMLOptionElement).value));
  assert(offered.includes(key("endpoint-a")));
  assert(
    !offered.includes(key("endpoint-b")) &&
      !offered.includes(key("wrong-task-file")) &&
      !offered.includes(key("wrong-endpoint")),
  );
  await finalForm
    .getByLabel("Endpoint's final report", { exact: true })
    .selectOption(key("endpoint-a"));
  let releaseEvidence = () => {};
  let evidenceObserved = () => {};
  const evidenceHeld = new Promise<void>((resolve) => {
    releaseEvidence = resolve;
  });
  const evidenceSeen = new Promise<void>((resolve) => {
    evidenceObserved = resolve;
  });
  holdEvidence = { gate: evidenceHeld, seen: evidenceObserved };
  const storedFinal: CurriculumEvidence = {
    id: "stored-final-a",
    curriculum: data.plan.id,
    createdAt: data.plan.createdAt,
    input: {
      kind: "final",
      order: "a-then-b",
      replicate: 1,
      dataset: finalA.id,
      report: finalA.result.ref,
      extraJobs: [],
      extraRuns: [],
    },
    parent: data.plan.initial.revision,
    endpoint: data.plan.initial.revision,
    accepted: 0,
    tokens: 120,
    complete: true,
    pendingJobs: [],
    unknownRuns: [],
    jobs: [],
    reports: [],
    gates: [],
    runs: [],
  };
  evidenceStored = () => {
    data.evidence = [storedFinal];
    data.comparison = data.comparison.map((cell) =>
      cell.order === "a-then-b" && cell.dataset === finalA.id
        ? {
            ...cell,
            status: "measured",
            result: finalStats,
            diff: { ...finalStats, mean: 0 },
            evidence: storedFinal.id,
            pairedTasks: 40,
          }
        : cell,
    );
  };
  await finalForm.getByRole("button", { name: "Check and attach evidence", exact: true }).click();
  await evidenceSeen;
  assert(await finalForm.getByLabel("Final dataset", { exact: true }).isDisabled());
  const otherChain = page.getByRole("region", { name: "b-then-a, replicate 1", exact: true });
  await otherChain
    .getByRole("button", { name: "Attach existing final evidence", exact: true })
    .click();
  const otherForm = otherChain.locator(".curriculum-evidence");
  await otherForm.getByLabel("Final dataset", { exact: true }).selectOption(finalB.id);
  await otherForm
    .getByLabel("Endpoint's final report", { exact: true })
    .selectOption(key("endpoint-b"));
  await otherForm.getByText("Additional failed attempts and costs", { exact: true }).click();
  await otherForm
    .getByLabel("Additional Run IDs (comma or space separated)")
    .fill("retain-this-draft");
  releaseEvidence();
  await page.getByText("Measured", { exact: true }).waitFor();
  assert.equal(
    await otherForm.getByLabel("Additional Run IDs (comma or space separated)").inputValue(),
    "retain-this-draft",
  );
  assert.equal(
    await otherForm.getByLabel("Final dataset", { exact: true }).inputValue(),
    finalB.id,
  );
  checks.push(
    "A delayed evidence POST refreshes saved evidence without closing or clearing another chain's draft.",
  );
  await chain.getByRole("button", { name: "Attach existing final evidence", exact: true }).click();
  assert.equal(
    await finalForm.getByLabel("Final dataset", { exact: true }).inputValue(),
    finalB.id,
  );
  assert.deepEqual(
    await finalForm
      .getByLabel("Final dataset", { exact: true })
      .locator("option")
      .evaluateAll((nodes) => nodes.map((node) => (node as HTMLOptionElement).value)),
    [finalB.id],
  );
  checks.push(
    "Final form defaults to remaining datasets and filters benchmark, task file and endpoint.",
  );

  const partialFinal: CurriculumEvidence = {
    ...storedFinal,
    id: "partial-final",
    input: { ...storedFinal.input, kind: "final", dataset: finalA.id, report: invalidOption.ref },
  };
  data.evidence = [partialFinal];
  data.next = data.next.map((chain) =>
    chain.order === "a-then-b"
      ? {
          ...chain,
          status: "blocked",
          reasons: ["Final coverage incomplete; append a correction."],
        }
      : chain,
  );
  data.comparison = data.comparison.map((cell) =>
    cell.order === "a-then-b" && cell.dataset === finalA.id
      ? {
          ...cell,
          status: "incomplete",
          result: { ...finalStats, tasks: 39 },
          diff: null,
          evidence: partialFinal.id,
        }
      : cell,
  );
  await page.getByRole("button", { name: "Refresh evidence", exact: true }).click();
  await chain.getByRole("button", { name: "Correct final evaluation", exact: true }).click();
  assert(await finalForm.getByLabel("Final dataset", { exact: true }).isDisabled());
  assert(await finalForm.getByLabel("Endpoint's final report", { exact: true }).isEnabled());
  await finalForm
    .getByLabel("Endpoint's final report", { exact: true })
    .selectOption(key("endpoint-a"));
  evidenceStored = () => {
    data.superseded.push(partialFinal);
    data.evidence = [{ ...storedFinal, id: "corrected-final", tokens: 240 }];
    data.next = data.next.map((chain) =>
      chain.order === "a-then-b" ? { ...chain, status: "final", reasons: [] } : chain,
    );
    data.comparison = data.comparison.map((cell) =>
      cell.order === "a-then-b" && cell.dataset === finalA.id
        ? {
            ...cell,
            status: "measured",
            result: finalStats,
            diff: { ...finalStats, mean: 0 },
            evidence: "corrected-final",
          }
        : cell,
    );
  };
  await finalForm.getByRole("button", { name: "Check and attach evidence", exact: true }).click();
  await finalForm.waitFor({ state: "detached" });
  const correctedInput = attached.at(-1);
  assert(correctedInput?.kind === "final");
  assert.equal(correctedInput.supersedes, partialFinal.id);
  assert.deepEqual(correctedInput.report, finalA.result.ref);
  assert.equal(partialFinal.complete, true);
  checks.push(
    "Incomplete final coverage offers append-only report replacement while retaining complete cost evidence.",
  );

  data.evidence = [
    { ...storedFinal, id: "accounting-only", complete: false, unknownRuns: ["pending-cost"] },
  ];
  data.next = data.next.map((chain) =>
    chain.order === "a-then-b"
      ? { ...chain, status: "blocked", reasons: ["Await final usage."] }
      : chain,
  );
  data.comparison = data.comparison.map((cell) =>
    cell.order === "a-then-b" && cell.dataset === finalA.id
      ? {
          ...cell,
          status: "incomplete",
          result: finalStats,
          diff: null,
          evidence: "accounting-only",
        }
      : cell,
  );
  await page.getByRole("button", { name: "Refresh evidence", exact: true }).click();
  await chain.getByRole("button", { name: "Correct incomplete evidence", exact: true }).click();
  assert(await finalForm.getByLabel("Endpoint's final report", { exact: true }).isDisabled());
  assert(await finalForm.getByLabel("Final dataset", { exact: true }).isDisabled());
  checks.push("Accounting-only repair locks an already valid final report and dataset.");
  data.comparison = data.comparison.map((cell) => ({
    ...cell,
    status: "incomplete",
    baseline: { ...finalStats, tasks: 39 },
    diff: null,
  }));
  data.next = data.next.map((chain) => ({
    ...chain,
    status: "blocked",
    reasons: ["Create a new comparison with a complete final baseline."],
  }));
  await page.getByRole("button", { name: "Refresh evidence", exact: true }).click();
  await chain.getByText("Start a new comparison", { exact: true }).waitFor();
  assert.equal(
    await page.getByRole("button", { name: "Correct incomplete evidence", exact: true }).count(),
    0,
  );
  checks.push(
    "Historical incomplete final baseline blocks continuation without offering a misleading repair.",
  );
  assert.deepEqual(errors, []);
  assert.deepEqual(unexpected, []);
  await writeFile(
    join(output, "result.json"),
    JSON.stringify(
      { evidence: "synthetic API fixtures; no Agent or experiment run", checks },
      null,
      2,
    ),
  );
  console.log(JSON.stringify({ output, checks }, null, 2));
} catch (error) {
  await page
    .screenshot({ path: join(output, "failure.png"), fullPage: true })
    .catch(() => undefined);
  await writeFile(
    join(output, "failure.json"),
    JSON.stringify(
      {
        error: String(error),
        errors,
        unexpected,
      },
      null,
      2,
    ),
  );
  console.error(`Fixture browser check failed; evidence: ${output}`);
  throw error;
} finally {
  await browser.close();
  await server.close();
}
