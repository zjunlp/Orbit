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
      metric: "score",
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
options.reports.push(
  ...options.reports.map((report) => ({
    ...report,
    ref: { ...report.ref, job: `${report.ref.job}-accuracy` },
    metric: "accuracy",
  })),
);
data.plan.stages = ["a", "b"].map((id) => {
  const snapshot = structuredClone(firstStage);
  snapshot.id = id;
  snapshot.evidence.job.id = `practice-${id}-evolve`;
  snapshot.evidence.job.spec.benchmark = `practice-${id}`;
  snapshot.evidence.job.taskFile = {
    ...snapshot.evidence.job.taskFile,
    sha256: id.repeat(64),
  };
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
let missingSavedEvidence = false;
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
await context.route("**/api/v1/**", async (route) => {
  const path = new URL(route.request().url()).pathname;
  let body: unknown;
  if (path === "/api/v1/stream") {
    await route.fulfill({ status: 200, contentType: "text/event-stream", body: ": fixture\n\n" });
    return;
  }
  if (path === "/api/v1/runs") body = { runs: recentRuns, next: null };
  else if (path === "/api/v1/bench/gates") body = { records: recentGates };
  else if (
    missingSavedEvidence &&
    (path === `/api/v1/runs/${oldEditor.id}` || path === `/api/v1/bench/gates/${rejectedGate.id}`)
  ) {
    await route.fulfill({
      status: 404,
      json: { error: "Saved fixture evidence no longer available" },
    });
    return;
  } else if (path === `/api/v1/runs/${oldEditor.id}`) body = oldEditor;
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
  else if (path === "/api/v1/bench/curricula/other-plan")
    body = { ...data, plan: { ...data.plan, id: "other-plan" } };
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
  const admissionA = page.getByLabel("Admission baseline · canonical-a", { exact: true });
  assert.equal(await admissionA.inputValue(), key("practice-a-gate"));
  assert.equal(
    await admissionA.locator(`option[value="${key("practice-a-gate-accuracy")}"]`).count(),
    0,
  );
  assert.match(await admissionA.locator("option:checked").innerText(), / · score · /);
  await admissionA.selectOption(key("practice-a-gate"));
  const policyA = options.policies[0]?.policy;
  assert(policyA);
  await page.getByText("Inspect frozen policy JSON", { exact: true }).first().click();
  const policyInput = page.getByLabel("Stage a admission policy JSON", { exact: true });
  await policyInput.fill(JSON.stringify({ ...policyA, metric: "accuracy" }));
  assert.equal(await admissionA.inputValue(), key("practice-a-gate"));
  await admissionA.locator("option:checked:disabled").waitFor({ state: "attached" });
  assert(
    await admissionA
      .locator("option:checked")
      .evaluate((option) => (option as HTMLOptionElement).disabled),
  );
  assert.match(
    await admissionA.locator("option:checked").innerText(),
    /not in current matching reports/,
  );
  await admissionA.selectOption(key("practice-a-gate-accuracy"));
  assert.match(await admissionA.locator("..").innerText(), /Metric: accuracy/);
  assert.match(await admissionA.locator("../..").innerText(), /Required metric: accuracy/);
  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 844 });
    for (const theme of ["light", "dark"]) {
      await page.evaluate((value) => {
        document.documentElement.dataset.theme = value;
      }, theme);
      assert(
        await page
          .locator(".page")
          .evaluate((element) => element.scrollWidth <= element.clientWidth + 1),
      );
      await admissionA
        .locator("../..")
        .screenshot({ path: join(output, `admission-metric-${width}-${theme}.png`) });
    }
  }
  await page.setViewportSize({ width: 1440, height: 1000 });
  await policyInput.fill(
    JSON.stringify({ ...policyA, metric: "accuracy", gate: { ...policyA.gate, metric: "score" } }),
  );
  await admissionA.locator("option:checked:disabled").waitFor({ state: "attached" });
  assert(
    await admissionA
      .locator("option:checked")
      .evaluate((option) => (option as HTMLOptionElement).disabled),
  );
  assert.match(await admissionA.locator("../..").innerText(), /Required metric: score/);
  assert.match(
    await page.locator(".curriculum-policy-summary").first().innerText(),
    /canonical-a · score/,
  );
  await page.getByLabel("Reuse a saved admission policy").nth(0).selectOption("policy-a");
  assert.equal(await admissionA.inputValue(), key("practice-a-gate"));
  checks.push(
    "Admission choices use the policy metric and dataset override; stale selections remain visible and require an explicit replacement, including mobile light/dark review",
  );
  const duplicateGate = options.reports.find((report) => report.ref.job === "practice-a-gate");
  assert(duplicateGate);
  options.reports.push({
    ...duplicateGate,
    ref: { ...duplicateGate.ref, job: "second-score-gate" },
  });
  const refreshed = page.waitForResponse((response) =>
    response.url().endsWith("/bench/curricula/options"),
  );
  await page.getByRole("button", { name: "Refresh evidence", exact: true }).click();
  await refreshed;
  await admissionA
    .locator(`option[value="${key("second-score-gate")}"]`)
    .waitFor({ state: "attached" });
  assert.equal(await admissionA.inputValue(), "");
  await admissionA.selectOption(key("practice-a-gate"));
  checks.push(
    "Multiple reports with the same required metric remain an explicit choice rather than silently selecting one",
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
  const originalComparison = data.comparison;
  const sameBenchmark = originalComparison[0];
  assert(sameBenchmark);
  data.comparison = [
    ...originalComparison,
    {
      ...sameBenchmark,
      dataset: "final-second-task-set",
      status: "not_run",
      result: null,
      diff: null,
    },
  ];
  await page.getByRole("button", { name: "Refresh evidence", exact: true }).click();
  const comparison = page.getByRole("region", { name: "Final evaluation comparison", exact: true });
  await comparison.getByRole("rowheader").filter({ hasText: "final-second-task-set" }).waitFor();
  const firstIdentity = comparison.getByRole("rowheader").first();
  assert.match(await firstIdentity.innerText(), new RegExp(`Dataset:.*${sameBenchmark.dataset}`));
  const duplicateIdentity = comparison.getByRole("rowheader").last();
  assert.match(await duplicateIdentity.innerText(), /final-second-task-set/);
  assert.equal(
    await comparison.locator("tbody tr").first().locator("td").first().innerText(),
    await comparison.locator("tbody tr").last().locator("td").first().innerText(),
  );
  checks.push(
    "Same-benchmark final task sets have distinct visible dataset identities in each row header",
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
  await page.locator(".curriculum-scroll-hint").waitFor();
  await comparison.focus();
  await page.keyboard.press("ArrowRight");
  await page.waitForFunction(
    () => (document.querySelector(".curriculum-table-wrap")?.scrollLeft ?? 0) > 0,
  );
  await comparison.evaluate((element) => {
    element.scrollLeft = element.scrollWidth;
  });
  const identityGeometry = await firstIdentity.evaluate((element) => {
    const wrapper = element.closest(".curriculum-table-wrap");
    return {
      left: element.getBoundingClientRect().left,
      width: element.getBoundingClientRect().width,
      wrapperLeft: wrapper?.getBoundingClientRect().left ?? -1,
      background: getComputedStyle(element).backgroundColor,
    };
  });
  assert(Math.abs(identityGeometry.left - identityGeometry.wrapperLeft) < 2);
  assert(identityGeometry.width <= 130);
  assert.notEqual(identityGeometry.background, "rgba(0, 0, 0, 0)");
  for (const theme of ["dark", "light"]) {
    await page.evaluate((theme) => {
      document.documentElement.dataset.theme = theme;
    }, theme);
    await page.screenshot({
      path: join(output, `matrix-mobile-right-${theme}.png`),
      fullPage: true,
    });
  }
  await page.evaluate(() => {
    document.documentElement.dataset.theme = "dark";
  });
  checks.push(
    "At 390px the matrix is keyboard-scrollable and compact opaque row identities stay visible at the right edge in both themes",
  );
  checks.push(
    "Setup and frozen plan stay within the page at 390px; the result table scrolls locally",
  );
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.waitForFunction(() => {
    const wrapper = document.querySelector(".curriculum-table-wrap");
    return Boolean(
      wrapper &&
        wrapper.scrollWidth > wrapper.clientWidth + 1 ===
          Boolean(document.querySelector(".curriculum-scroll-hint")),
    );
  });
  assert.equal(await page.locator(".curriculum-scroll-hint").count(), 0);
  data.comparison = originalComparison;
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
  assert.equal(
    await round
      .getByLabel("Evolve report used by this editor")
      .locator(`option[value="${key("practice-b-evolve-accuracy")}"]`)
      .count(),
    0,
  );
  assert.match(await round.innerText(), /Frozen practice metric: score/);
  checks.push(
    "Evolve evidence choices retain the frozen practice metric instead of offering another metric on the same parent and tasks",
  );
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
  await form.getByText("Additional failed attempts and costs", { exact: true }).click();
  await form
    .getByLabel("Additional Run IDs (comma or space separated)")
    .fill("draft-run-a, draft-run-b");
  await form.getByLabel("Additional job IDs, including failed smoke/retries").fill("draft-job-a");
  const otherStage = page.getByRole("region", { name: "b-then-a, replicate 1", exact: true });
  await otherStage
    .getByRole("button", { name: "Attach existing stage evidence", exact: true })
    .click();
  await otherStage.getByLabel("Stage closure").selectOption("no-change");
  await chain.getByRole("button", { name: "Attach existing stage evidence", exact: true }).click();
  assert.equal(await form.getByLabel("Stage closure").inputValue(), "user-stop");
  assert.equal(await round.getByLabel("Isolated editor Run").inputValue(), oldEditor.id);
  assert.equal(await round.getByLabel("Saved admission verdict").inputValue(), rejectedGate.id);
  assert.equal(
    await form.getByLabel("Additional Run IDs (comma or space separated)").inputValue(),
    "draft-run-a, draft-run-b",
  );
  await page.reload();
  await form.getByLabel("Stage closure").waitFor();
  await round
    .locator(`option[value="${oldEditor.id}"]`)
    .filter({ hasText: "succeeded" })
    .waitFor({ state: "attached" });
  assert.equal(await form.getByLabel("Stage closure").inputValue(), "user-stop");
  assert.equal(
    await form.getByLabel("Additional job IDs, including failed smoke/retries").inputValue(),
    "draft-job-a",
  );
  assert.equal(await form.getByRole("group", { name: "Round 2", exact: true }).count(), 1);
  checks.push(
    "Stage rounds, closure and extra cost IDs survive A → B → A and refresh; older selected evidence is checked again by ID",
  );

  const removedReport = options.reports.find((item) => item.ref.job === "practice-b-evolve");
  assert(removedReport);
  options.reports = options.reports.filter((item) => item !== removedReport);
  missingSavedEvidence = true;
  await page.reload();
  await form
    .getByText(/not verified: Saved fixture evidence/)
    .first()
    .waitFor();
  assert.equal(
    await round.getByLabel("Evolve report used by this editor").inputValue(),
    key("practice-b-evolve"),
  );
  assert.equal(await round.getByLabel("Isolated editor Run").inputValue(), oldEditor.id);
  assert.equal(await round.getByLabel("Saved admission verdict").inputValue(), rejectedGate.id);
  assert.match(
    await round
      .getByLabel("Evolve report used by this editor")
      .locator("option:checked")
      .innerText(),
    /not in current matching reports/,
  );
  assert.match(
    await round.getByLabel("Isolated editor Run").locator("option:checked").innerText(),
    /not verified/,
  );
  const beforeUnverified = attached.length;
  await form.getByRole("button", { name: "Check and attach evidence", exact: true }).click();
  await form
    .getByRole("alert")
    .filter({
      hasText: "Choose an evolve report matching the frozen task file, metric and parent revision",
    })
    .waitFor();
  assert.equal(attached.length, beforeUnverified);
  options.reports.push(removedReport);
  missingSavedEvidence = false;
  await page.getByRole("button", { name: "Refresh evidence", exact: true }).click();
  await form.getByRole("button", { name: "Recheck saved IDs", exact: true }).click();
  await round
    .locator(`option[value="${oldEditor.id}"]`)
    .filter({ hasText: "succeeded" })
    .waitFor({ state: "attached" });
  checks.push(
    "Unavailable restored report, editor and gate IDs remain visible and cannot silently become default or verified selections",
  );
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
  await chain.getByRole("button", { name: "Attach existing stage evidence", exact: true }).click();
  assert.equal(await round.getByLabel("Isolated editor Run").inputValue(), "");
  assert.equal(
    await form.getByLabel("Additional job IDs, including failed smoke/retries").inputValue(),
    "",
  );
  await page.reload();
  await round.getByLabel("Isolated editor Run").waitFor();
  assert.equal(await round.getByLabel("Isolated editor Run").inputValue(), "");
  assert.equal(
    await form.getByLabel("Additional job IDs, including failed smoke/retries").inputValue(),
    "",
  );
  await chain.getByRole("button", { name: "Attach existing stage evidence", exact: true }).click();
  checks.push(
    "Successful submission clears the exact draft from memory and storage; reopening and refresh do not resurrect it under React StrictMode",
  );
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
    { ...finalA.result, ref: { ...finalA.result.ref, job: "wrong-metric" }, metric: "accuracy" },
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
      !offered.includes(key("wrong-endpoint")) &&
      !offered.includes(key("wrong-metric")),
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
  await finalForm.getByRole("button", { name: "Check and attach evidence", exact: true }).focus();
  await page.keyboard.press("Enter");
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
  assert(
    await otherForm
      .getByLabel("Additional Run IDs (comma or space separated)")
      .evaluate((element) => document.activeElement === element),
  );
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
  await finalForm
    .getByLabel("Endpoint's final report", { exact: true })
    .selectOption(key("endpoint-b"));
  await finalForm.getByText("Additional failed attempts and costs", { exact: true }).click();
  await finalForm
    .getByLabel("Additional job IDs, including failed smoke/retries")
    .fill("final-draft-job");
  await otherChain
    .getByRole("button", { name: "Attach existing final evidence", exact: true })
    .click();
  assert.equal(
    await otherForm.getByLabel("Additional Run IDs (comma or space separated)").inputValue(),
    "retain-this-draft",
  );
  await chain.getByRole("button", { name: "Attach existing final evidence", exact: true }).click();
  await page.reload();
  await finalForm.getByLabel("Final dataset", { exact: true }).waitFor();
  assert.equal(
    await finalForm.getByLabel("Final dataset", { exact: true }).inputValue(),
    finalB.id,
  );
  assert.equal(
    await finalForm.getByLabel("Endpoint's final report", { exact: true }).inputValue(),
    key("endpoint-b"),
  );
  assert.equal(
    await finalForm.getByLabel("Additional job IDs, including failed smoke/retries").inputValue(),
    "final-draft-job",
  );
  checks.push(
    "Final dataset, report and cost draft selections survive chain switching and refresh",
  );

  await page.evaluate(() => {
    const scope = sessionStorage.getItem("orbit.curriculum-evidence-active.v1:plan");
    if (!scope) throw new Error("Missing active fixture draft");
    const key = `orbit.curriculum-evidence.v1:${scope}`;
    const saved = JSON.parse(sessionStorage.getItem(key) ?? "null");
    saved.value.dataset = "unavailable-dataset";
    saved.value.report = "unavailable-report";
    sessionStorage.setItem(key, JSON.stringify(saved));
  });
  await page.reload();
  await finalForm.getByText(/The saved dataset is no longer available/).waitFor();
  assert.equal(
    await finalForm.getByLabel("Final dataset", { exact: true }).inputValue(),
    "unavailable-dataset",
  );
  assert.equal(
    await finalForm.getByLabel("Endpoint's final report", { exact: true }).inputValue(),
    "unavailable-report",
  );
  const beforeUnavailable = attached.length;
  await finalForm.getByRole("button", { name: "Check and attach evidence", exact: true }).click();
  assert.equal(attached.length, beforeUnavailable);
  await finalForm.getByLabel("Final dataset", { exact: true }).selectOption(finalB.id);
  assert.equal(
    await finalForm.getByLabel("Endpoint's final report", { exact: true }).inputValue(),
    "",
  );
  await finalForm
    .getByLabel("Endpoint's final report", { exact: true })
    .selectOption(key("endpoint-b"));
  checks.push(
    "Unavailable saved dataset and report IDs remain explicit; choosing a new dataset clears its old report",
  );

  const originalPlanUrl = page.url();
  await page.goto(`http://127.0.0.1:${address.port}/evolution?tab=order&curriculum=other-plan`);
  await chain.getByRole("button", { name: "Attach existing final evidence", exact: true }).click();
  assert.equal(
    await finalForm.getByLabel("Additional job IDs, including failed smoke/retries").inputValue(),
    "",
  );
  assert.equal(
    await finalForm.getByLabel("Endpoint's final report", { exact: true }).inputValue(),
    "",
  );
  await page.goto(originalPlanUrl);
  await finalForm.getByLabel("Final dataset", { exact: true }).waitFor();
  assert.equal(
    await finalForm.getByLabel("Additional job IDs, including failed smoke/retries").inputValue(),
    "final-draft-job",
  );
  const endpointChain = data.next[0];
  assert(endpointChain);
  const savedEndpoint = endpointChain.parent;
  endpointChain.parent = { ...savedEndpoint, revision: "different-endpoint" };
  await page.getByRole("button", { name: "Refresh evidence", exact: true }).click();
  await finalForm.waitFor({ state: "detached" });
  await chain.getByRole("button", { name: "Attach existing final evidence", exact: true }).click();
  assert.equal(
    await finalForm.getByLabel("Additional job IDs, including failed smoke/retries").inputValue(),
    "",
  );
  assert.equal(
    await finalForm.getByLabel("Endpoint's final report", { exact: true }).inputValue(),
    "",
  );
  endpointChain.parent = savedEndpoint;
  await page.getByRole("button", { name: "Refresh evidence", exact: true }).click();
  await finalForm.waitFor({ state: "detached" });
  await chain.getByRole("button", { name: "Attach existing final evidence", exact: true }).click();
  assert.equal(
    await finalForm.getByLabel("Additional job IDs, including failed smoke/retries").inputValue(),
    "final-draft-job",
  );
  checks.push(
    "A different plan or endpoint cannot inherit an old evidence draft; the original scope remains recoverable",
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
  await finalForm.getByRole("button", { name: "Check and attach evidence", exact: true }).focus();
  await page.keyboard.press("Enter");
  await finalForm.waitFor({ state: "detached" });
  assert(
    await chain
      .getByRole("heading", { level: 3 })
      .evaluate((element) => document.activeElement === element),
  );
  await page
    .getByRole("status")
    .filter({ hasText: "Evidence recorded for a-then-b, replicate 1." })
    .waitFor();
  checks.push(
    "Keyboard evidence submission focuses its chain heading and announces recording without treating it as complete scoring",
  );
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
  await finalForm.getByText("Additional failed attempts and costs", { exact: true }).click();
  await finalForm
    .getByLabel("Additional Run IDs (comma or space separated)")
    .fill("before-request");
  let releaseOldDraft = () => {};
  let oldDraftObserved = () => {};
  const oldDraftSeen = new Promise<void>((resolve) => {
    oldDraftObserved = resolve;
  });
  holdEvidence = {
    seen: oldDraftObserved,
    gate: new Promise<void>((resolve) => {
      releaseOldDraft = resolve;
    }),
  };
  await finalForm.getByRole("button", { name: "Check and attach evidence", exact: true }).click();
  await oldDraftSeen;
  await chain.getByRole("button", { name: "Correct incomplete evidence", exact: true }).click();
  await chain.getByRole("button", { name: "Correct incomplete evidence", exact: true }).click();
  await finalForm.getByText("Additional failed attempts and costs", { exact: true }).click();
  await finalForm
    .getByLabel("Additional Run IDs (comma or space separated)")
    .fill("newer-same-scope");
  const oldDraftResponse = page.waitForResponse((response) =>
    response.url().endsWith("/plan/evidence"),
  );
  releaseOldDraft();
  await oldDraftResponse;
  assert(
    await finalForm
      .getByLabel("Additional Run IDs (comma or space separated)")
      .evaluate((element) => document.activeElement === element),
  );
  assert.equal(
    await finalForm.getByLabel("Additional Run IDs (comma or space separated)").inputValue(),
    "newer-same-scope",
  );
  await page.reload();
  await finalForm.getByLabel("Final dataset", { exact: true }).waitFor();
  assert.equal(
    await finalForm.getByLabel("Additional Run IDs (comma or space separated)").inputValue(),
    "newer-same-scope",
  );
  assert.deepEqual(attached.at(-1)?.extraRuns, ["before-request"]);
  checks.push(
    "A late successful POST cannot clear a reopened and edited draft in the same scope, including after refresh",
  );

  const accountingRecord = data.evidence[0];
  assert(accountingRecord);
  data.evidence = [{ ...accountingRecord, id: "another-accounting-record" }];
  data.comparison = data.comparison.map((cell) =>
    cell.evidence === accountingRecord.id
      ? { ...cell, evidence: "another-accounting-record" }
      : cell,
  );
  await page.getByRole("button", { name: "Refresh evidence", exact: true }).click();
  await finalForm.waitFor({ state: "detached" });
  await chain.getByRole("button", { name: "Correct incomplete evidence", exact: true }).click();
  assert.equal(
    await finalForm.getByLabel("Additional Run IDs (comma or space separated)").inputValue(),
    "",
  );
  data.evidence = [accountingRecord];
  data.comparison = data.comparison.map((cell) =>
    cell.evidence === "another-accounting-record"
      ? { ...cell, evidence: accountingRecord.id }
      : cell,
  );
  await page.getByRole("button", { name: "Refresh evidence", exact: true }).click();
  await finalForm.waitFor({ state: "detached" });
  await chain.getByRole("button", { name: "Correct incomplete evidence", exact: true }).click();
  assert.equal(
    await finalForm.getByLabel("Additional Run IDs (comma or space separated)").inputValue(),
    "newer-same-scope",
  );
  checks.push(
    "Correction drafts are isolated by superseded evidence ID and retain their original record's locked inputs",
  );

  await finalForm.getByText("Additional failed attempts and costs", { exact: true }).click();
  await page.evaluate(() => {
    const original = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key.startsWith("orbit.curriculum-evidence.v1:") && !JSON.parse(value).unsaved)
        throw new DOMException("Synthetic quota failure", "QuotaExceededError");
      original.call(this, key, value);
    };
  });
  await finalForm
    .getByLabel("Additional Run IDs (comma or space separated)")
    .fill("new-cost-exceeded-quota");
  await finalForm.getByText(/Browser draft storage is unavailable/).waitFor();
  assert.equal(
    await finalForm.getByLabel("Additional Run IDs (comma or space separated)").inputValue(),
    "new-cost-exceeded-quota",
  );
  await page.reload();
  await finalForm.getByText(/Previous unsaved edits could not be recovered/).waitFor();
  assert.equal(
    await finalForm.getByLabel("Additional Run IDs (comma or space separated)").inputValue(),
    "",
  );
  await finalForm.getByText("Additional failed attempts and costs", { exact: true }).click();
  await finalForm
    .getByLabel("Additional Run IDs (comma or space separated)")
    .fill("re-entered-cost");
  assert.equal(
    await finalForm.getByText(/Previous unsaved edits could not be recovered/).count(),
    0,
  );
  checks.push(
    "A later quota failure cannot resurrect an older saved cost draft; refresh explicitly requests re-entry",
  );

  const blocked = await context.newPage();
  blocked.setDefaultTimeout(15000);
  blocked.on("pageerror", (error) => errors.push(error.message));
  await blocked.addInitScript(() =>
    Object.defineProperty(window, "sessionStorage", {
      configurable: true,
      get: () => {
        throw new DOMException("Synthetic blocked storage", "SecurityError");
      },
    }),
  );
  await blocked.goto(originalPlanUrl);
  const blockedChain = blocked.getByRole("region", { name: "a-then-b, replicate 1", exact: true });
  const blockedForm = blockedChain.locator(".curriculum-evidence");
  await blockedChain
    .getByRole("button", { name: "Correct incomplete evidence", exact: true })
    .click();
  await blockedForm.getByText(/Browser draft storage is unavailable/).waitFor();
  await blockedForm.getByText("Additional failed attempts and costs", { exact: true }).click();
  await blockedForm
    .getByLabel("Additional Run IDs (comma or space separated)")
    .fill("blocked-live-draft");
  await blocked
    .getByRole("region", { name: "b-then-a, replicate 1", exact: true })
    .getByRole("button", { name: "Attach existing final evidence", exact: true })
    .click();
  await blockedChain
    .getByRole("button", { name: "Correct incomplete evidence", exact: true })
    .click();
  assert.equal(
    await blockedForm.getByLabel("Additional Run IDs (comma or space separated)").inputValue(),
    "blocked-live-draft",
  );
  await blocked.reload();
  await blockedChain
    .getByRole("button", { name: "Correct incomplete evidence", exact: true })
    .click();
  await blockedForm.getByText(/Browser draft storage is unavailable/).waitFor();
  assert.equal(
    await blockedForm.getByLabel("Additional Run IDs (comma or space separated)").inputValue(),
    "",
  );
  await blockedForm.getByText("Additional failed attempts and costs", { exact: true }).click();
  await blockedForm
    .getByLabel("Additional Run IDs (comma or space separated)")
    .fill("blocked-after-refresh");
  await blockedForm.getByRole("button", { name: "Check and attach evidence", exact: true }).click();
  await blockedForm.waitFor({ state: "detached" });
  assert.deepEqual(attached.at(-1)?.extraRuns, ["blocked-after-refresh"]);
  assert.equal(attached.at(-1)?.supersedes, accountingRecord.id);
  await blocked.close();
  checks.push(
    "Blocked browser storage preserves switching within the page, warns about refresh loss, and still permits explicit evidence submission",
  );
  const overBudget: CurriculumEvidence = {
    ...storedFinal,
    id: "over-budget-final",
    tokens: 1440,
    complete: false,
  };
  data.plan.input.finalTokens = 1000;
  data.evidence = [overBudget];
  data.next = data.next.map((item) =>
    item.order === "a-then-b"
      ? {
          ...item,
          status: "blocked",
          stage: null,
          budgetBlockers: [
            {
              kind: "final",
              stage: null,
              stageId: null,
              evidence: [overBudget.id],
              charged: 1440,
              limit: 1000,
              excess: 440,
            },
          ],
          reasons: ["Final reserve exceeded by 440 tokens. Earlier attempts remain charged."],
        }
      : item,
  );
  data.comparison = data.comparison.map((cell) =>
    cell.order === "a-then-b" && cell.dataset === finalA.id
      ? {
          ...cell,
          evidence: overBudget.id,
          result: finalStats,
          baseline: finalStats,
          status: "incomplete",
          diff: null,
        }
      : cell,
  );
  await page.getByRole("button", { name: "Refresh evidence", exact: true }).click();
  await chain.getByRole("heading", { name: "Budget exceeded", exact: true }).waitFor();
  const budget = chain.getByRole("region", { name: "Exceeded frozen budgets", exact: true });
  await budget.getByText("1,440 tokens", { exact: true }).waitFor();
  await budget.getByText("1,000 tokens", { exact: true }).waitFor();
  await budget.getByText("440 tokens", { exact: true }).waitFor();
  assert.equal(await chain.getByText("Complete the missing evidence", { exact: true }).count(), 0);
  assert.equal(await chain.getByText(/0 Runs have unknown usage/).count(), 0);
  await chain.getByRole("button", { name: "Update accounting evidence", exact: true }).click();
  assert(await finalForm.getByLabel("Endpoint's final report", { exact: true }).isDisabled());
  const correctedBudget = {
    ...overBudget,
    id: "corrected-over-budget",
    input: { ...overBudget.input, supersedes: overBudget.id },
  };
  evidenceStored = () => {
    data.superseded.push(overBudget);
    data.evidence = [correctedBudget];
    data.next = data.next.map((item) => ({
      ...item,
      budgetBlockers: item.budgetBlockers.map((blocker) => ({
        ...blocker,
        evidence: [correctedBudget.id],
      })),
    }));
    data.comparison = data.comparison.map((cell) =>
      cell.evidence === overBudget.id ? { ...cell, evidence: correctedBudget.id } : cell,
    );
  };
  await finalForm.getByRole("button", { name: "Check and attach evidence", exact: true }).click();
  await finalForm.waitFor({ state: "detached" });
  await chain.getByRole("heading", { name: "Budget exceeded", exact: true }).waitFor();
  await budget.getByText("1,440 tokens", { exact: true }).waitFor();
  assert.equal(attached.at(-1)?.supersedes, overBudget.id);
  assert.equal(await chain.getByText("Complete the missing evidence", { exact: true }).count(), 0);
  checks.push(
    "Known cumulative final budget excess shows charged, frozen limit and excess; unchanged append-only correction remains over budget and cannot be presented as missing evidence",
  );
  for (const theme of ["light", "dark"]) {
    await page.evaluate((theme) => {
      document.documentElement.dataset.theme = theme;
    }, theme);
    await page.setViewportSize({ width: 390, height: 844 });
    await budget.scrollIntoViewIfNeeded();
    assert(
      await page
        .locator(".page")
        .evaluate((element) => element.scrollWidth <= element.clientWidth + 1),
    );
    await page.screenshot({ path: join(output, `budget-mobile-${theme}.png`), fullPage: true });
  }
  await chain.getByRole("button", { name: "New comparison", exact: true }).click();
  await page.getByRole("navigation", { name: "Comparison setup", exact: true }).waitFor();
  assert.equal(
    await page.getByLabel("Name", { exact: true }).inputValue(),
    "New draft after freeze",
  );
  assert.equal(new URL(page.url()).searchParams.get("curriculum"), data.plan.id);
  assert(
    await page
      .locator(".curriculum-heading")
      .evaluate((element) => element === document.activeElement),
  );
  await page.getByRole("button", { name: "Close editor", exact: true }).click();
  checks.push(
    "New comparison opens the existing setup draft without changing the frozen plan, clearing evidence or replacing the newer draft; budget details fit 390px in both themes",
  );
  data.comparison = data.comparison.map((cell) => ({
    ...cell,
    status: "incomplete",
    baseline: { ...finalStats, tasks: 39 },
    diff: null,
  }));
  data.next = data.next.map((chain) => ({
    ...chain,
    status: "blocked",
    budgetBlockers: [],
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
