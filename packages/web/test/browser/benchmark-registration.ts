// Synthetic HTTP UI interactions; this does not validate a real adapter or daemon registration.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import type { Route } from "playwright-core";
import { browserFixture } from "../fixtures/browser.ts";

await using resources = new AsyncDisposableStack();
const { base, browser, output } = await browserFixture(resources, "registration");
const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
const page = await context.newPage();
const errors: string[] = [];
page.on("pageerror", (error) => errors.push(error.message));
const prompts: string[] = [];
let discard = false;
page.on("dialog", (dialog) => {
  prompts.push(dialog.message());
  if (discard) void dialog.accept();
  else void dialog.dismiss();
});
let checks = 0;
let writes = 0;
let hold = false;
let held: Route | undefined;
let existing = false;
let conflict = false;
const registration = Promise.withResolvers<void>();
const definition = (name = "synthetic") => ({
  name,
  adapter: "/synthetic/adapter.py",
  path: "/synthetic/tasks",
  config: { setting: "not-displayed-in-review" },
  env: { NONSECRET: "not-displayed-in-review" },
  passEnv: ["JUDGE_TOKEN"],
});
const review = (input: unknown) => ({
  definition: input,
  coverage: {
    total: 3,
    supported: 2,
    suites: [{ suite: "synthetic-suite", total: 3, supported: 2 }],
    reasons: [{ reason: "Synthetic unsupported case", tasks: 1, suites: ["synthetic-suite"] }],
  },
  metrics: [{ name: "accuracy" }],
  capabilities: { methods: ["empty", "oracle"] },
  existing,
});
await context.route("**/api/v1/**", async (route) => {
  const url = new URL(route.request().url());
  if (url.pathname.endsWith("/stream"))
    return route.fulfill({ contentType: "text/event-stream", body: ": synthetic\n\n" });
  if (url.pathname.endsWith("/bench/jobs"))
    return route.fulfill({ json: { jobs: [], next: null } });
  if (url.pathname.endsWith("/benchmarks") && route.request().method() === "GET")
    return route.fulfill({ json: { benchmarks: [] } });
  if (url.pathname.endsWith("/benchmarks/check")) {
    checks++;
    if (hold) {
      held = route;
      return;
    }
    return route.fulfill({ json: review(route.request().postDataJSON()) });
  }
  if (url.pathname.endsWith("/benchmarks") && route.request().method() === "POST") {
    writes++;
    assert.equal(url.searchParams.get("createOnly"), "true");
    if (conflict)
      return route.fulfill({ status: 409, json: { error: "Synthetic concurrent name conflict" } });
    await registration.promise;
    return route.fulfill({
      json: { ...route.request().postDataJSON(), createdAt: "2026-11-26", updatedAt: "2026-11-26" },
    });
  }
  if (url.pathname.endsWith("/bench/init"))
    return route.fulfill({
      json: {
        directory: "/tmp/synthetic",
        files: ["benchmark.json"],
        nextSteps: ["orbit bench add-file benchmark.json"],
        definition: definition("tutorial"),
      },
    });
  await route.fulfill({ json: {} });
});
try {
  const add = page.getByRole("link", { name: "Add a benchmark", exact: true });
  const tutorial = page.getByRole("button", { name: "Show tutorial form", exact: true });
  const openImport = page.getByRole("button", { name: "Import definition", exact: true });
  await page.goto(base);
  await add.press("Enter");
  await openImport.press("Enter");
  const input = page.getByRole("textbox", { name: "Definition JSON", exact: true });
  const check = page.getByRole("button", { name: "Check definition", exact: true });
  const register = page.getByRole("button", { name: "Register local setup", exact: true });
  await input.fill("{");
  await check.click();
  await page.getByRole("alert").filter({ hasText: "valid benchmark JSON" }).waitFor();
  assert.equal(checks, 0);
  await input.fill(JSON.stringify(definition()));
  await page.goBack();
  await page.waitForURL("**/benchmarks?mode=add");
  assert.match(prompts.pop() ?? "", /discard.*definition/);
  assert.equal(await input.inputValue(), JSON.stringify(definition()));
  await tutorial.press("Enter");
  await page.getByRole("link", { name: "All benchmarks", exact: true }).press("Enter");
  assert.match(prompts.pop() ?? "", /discard.*definition/);
  await openImport.press("Enter");
  assert.equal(await input.inputValue(), JSON.stringify(definition()));
  assert.doesNotMatch(
    await page.evaluate(() =>
      JSON.stringify([localStorage, sessionStorage, history.state, location.href]),
    ),
    /not-displayed-in-review/,
  );
  await check.focus();
  await page.keyboard.press("Enter");
  const checked = page.getByRole("region", { name: "Checked definition", exact: true });
  await checked.waitFor();
  assert.equal(
    await page
      .getByRole("heading", { name: "Checked definition", exact: true })
      .evaluate((element) => element === document.activeElement),
    true,
  );
  assert.equal(writes, 0);
  assert.doesNotMatch(await checked.innerText(), /not-displayed-in-review/);
  await checked.getByText("Suite coverage (1)", { exact: true }).click();
  await checked.getByText("Unsupported reasons (1)", { exact: true }).click();
  assert.match(await checked.innerText(), /2 supported \/ 3 listed/);
  assert.match(await checked.innerText(), /JUDGE_TOKEN/);
  await input.fill(JSON.stringify(definition("changed")));
  assert.equal(await checked.count(), 0);
  assert.equal(await register.isDisabled(), true);
  hold = true;
  await check.click();
  await page.waitForFunction(() => document.body.innerText.includes("Checking definition…"));
  while (!held) await new Promise((resolve) => setTimeout(resolve, 10));
  await input.fill(JSON.stringify(definition("newer")));
  hold = false;
  await check.click();
  await checked.waitFor();
  assert.match(await checked.innerText(), /newer/);
  await held.fulfill({ json: review(definition("changed")) });
  await page.getByRole("button", { name: "Check definition", exact: true }).waitFor();
  assert.match(await checked.innerText(), /newer/);
  existing = true;
  await check.click();
  await page.getByRole("link", { name: "View existing setup", exact: true }).waitFor();
  assert.equal(await register.isDisabled(), true);
  existing = false;
  await input.fill(JSON.stringify(definition("unique")));
  await check.click();
  await checked.waitFor();
  conflict = true;
  await register.click();
  await page.getByRole("alert").filter({ hasText: "concurrent name conflict" }).waitFor();
  assert.equal(await register.isDisabled(), true);
  assert(await tutorial.isEnabled());
  conflict = false;
  await check.click();
  await checked.waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  await checked.scrollIntoViewIfNeeded();
  await page.screenshot({ path: resolve(output, "narrow-review.png"), fullPage: true });
  assert.equal(
    await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth),
    false,
  );
  await register.press("Enter");
  await page.getByRole("button", { name: "Registering…", exact: true }).waitFor();
  assert(await tutorial.isDisabled());
  await page.goBack();
  await page.waitForURL("**/benchmarks?mode=add");
  assert.match(prompts.pop() ?? "", /will not cancel/);
  assert(await tutorial.isDisabled());
  registration.resolve();
  const success = page.getByRole("region", { name: "Benchmark registered", exact: true });
  await success.waitFor();
  assert.equal(writes, 2);
  assert(await tutorial.isEnabled());
  assert.equal(
    await page
      .getByRole("heading", { name: "Local setup registered", exact: true })
      .evaluate((element) => element === document.activeElement),
    true,
  );
  assert.match(
    (await success
      .getByRole("link", { name: "View setup and task coverage" })
      .getAttribute("href")) ?? "",
    /ptab=coverage/,
  );
  assert.equal(
    await success.getByRole("link", { name: "Evaluate", exact: true }).getAttribute("href"),
    "/bench/new?benchmark=unique",
  );
  assert.equal(new URL(page.url()).searchParams.has("definition"), false);
  await page.screenshot({ path: resolve(output, "narrow-success.png"), fullPage: true });
  await page.goBack();
  await add.press("Enter");
  assert.deepEqual(prompts, []);
  await openImport.press("Enter");
  await page.evaluate(
    (oldText) => {
      const original = File.prototype.text;
      File.prototype.text = function () {
        if (this.name !== "slow.json") return original.call(this);
        return new Promise<string>((resolve) =>
          setTimeout(() => {
            resolve(oldText);
            document.documentElement.dataset.slowFileRead = "done";
          }, 400),
        );
      };
    },
    JSON.stringify(definition("stale-file")),
  );
  await page
    .getByLabel("Definition JSON file", { exact: true })
    .setInputFiles({ name: "slow.json", mimeType: "application/json", buffer: Buffer.from("{}") });
  await input.fill(JSON.stringify(definition("after-slow-file")));
  await check.click();
  await checked.waitFor();
  await page.waitForFunction(() => document.documentElement.dataset.slowFileRead === "done");
  assert.match(await input.inputValue(), /after-slow-file/);
  assert.match(await checked.innerText(), /after-slow-file/);
  await page.getByLabel("Definition JSON file", { exact: true }).setInputFiles({
    name: "fixture.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(definition("upload"))),
  });
  await page.waitForFunction(() => document.querySelector("textarea")?.value.includes("upload"));
  await check.click();
  await checked.waitFor();
  await page.setViewportSize({ width: 1440, height: 1000 });
  await checked.scrollIntoViewIfNeeded();
  await page.screenshot({ path: resolve(output, "desktop.png"), fullPage: true });
  await page.getByLabel("Definition JSON file", { exact: true }).setInputFiles({
    name: "too-big.json",
    mimeType: "application/json",
    buffer: Buffer.alloc(1024 * 1024 + 1),
  });
  await page.getByRole("alert").filter({ hasText: "1 MiB" }).waitFor();
  assert.equal(await input.inputValue(), JSON.stringify(definition("upload")));
  assert(await register.isDisabled());
  await tutorial.click();
  await page.getByRole("textbox", { name: "Benchmark name", exact: true }).fill("tutorial");
  const directory = page.getByRole("textbox", { name: "New directory on the daemon machine" });
  await directory.focus();
  const session = await context.newCDPSession(page);
  const text = "/tmp/synthetic";
  await session.send("Input.imeSetComposition", {
    text,
    selectionStart: text.length,
    selectionEnd: text.length,
  });
  await directory.press("Enter");
  assert(await directory.isEditable(), "Confirming composition must not create files");
  await session.send("Input.insertText", { text });
  assert.equal(await directory.inputValue(), text);
  await directory.press("Enter");
  const proceed = page.getByRole("button", { name: "Continue to registration", exact: true });
  discard = true;
  await proceed.press("Enter");
  assert.match(prompts.pop() ?? "", /replace.*definition/i);
  discard = false;
  assert.equal(
    await page
      .getByRole("heading", { name: "Import an existing definition" })
      .evaluate((heading) => heading === document.activeElement),
    true,
  );
  const generated = await input.inputValue();
  assert.deepEqual(JSON.parse(generated), definition("tutorial"));
  assert.equal(await checked.count(), 0);
  assert.equal(await register.isDisabled(), true);
  await tutorial.press("Enter");
  await proceed.press("Enter");
  assert.equal(await input.inputValue(), generated);
  assert.deepEqual(prompts, []);

  const edited = JSON.stringify(definition("renamed-tutorial"));
  await input.fill(edited);
  await page.route(
    "**/api/v1/benchmarks/check",
    (route) => route.fulfill({ status: 503, json: { error: "Synthetic check unavailable" } }),
    { times: 1 },
  );
  await check.click();
  await page.getByRole("alert").filter({ hasText: "Synthetic check unavailable" }).waitFor();
  await tutorial.press("Enter");
  await proceed.press("Enter");
  assert.match(prompts.pop() ?? "", /replace.*definition/i);
  assert(await proceed.isVisible());
  await openImport.press("Enter");
  assert.equal(await input.inputValue(), edited);
  assert(await register.isDisabled());
  assert.equal(writes, 2);
  discard = true;
  await page.goBack();
  await add.waitFor();
  assert.match(prompts.pop() ?? "", /discard.*definition/);
  await page.goForward();
  await openImport.press("Enter");
  assert.equal(await input.inputValue(), "");
  assert.deepEqual(prompts, []);
  assert.deepEqual(errors, []);
  console.log(
    "passed: synthetic HTTP parsing, upload limits, check without registration, edit invalidation, stale check, duplicate and concurrent conflict, explicit registration, tutorial handoff, keyboard and 390px layout",
  );
} finally {
  await context.close();
}
