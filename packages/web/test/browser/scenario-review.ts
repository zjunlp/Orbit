// Real Chromium and production preview normalization; synthetic API transport, no Docker/model.
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { createServer } from "vite";
import { previewScenario } from "../../../orbit/src/bench/scenarios.ts";
import type { ScenarioCreateRequest, ScenarioPreview } from "../../../orbit/src/contracts/index.ts";

const output = await mkdtemp(join(tmpdir(), "orbit-scenario-review-browser-"));
const checks: string[] = [];
const errors: string[] = [];
const unexpected: string[] = [];
const previews: ScenarioPreview[] = [];
const creates: ScenarioCreateRequest[] = [];
const definition = previewScenario({
  template: { kind: "data-processing", tasks: 12, rows: 5, seed: 42 },
}).draft;
const last = definition.tasks.at(-1);
assert(last);
last.title = "Inspect the final unusual record";
last.instruction += "\nKeep <script>literal input</script> unchanged.";
last.inputs.push({
  path: "extra.txt",
  content: "LAST_INPUT_CONTENT\n<script>not executable</script>",
});
last.expected.push({ path: "extra-result.txt", format: "text", content: "PRIVATE_REFERENCE_LAST" });
const preview = previewScenario({ draft: definition });
const server = await createServer({
  root: process.env.ORBIT_SCENARIO_REVIEW_ROOT ?? fileURLToPath(new URL("../..", import.meta.url)),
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
const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
const page = await context.newPage();
page.setDefaultTimeout(15_000);
page.on("pageerror", (error) => errors.push(error.message));
await page.route("**/api/v1/**", async (route) => {
  const path = new URL(route.request().url()).pathname;
  if (path === "/api/v1/stream")
    return route.fulfill({ contentType: "text/event-stream", body: ": fixture\n\n" });
  if (path.endsWith("/health")) return route.fulfill({ json: { ok: true } });
  if (path === "/api/v1/runs") return route.fulfill({ json: { runs: [], next: null } });
  if (path === "/api/v1/benchmarks") return route.fulfill({ json: { benchmarks: [] } });
  if (path === "/api/v1/bench/scenarios/preview") {
    const input = route.request().postDataJSON();
    const result = input.template ? preview : previewScenario(input);
    previews.push(result);
    return route.fulfill({ json: result });
  }
  if (path === "/api/v1/bench/scenarios") {
    const input = route.request().postDataJSON() as ScenarioCreateRequest;
    creates.push(input);
    return route.fulfill({
      status: 201,
      json: {
        name: input.name,
        directory: input.directory,
        digest: input.expectedDigest,
        image: "sha256:fixture",
        definition: {
          name: input.name,
          path: input.directory,
          adapter: "scenario",
          config: { digest: input.expectedDigest },
        },
        files: [],
        nextSteps: [],
      },
    });
  }
  unexpected.push(`${route.request().method()} ${path}`);
  return route.fulfill({ status: 404, json: { error: "Unexpected synthetic request" } });
});
try {
  await page.goto(`http://127.0.0.1:${address.port}/evolution?tab=scenarios`);
  await page.getByLabel("Benchmark name", { exact: true }).fill("review-practice");
  await page
    .getByLabel("New directory on the daemon machine", { exact: true })
    .fill("/synthetic/review-practice");
  await page.getByRole("button", { name: "Preview tasks", exact: true }).click();
  const panel = page.getByRole("region", { name: "Scenario preview", exact: true });
  await panel.waitFor();
  if (process.argv.includes("--audit")) {
    const result = {
      evidence: "real Chromium, production preview, synthetic API; no Docker/model",
      tasks: preview.taskCount,
      taskSummaries: await panel.locator("details > summary").allTextContents(),
      hasSearch: (await panel.getByRole("searchbox", { name: "Search preview tasks" }).count()) > 0,
      hasDirectEdit:
        (await panel.getByRole("button", { name: "Edit this definition", exact: true }).count()) >
        0,
    };
    await writeFile(join(output, "audit.json"), JSON.stringify(result, null, 2));
    console.log(JSON.stringify({ output, ...result }));
  } else {
    const search = panel.getByRole("searchbox", { name: "Search preview tasks" });
    await search.waitFor();
    assert.equal(await panel.locator(".scenario-task").count(), 5);
    assert.equal(await panel.getByText("PRIVATE_REFERENCE_LAST", { exact: true }).count(), 0);
    await panel.getByRole("button", { name: "Next tasks", exact: true }).click();
    await panel.getByRole("status").filter({ hasText: "Tasks 6–10 of 12" }).waitFor();
    await panel.getByRole("button", { name: "Next tasks", exact: true }).click();
    await panel.getByText(last.title, { exact: true }).click();
    await panel.getByText(last.instruction, { exact: true }).waitFor();
    assert.equal(
      await panel.getByRole("button", { name: "Next tasks", exact: true }).isDisabled(),
      true,
    );
    checks.push(
      "All generated tasks are reachable through bounded pages, including the final task",
    );
    await panel.getByText("Input files", { exact: true }).last().click();
    await panel.getByText("LAST_INPUT_CONTENT", { exact: false }).waitFor();
    assert.equal(await panel.locator("script").count(), 0);
    assert.equal(await panel.getByText("PRIVATE_REFERENCE_LAST", { exact: true }).count(), 0);
    await panel.getByText("Reference outputs", { exact: true }).last().click();
    await panel.getByText("PRIVATE_REFERENCE_LAST", { exact: true }).waitFor();
    checks.push(
      "Input bytes and private reference outputs can be reviewed separately; markup stays literal text",
    );
    await search.fill("  CASE-012  ");
    await panel.getByRole("status").filter({ hasText: "1 matching task of 12" }).waitFor();
    assert.equal(await panel.locator(".scenario-task").count(), 1);
    assert.equal(await panel.getByText("PRIVATE_REFERENCE_LAST", { exact: true }).count(), 0);
    await search.fill("unusual record");
    assert.equal(await panel.locator(".scenario-task").count(), 1);
    await search.fill("absent-task");
    await panel.getByText("No tasks match this search.", { exact: true }).waitFor();
    await panel.getByRole("button", { name: "Clear task search", exact: true }).click();
    await panel.getByRole("status").filter({ hasText: "Tasks 1–5 of 12" }).waitFor();
    checks.push(
      "Search by ID, title or instruction resets paging and clears prior task/reference expansion",
    );
    for (const theme of ["light", "dark"]) {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.evaluate((theme) => {
        document.documentElement.dataset.theme = theme;
      }, theme);
      await search.fill("case-012");
      await panel.getByText(last.title, { exact: true }).click();
      await panel.scrollIntoViewIfNeeded();
      assert(await page.locator(".page").evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
      await page.screenshot({ path: join(output, `review-mobile-${theme}.png`), fullPage: true });
      await search.fill("");
    }
    checks.push("Task review fits a 390px viewport in light and dark themes");
    const previewCount = previews.length;
    await panel.getByRole("button", { name: "Edit this definition", exact: true }).focus();
    await page.keyboard.press("Enter");
    const json = page.getByRole("textbox", { name: "Scenario JSON", exact: true });
    await json.waitFor();
    await page.waitForFunction(() => document.activeElement?.id === "scenario-json");
    assert.deepEqual(JSON.parse(await json.inputValue()), preview.draft);
    assert.equal(
      await page.getByLabel("Benchmark name", { exact: true }).inputValue(),
      "review-practice",
    );
    assert.equal(
      await page.getByLabel("New directory on the daemon machine", { exact: true }).inputValue(),
      "/synthetic/review-practice",
    );
    assert.equal(
      await page.getByRole("button", { name: "Create frozen scenario", exact: true }).count(),
      0,
    );
    assert.equal(previews.length, previewCount);
    assert.equal(creates.length, 0);
    checks.push(
      "Direct editing retains every task, source, name and destination without clipboard/API writes, and invalidates the old preview",
    );
    const edited = JSON.parse(await json.inputValue());
    edited.tasks[11].instruction = "An explicitly edited final instruction";
    await json.fill(JSON.stringify(edited, null, 2));
    await page.reload();
    assert.deepEqual(JSON.parse(await json.inputValue()), edited);
    assert.equal(
      await page.getByRole("button", { name: "Create frozen scenario", exact: true }).count(),
      0,
    );
    await page.getByRole("button", { name: "Preview tasks", exact: true }).click();
    await panel.waitFor();
    const updated = previews.at(-1);
    assert(updated && updated.digest !== preview.digest);
    await page.getByRole("button", { name: "Create frozen scenario", exact: true }).click();
    await page.getByRole("region", { name: "Created scenario", exact: true }).waitFor();
    assert.equal(creates.length, 1);
    assert.deepEqual(creates[0]?.draft, updated.draft);
    assert.equal(creates[0]?.expectedDigest, updated.digest);
    checks.push(
      "Edited JSON survives refresh; creation uses only its newly reviewed definition and digest",
    );
    assert.deepEqual(errors, []);
    assert.deepEqual(unexpected, []);
    await writeFile(
      join(output, "result.json"),
      JSON.stringify(
        {
          evidence:
            "real Chromium, production preview; synthetic transport/create; no Docker/model",
          checks,
          errors,
          unexpected,
        },
        null,
        2,
      ),
    );
    console.log(JSON.stringify({ output, checks }));
  }
} catch (error) {
  await page
    .screenshot({ path: join(output, "failure.png"), fullPage: true })
    .catch(() => undefined);
  console.error(`Scenario review browser failed: ${output}`);
  throw error;
} finally {
  await browser.close();
  await server.close();
}
