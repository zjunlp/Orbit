// Real Chromium and bounded log reader with synthetic warm API states; no Docker or model calls.
import assert from "node:assert/strict";
import { appendFile, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Run, type WarmLog, type WarmStep } from "@zjunlp/orbit/contracts";
import { chromium } from "playwright-core";
import { createServer } from "vite";
import { Redactor } from "../../../orbit/src/lib/redact.ts";
import { readLog } from "../../../orbit/src/records/index.ts";
import { conversationRun } from "../fixtures/conversation.ts";

const output = await mkdtemp(join(tmpdir(), "orbit-warm-logs-browser-"));
const secret = "SYNTHETIC-SECRET-NOT-A-CREDENTIAL";
const redactor = new Redactor([secret]);
const text = `BEGINNING-MARKER\n${"Progress output for candidate generation\n".repeat(3200)}FINAL_FAILURE_DETAIL: candidate_tools is missing\n${secret}\n${" ".repeat(80)}\n`;
const firstFile = join(output, "failed-log.txt");
const liveFile = join(output, "live-log.txt");
await writeFile(firstFile, text);
await writeFile(liveFile, text.replace("FINAL_FAILURE_DETAIL", "LIVE-INITIAL-MARKER"));
function environment(id: string, state: WarmStep["state"]): Run {
  const base = conversationRun(id);
  return Run.parse({
    ...base,
    spec: { ...base.spec, name: id, timeoutMin: 120, warm: {} },
    state: "running",
    cleanup: "pending",
    endedAt: null,
    containerId: `synthetic-${id}`,
    warm: {
      startupMs: 100,
      readyAt: base.createdAt,
      closing: false,
      steps: [
        {
          requestId: "initial",
          index: 0,
          name: id,
          command: ["synthetic-candidate"],
          resetWorkspace: false,
          timeoutMin: 10,
          state,
          submittedAt: base.createdAt,
          startedAt: base.createdAt,
          endedAt: state === "running" ? null : base.createdAt,
          exitCode: state === "running" ? null : 7,
          reason: state === "running" ? null : "command exited 7",
          output: "warm/0000",
        },
      ],
    },
  });
}
const failed = environment("failed-candidate", "failed");
const live = environment("live-candidate", "running");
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
const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
page.setDefaultTimeout(15000);
const errors: string[] = [],
  unexpected: string[] = [],
  checks: string[] = [];
