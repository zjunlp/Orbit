// Real Chromium and clipboard; explicit API/SSE fixtures, no experiment submission.
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { createServer } from "vite";
import { RunSpec } from "../../../orbit/src/contracts/index.ts";
import { cliCommand, launchJson } from "../../src/lib/format.ts";
import { conversationRun } from "../fixtures/conversation.ts";

const output = await mkdtemp(join(tmpdir(), "orbit-launch-export-browser-"));
const server = await createServer({
  root: fileURLToPath(new URL("../..", import.meta.url)),
  cacheDir: join(output, "vite-cache"),
  logLevel: "error",
  server: { host: "127.0.0.1", port: 0, watch: null, hmr: false },
});
await server.listen();
const address = server.httpServer?.address();
assert(address && typeof address === "object");
const origin = `http://127.0.0.1:${address.port}`;
const browser = await chromium.launch({
  ...(process.env.ORBIT_CHROMIUM_PATH ? { executablePath: process.env.ORBIT_CHROMIUM_PATH } : {}),
  args: ["--no-sandbox"],
});
const context = await browser.newContext({
  viewport: { width: 1280, height: 900 },
  permissions: ["clipboard-read", "clipboard-write"],
});
await context.addInitScript(() => {
  class FixtureSource extends EventTarget {
    readyState = 1;
    static CLOSED = 2;
    constructor() {
      super();
      window.addEventListener("fixture-stream", (event) => {
        const { type, data } = (event as CustomEvent).detail;
        this.dispatchEvent(new MessageEvent(type, { data }));
      });
      setTimeout(() => this.dispatchEvent(new Event("open")), 0);
    }
    close() {
      this.readyState = 2;
    }
  }
  Object.defineProperty(window, "EventSource", { value: FixtureSource });
});
const page = await context.newPage();
const errors: string[] = [];
const unexpected: string[] = [];
page.on("pageerror", (error) => errors.push(error.message));
page.setDefaultTimeout(10000);
const run = conversationRun("launch-export");
run.folder = "research/two words ' 中文";
run.spec = RunSpec.parse({
  image: "synthetic",
  command: ["sh", "-c", "printf '%s' '$HOME {a,b}'\nORBIT_RUN_SPEC\n$(printf WRONG)"],
  resources: { gpus: 1, gpuReservationGB: 3.25, gpuModels: ["RTX"], cpus: 2, memGB: 4 },
  services: [{ name: "policy", image: "synthetic", gpusOf: "main", gpuReservationGB: 2 }],
  hooks: [{ service: "policy", command: "echo evidence" }],
  passEnv: ["TEST_MODEL_KEY"],
});
await page.route("**/api/v1/**", async (route) => {
  const request = route.request();
  const path = new URL(request.url()).pathname;
  if (request.method() !== "GET") unexpected.push(`${request.method()} ${path}`);
  if (path === "/api/v1/runs") return route.fulfill({ json: { runs: [run], next: null } });
  if (path === "/api/v1/health") return route.fulfill({ json: { ok: true } });
  if (path === "/api/v1/folders") return route.fulfill({ json: { folders: [] } });
  if (path === `/api/v1/runs/${run.id}`) return route.fulfill({ json: run });
  if (path.endsWith("/events")) return route.fulfill({ json: { events: [] } });
  if (path.endsWith("/artifacts")) return route.fulfill({ json: { files: [], truncated: false } });
  if (path.endsWith("/metrics"))
    return route.fulfill({ json: { series: [], summary: {}, invalidLines: 0 } });
  if (path.endsWith("/logs"))
    return route.fulfill({ json: { text: "", offset: 0, next: 0, size: 0, eof: true } });
  unexpected.push(`${request.method()} ${path}`);
  return route.fulfill({ status: 404, json: { error: "Unexpected synthetic request" } });
});
const open = async () => {
  await page.goto(`${origin}/runs/${run.id}`);
  await page.getByRole("button", { name: "Reuse setup", exact: true }).click();
  await page.getByRole("dialog").waitFor();
};
const clipboard = () => page.evaluate(() => navigator.clipboard.readText());
const download = async () => {
  const pending = page.waitForEvent("download");
  await page.getByRole("link", { name: "Download JSON", exact: true }).click();
  const file = await pending;
  assert.equal(file.suggestedFilename(), `orbit-${run.id}.json`);
  const path = await file.path();
  assert(path);
  return JSON.parse(await readFile(path, "utf8"));
};
try {
  await open();
  const command = page.getByRole("textbox", { name: "Reusable setup command", exact: true });
  assert.equal(await page.getByLabel("Command action").inputValue(), "check");
  assert.equal(await command.inputValue(), cliCommand(run, true));
  await page.getByRole("button", { name: "Copy check command", exact: true }).click();
  assert.equal(await clipboard(), cliCommand(run, true));
  await page.getByLabel("Command action").selectOption("launch");
  await page.getByRole("button", { name: "Copy launch command", exact: true }).click();
  assert.equal(await clipboard(), cliCommand(run));
  assert.deepEqual(await download(), run.spec);
  await page.getByText("Review configuration JSON", { exact: true }).click();
  await page.getByRole("button", { name: "Copy configuration JSON", exact: true }).click();
  assert.equal(await clipboard(), launchJson(run));
  const original = structuredClone(run);
  run.folder = "updated-folder";
  await page.evaluate((value) => {
    window.dispatchEvent(
      new CustomEvent("fixture-stream", {
        detail: { type: "run", data: JSON.stringify(value) },
      }),
    );
  }, run);
  await page.getByRole("button", { name: "Copy launch command", exact: true }).click();
  assert.equal(await clipboard(), cliCommand(original));
  await page.keyboard.press("Escape");
  await page.getByRole("dialog").waitFor({ state: "detached" });
  assert.equal(await page.getByRole("dialog").count(), 0);
  assert.equal(
    await page.evaluate(() => document.activeElement?.textContent?.trim()),
    "Reuse setup",
  );
  await page.getByRole("button", { name: "Reuse setup", exact: true }).click();
  assert.equal(await command.inputValue(), cliCommand(run, true));
  await page.getByRole("button", { name: "Close", exact: true }).click();
  console.log("passed: full configuration, clipboard, download, snapshot and keyboard focus");

  run.spec = RunSpec.parse({
    backend: "process",
    project: "/prepared/project",
    command: ["python", "train.py"],
    cwd: "/prepared/runtime",
    resources: { cpus: 1, memGB: 0.5 },
  });
  await open();
  assert(await page.getByText("Native process", { exact: true }).isVisible());
  assert.deepEqual(await download(), run.spec);
  await page.getByRole("button", { name: "Close", exact: true }).click();
  run.spec = {
    ...RunSpec.parse({ image: "synthetic", command: ["true"], timeoutMin: 10 }),
    warm: { idleTimeoutMin: 1, maxSteps: 3 },
  };
  await open();
  assert(await page.getByText(/Warm has been retired/).isVisible());
  assert(
    await page
      .locator('option[value="launch"]')
      .evaluate((option: HTMLOptionElement) => option.disabled),
  );
  await page.getByLabel("Command action").focus();
  await page.keyboard.press("ArrowDown");
  assert.equal(await page.getByLabel("Command action").inputValue(), "check");
  assert.deepEqual(await download(), run.spec);
  await page.getByRole("button", { name: "Close", exact: true }).click();
  run.spec = { ...original.spec, tags: { job: "benchmark-a", trial: "trial-a", phase: "solve" } };
  await open();
  assert.equal(
    await page
      .getByRole("link", { name: "Copy evaluation setup", exact: true })
      .getAttribute("href"),
    "/bench/new?from=benchmark-a",
  );
  for (const width of [320, 390, 900]) {
    await page.setViewportSize({ width, height: 900 });
    for (const theme of ["light", "dark"]) {
      await page.evaluate((value) => {
        document.documentElement.dataset.theme = value;
      }, theme);
      const fits = await page.getByRole("dialog").evaluate((element) => {
        const box = element.getBoundingClientRect();
        return (
          box.left >= 0 && box.right <= innerWidth && element.scrollWidth <= element.clientWidth + 1
        );
      });
      assert(fits, `${width}px ${theme} dialog must fit without horizontal scrolling`);
      await page.screenshot({ path: join(output, `reuse-${width}-${theme}.png`) });
    }
  }
  await page.getByRole("button", { name: "Close", exact: true }).click();
  console.log(
    "passed: process settings and historical Warm export, benchmark handoff and responsive light/dark layouts",
  );

  run.spec = { ...original.spec, env: { LONG_VALUE: "中文".repeat(14000) } };
  await open();
  assert((await command.inputValue()).length < 24100);
  await page.getByRole("button", { name: "Copy check command", exact: true }).click();
  assert.equal(await clipboard(), cliCommand(run, true));
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async () => {
          throw new Error("Synthetic clipboard denial");
        },
      },
    });
  });
  await page.getByRole("button", { name: "Copy check command", exact: true }).click();
  assert(await page.evaluate(() => window.isSecureContext));
  await page
    .getByText("Copy failed. Check your browser’s clipboard permissions.", { exact: true })
    .waitFor();
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", { value: undefined });
  });
  await page.getByRole("button", { name: "Copy check command", exact: true }).click();
  await page
    .getByText("Copy failed. Clipboard access is unavailable in this browser.", { exact: true })
    .waitFor();
  assert.deepEqual(await download(), run.spec);
  await page.getByRole("button", { name: "Close", exact: true }).click();
  run.spec.env = { LONG_VALUE: "中".repeat(360000) };
  await open();
  await page.getByRole("alert").filter({ hasText: "exceeds the CLI" }).waitFor();
  assert.equal(
    await page.getByRole("button", { name: "Copy check command", exact: true }).count(),
    0,
  );
  assert.deepEqual(await download(), run.spec);
  assert.deepEqual(unexpected, []);
  assert.deepEqual(errors, []);
  console.log(
    "passed: bounded preview, full copies, clipboard fallback, byte limit and no mutation requests",
  );
  await writeFile(
    join(output, "result.json"),
    JSON.stringify({ status: "passed", errors, unexpected }, null, 2),
  );
} catch (error) {
  await writeFile(
    join(output, "failure.json"),
    JSON.stringify({ error: String(error), errors, unexpected }, null, 2),
  );
  await page.screenshot({ path: join(output, "failure.png") }).catch(() => undefined);
  throw error;
} finally {
  console.log(`artifacts: ${output}`);
  await context.close();
  await browser.close();
  await server.close();
}
