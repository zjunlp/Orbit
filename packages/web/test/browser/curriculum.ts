// Real browser interactions against explicit synthetic API fixtures, not an RSI experiment.
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { CurriculumOptions, CurriculumPlan } from "@zjunlp/orbit/contracts";
import { chromium } from "playwright-core";
import { createServer } from "vite";
import { curriculumViewFixture } from "../fixtures/curriculum.ts";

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
let frozen: CurriculumPlan["input"] | null = null;
let releaseFreeze: () => void = () => undefined;
let freezeObserved: () => void = () => undefined;
const freezeHeld = new Promise<void>((resolve) => {
  releaseFreeze = resolve;
});
const freezeSeen = new Promise<void>((resolve) => {
  freezeObserved = resolve;
});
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
  if (path === "/api/v1/runs") body = { runs: [], next: null };
  else if (path === "/api/v1/health") body = { ok: true };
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