const requests: { run: string; offset: number; limit: number; result?: WarmLog }[] = [];
let failure = false;
let legacy = false;
let held: { run: string; offset?: number; seen: () => void; gate: Promise<void> } | null = null;
const releases: (() => void)[] = [];
function hold(run: string, offset?: number) {
  let seen = () => {},
    release = () => {};
  const observed = new Promise<void>((resolve) => {
    seen = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  held = { run, offset, seen, gate };
  releases.push(release);
  return { observed, release };
}
page.on("pageerror", (error) => errors.push(error.message));
await page.route("**/api/v1/**", async (route) => {
  const url = new URL(route.request().url()),
    path = url.pathname;
  if (path === "/api/v1/stream")
    return route.fulfill({ contentType: "text/event-stream", body: ": fixture\n\n" });
  if (path === "/api/v1/health") return route.fulfill({ json: { ok: true } });
  if (path === "/api/v1/runs") return route.fulfill({ json: { runs: [failed, live], next: null } });
  const detail = [failed, live].find((run) => path === `/api/v1/runs/${run.id}/warm`);
  if (detail) return route.fulfill({ json: detail });
  const run = [failed, live].find(
    (run) => path === `/api/v1/runs/${run.id}/warm/steps/initial/log`,
  );
  if (run) {
    const offset = Number(url.searchParams.get("offset")),
      limit = Number(url.searchParams.get("limit"));
    const request: (typeof requests)[number] = { run: run.id, offset, limit };
    requests.push(request);
    assert.equal(limit, 65536);
    const chunk = await readLog(
      run === failed ? firstFile : liveFile,
      offset,
      limit,
      run === failed,
      redactor,
    );
    const result = { ...chunk, truncated: chunk.offset > 0 || chunk.next < chunk.size };
    request.result = result;
    if (held?.run === run.id && (held.offset === undefined || held.offset === offset)) {
      const wait = held;
      held = null;
      wait.seen();
      await wait.gate;
    }
    if (failure) {
      failure = false;
      return route.fulfill({ status: 503, json: { error: "Synthetic log unavailable" } });
    }
    if (legacy) return route.fulfill({ json: { text: "OLD HEAD RESPONSE", truncated: true } });
    return route.fulfill({ json: result });
  }
  unexpected.push(path);
  return route.fulfill({ status: 404, json: { error: "Unexpected synthetic request" } });
});
const log = page.getByRole("region", { name: "Log for failed-candidate", exact: true });
const readText = () => log.locator("pre").innerText();
async function select(id: string) {
  const library = page.locator(".warm-library:not(.warm-candidate-history)");
  if (!(await library.evaluate((element) => (element as HTMLDetailsElement).open)))
    await library.locator("summary").click();
  await page.getByRole("button", { name: new RegExp(`^${id}`) }).click();
  await page.getByRole("button", { name: "Show step log", exact: true }).click();
}
try {
  await page.goto(
    `http://127.0.0.1:${address.port}/evolution?tab=environments&environment=${failed.id}`,
  );
  const first = hold(failed.id);
  await page.getByRole("button", { name: "Show step log", exact: true }).click();
  await first.observed;
  const pageTop = await page.locator(".page").evaluate((element) => element.scrollTop);
  first.release();
  await log.getByText(/FINAL_FAILURE_DETAIL/).waitFor();
  assert.equal(requests[0]?.offset, -65536);
  assert(!(await readText()).includes(secret));
  assert((await readText()).includes("[redacted]"));
  assert(
    await log
      .locator("pre")
      .evaluate((element) => element.scrollTop + element.clientHeight >= element.scrollHeight - 1),
  );
  assert.equal(await page.locator(".page").evaluate((element) => element.scrollTop), pageTop);
  checks.push(
    "Opening a failed long step defaults to its bounded redacted tail and shows the final failure; only the log viewport scrolls",
  );

  await log.getByRole("button", { name: "Beginning", exact: true }).click();
  await log.getByText(/BEGINNING-MARKER/).waitFor();
  assert(!(await readText()).includes("FINAL_FAILURE_DETAIL"));
  assert(await log.getByRole("button", { name: "Previous", exact: true }).isDisabled());
  const headNext = requests.at(-1)?.result?.next;
  assert(headNext);
  await log.getByRole("button", { name: "Next", exact: true }).click();
  await log.getByText(new RegExp(`Bytes ${headNext.toLocaleString()}`)).waitFor();
  assert.equal(requests.at(-1)?.offset, headNext);
  await log.getByRole("button", { name: "Previous", exact: true }).click();
  await log.getByText(/BEGINNING-MARKER/).waitFor();
  checks.push(
    "Beginning and adjacent windows use original byte offsets rather than redacted text length",
  );

  const stale = hold(failed.id, 0);
  await log.getByRole("button", { name: "Beginning", exact: true }).click();
  await stale.observed;
  assert.equal(await log.locator("pre").count(), 0);
  await log.getByRole("button", { name: "Latest", exact: true }).click();
  await log.getByText(/FINAL_FAILURE_DETAIL/).waitFor();
  stale.release();
  await page.waitForTimeout(100);
  assert(!(await readText()).includes("BEGINNING-MARKER"));
  checks.push(
    "Switching windows clears old content and a delayed Beginning response cannot replace Latest",
  );

  failure = true;
  await log.getByRole("button", { name: "Beginning", exact: true }).click();
  await log.getByRole("alert").filter({ hasText: "Synthetic log unavailable" }).waitFor();
  assert.equal(await log.locator("pre").count(), 0);
  await log.getByRole("button", { name: "Retry log", exact: true }).click();
  await log.getByText(/BEGINNING-MARKER/).waitFor();
  assert.equal(requests.at(-1)?.offset, 0);
  checks.push("A failed new window hides the old text and Retry repeats the requested offset");

  legacy = true;
  await log.getByRole("button", { name: "Latest", exact: true }).click();
  await log.getByRole("alert").filter({ hasText: "valid log window" }).waitFor();
  assert.equal(await log.getByText("OLD HEAD RESPONSE", { exact: true }).count(), 0);
  legacy = false;
  await log.getByRole("button", { name: "Retry log", exact: true }).click();
  await log.getByText(/FINAL_FAILURE_DETAIL/).waitFor();
  checks.push("A legacy response without window metadata cannot be mislabeled as latest output");

  const oldContext = hold(failed.id);
  await log.getByRole("button", { name: "Latest", exact: true }).click();
  await oldContext.observed;
  await select(live.id);
  const liveLog = page.getByRole("region", { name: "Log for live-candidate", exact: true });
  await liveLog.getByText(/LIVE-INITIAL-MARKER/).waitFor();
  oldContext.release();
  await page.waitForTimeout(100);
  assert.equal(await log.count(), 0);
  assert(!(await liveLog.locator("pre").innerText()).includes("FINAL_FAILURE_DETAIL"));
  checks.push(
    "A delayed response from another environment cannot replace the currently selected step log",
  );

  const livePre = liveLog.locator("pre");
  await liveLog.getByRole("button", { name: "Beginning", exact: true }).click();
  await liveLog.getByText(/BEGINNING-MARKER/).waitFor();
  await livePre.scrollIntoViewIfNeeded();
  await livePre.hover();
  await page.mouse.wheel(0, 250);
  await page.waitForFunction(
    () => (document.querySelector<HTMLElement>(".warm-step-log pre")?.scrollTop ?? 0) > 100,
  );
  const fixedTop = await livePre.evaluate((element) => element.scrollTop);
  const beforeTerminal = requests.length;
  const liveStep = live.warm?.steps[0];
  assert(liveStep);
  liveStep.state = "failed";
  liveStep.endedAt = "2026-12-01T01:00:00Z";
  for (let attempt = 0; requests.length === beforeTerminal && attempt < 100; attempt++)
    await page.waitForTimeout(50);
  assert(requests.length > beforeTerminal);
  await page.waitForTimeout(100);
  assert.equal(await livePre.evaluate((element) => element.scrollTop), fixedTop);
  liveStep.state = "running";
  liveStep.endedAt = null;
  await liveLog.getByRole("button", { name: "Latest", exact: true }).click();
  await liveLog.getByText(/Following latest output/).waitFor();
  checks.push(
    "A fixed window keeps its internal reading position when the command finishes and its status refreshes",
  );
  await livePre.scrollIntoViewIfNeeded();
  const previousText = await livePre.innerText();
  await appendFile(liveFile, `NEW-LIVE-OUTPUT\n${" ".repeat(80)}\n`);
  const inFlight = hold(live.id);
  await liveLog.getByRole("button", { name: "Latest", exact: true }).click();
  await inFlight.observed;
  // Reopen the prior window to have visible text while the next live poll is pending.
  inFlight.release();
  await liveLog.getByText(/NEW-LIVE-OUTPUT/).waitFor();
  const heldPoll = hold(live.id);
  await heldPoll.observed;
  await livePre.hover();
  await page.mouse.wheel(0, -200);
  await liveLog.getByText(/Reading paused output/).waitFor();
  const pausedText = await livePre.innerText();
  const pausedTop = await livePre.evaluate((element) => element.scrollTop);
  const pausedPage = await page.locator(".page").evaluate((element) => element.scrollTop);
  await appendFile(liveFile, `OUTPUT-AFTER-PAUSE\n${" ".repeat(80)}\n`);
  heldPoll.release();
  await page.waitForTimeout(1800);
  assert.equal(await livePre.innerText(), pausedText);
  assert.equal(await livePre.evaluate((element) => element.scrollTop), pausedTop);
  assert.equal(await page.locator(".page").evaluate((element) => element.scrollTop), pausedPage);
  assert.notEqual(previousText, pausedText);
  await liveLog.getByRole("button", { name: "Latest", exact: true }).click();
  await liveLog.getByText(/OUTPUT-AFTER-PAUSE/).waitFor();
  assert(
    await livePre.evaluate(
      (element) => element.scrollTop + element.clientHeight >= element.scrollHeight - 1,
    ),
  );
  checks.push(
    "Real upward wheel scrolling freezes the displayed window and cancels pending live refresh; Latest explicitly resumes following without scrolling the page",
  );

  await writeFile(liveFile, secret.slice(0, 8));
  await liveLog.getByRole("button", { name: "Latest", exact: true }).click();
  await liveLog.getByText("Waiting for complete output…", { exact: true }).waitFor();
  assert(await liveLog.getByRole("button", { name: "Next", exact: true }).isDisabled());
  assert(!(await livePre.innerText()).includes(secret.slice(0, 8)));
  checks.push(
    "A withheld live tail remains pending and disables nonadvancing Next without exposing partial secret bytes",
  );

  await select(failed.id);
  await log.getByText(/FINAL_FAILURE_DETAIL/).waitFor();
  for (const theme of ["light", "dark"]) {
    await page.evaluate((theme) => {
      document.documentElement.dataset.theme = theme;
    }, theme);
    await page.setViewportSize({ width: 390, height: 844 });
    await log.scrollIntoViewIfNeeded();
    await page.waitForFunction(() => {
      const pre = document.querySelector<HTMLElement>(".warm-step-log pre");
      return pre && pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 1;
    });
    assert(
      await page
        .locator(".page")
        .evaluate((element) => element.scrollWidth <= element.clientWidth + 1),
    );
    await page.screenshot({ path: join(output, `log-mobile-${theme}.png`), fullPage: true });
  }
  checks.push("Step window controls and failure output fit a 390px viewport in both themes");
  assert.deepEqual(errors, []);
  assert.deepEqual(unexpected, []);
  await writeFile(
    join(output, "result.json"),
    JSON.stringify(
      { evidence: "real Chromium and bounded reader; synthetic warm API; no model/Docker", checks },
      null,
      2,
    ),
  );
  console.log(JSON.stringify({ output, checks }, null, 2));
} catch (error) {
  await page
    .screenshot({ path: join(output, "failure.png"), fullPage: true })
    .catch(() => undefined);
  console.error(`Warm log browser failed: ${output}`);
  throw error;
} finally {
  for (const release of releases) release();
  await browser.close();
  await server.close();
}
