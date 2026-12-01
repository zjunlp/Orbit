// Real Chromium and explicit synthetic Run admission; no daemon, Docker or model execution.
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Run, type RunSpecInput } from "@zjunlp/orbit/contracts";
import { chromium } from "playwright-core";
import { createServer } from "vite";
import { contentDigest } from "../../../orbit/src/lib/content-digest.ts";
import { conversationRun } from "../fixtures/conversation.ts";

const output = await mkdtemp(join(tmpdir(), "orbit-warm-creation-browser-"));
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
const checks: string[] = [];
const errors: string[] = [];
const unexpected: string[] = [];
type Mode =
  | "lost"
  | "unsent"
  | "pending"
  | "normal"
  | "no-receipt"
  | "wrong-digest"
  | "unsupported"
  | "bad-lookup"
  | "preflight-failure"
  | "held-check"
  | "legacy-after-probe";
async function waitFor(check: () => boolean) {
  const until = Date.now() + 10_000;
  while (!check()) {
    assert(Date.now() < until, "Synthetic request not observed");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
async function fixture(initialMode: Mode, blockedStorage = false) {
  const context = await browser.newContext({ viewport: { width: 1200, height: 900 } });
  if (blockedStorage)
    await context.addInitScript(() => {
      const set = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        if (key.startsWith("orbit.warm-creation."))
          throw new DOMException("Synthetic storage denied", "SecurityError");
        return set.call(this, key, value);
      };
    });
  const page = await context.newPage();
  page.setDefaultTimeout(12_000);
  page.on("pageerror", (error) => errors.push(error.message));
  let mode = initialMode;
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const accepted = new Map<string, Run>();
  const inFlight = new Map<string, Promise<Run>>();
  const submissions: { input: { requestId: string; spec: RunSpecInput }; folder: string }[] = [];
  let preflights = 0;
  const checkedSpecs: RunSpecInput[] = [];
  let sequence = 0;
  let heldLookup: { id: string; gate: Promise<void>; seen: () => void } | undefined;
  const holdLookup = (id: string) => {
    let release = () => {};
    let seen = () => {};
    const observed = new Promise<void>((resolve) => {
      seen = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    heldLookup = { id, gate, seen };
    return { release, observed };
  };
  const create = (requestId: string, spec: RunSpecInput, folder: string) => {
    const run = Run.parse({
      ...conversationRun(`created-${++sequence}`),
      spec,
      state: "queued",
      cleanup: "pending",
      startedAt: null,
      endedAt: null,
      exitCode: null,
      warm: { startupMs: null, readyAt: null, closing: false, steps: [] },
      submission: { requestId, payloadDigest: contentDigest({ spec, folder }) },
    });
    if (mode === "no-receipt") delete run.submission;
    if (mode === "wrong-digest" && run.submission)
      run.submission.payloadDigest = `sha256:${"b".repeat(64)}`;
    accepted.set(requestId, run);
    return run;
  };
  await context.route("**/api/v1/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    if (path === "/api/v1/stream")
      return route.fulfill({ contentType: "text/event-stream", body: ": fixture\n\n" });
    if (path === "/api/v1/health") return route.fulfill({ json: { ok: true } });
    if (path === "/api/v1/auth") return route.fulfill({ json: { profiles: [] } });
    if (path === "/api/v1/benchmarks") return route.fulfill({ json: { benchmarks: [] } });
    if (path === "/api/v1/runs/check") {
      preflights++;
      checkedSpecs.push(request.postDataJSON() as RunSpecInput);
      if (mode === "held-check") await gate;
      return route.fulfill({
        json: {
          checks:
            mode === "preflight-failure"
              ? [{ name: "fixture", ok: false, detail: "Synthetic preflight blocked" }]
              : [],
        },
      });
    }
    if (path.startsWith("/api/v1/runs/submissions/")) {
      if (mode === "unsupported")
        return route.fulfill({ status: 404, json: { error: "Unknown route" } });
      if (mode === "bad-lookup") return route.fulfill({ json: { unsupported: true } });
      const id = path.split("/").at(-1) ?? "";
      const run = accepted.get(id) ?? null;
      if (heldLookup?.id === id) {
        const pending = heldLookup;
        heldLookup = undefined;
        pending.seen();
        await pending.gate;
      }
      return route.fulfill({ json: { run } }).catch(() => {});
    }
    if (path === "/api/v1/runs" && request.method() === "POST") {
      const input = request.postDataJSON() as { requestId: string; spec: RunSpecInput };
      const folder = url.searchParams.get("folder") ?? "";
      assert(input.requestId && input.spec.warm && !("command" in input));
      submissions.push({ input, folder });
      if (mode === "legacy-after-probe")
        return route.fulfill({
          status: 400,
          json: { error: "Legacy RunSpec requires top-level command" },
        });
      if (mode === "unsent") return route.abort("failed");
      let run = accepted.get(input.requestId);
      if (run && run.submission?.payloadDigest !== contentDigest({ spec: input.spec, folder }))
        return route.fulfill({
          status: 409,
          json: { error: "requestId already belongs to different inputs" },
        });
      if (!run && mode === "pending") {
        let pending = inFlight.get(input.requestId);
        if (!pending) {
          pending = gate.then(() => create(input.requestId, input.spec, folder));
          inFlight.set(input.requestId, pending);
        }
        run = await pending;
      }
      run ??= create(input.requestId, input.spec, folder);
      if (mode === "lost") return route.abort("failed");
      return route.fulfill({ status: 201, json: run }).catch(() => {});
    }
    if (path === "/api/v1/runs")
      return route.fulfill({ json: { runs: [...accepted.values()], next: null } });
    const detail = /^\/api\/v1\/runs\/([^/]+)(?:\/warm)?$/.exec(path);
    if (detail) {
      const run = [...accepted.values()].find((run) => run.id === detail[1]);
      return route.fulfill({ status: run ? 200 : 404, json: run ?? { error: "Run not found" } });
    }
    unexpected.push(`${request.method()} ${path}`);
    return route.fulfill({ status: 404, json: { error: "Unexpected fixture request" } });
  });
  await page.goto(`${base}/evolution?tab=environments`);
  const start = async () => {
    await page.getByRole("button", { name: "New environment", exact: true }).click();
    await page.getByLabel("Name", { exact: true }).fill("Recovery workspace");
    await page.getByLabel("Initial command", { exact: true }).fill("echo frozen-request");
    await page.getByRole("button", { name: "Create environment", exact: true }).click();
    await page.getByRole("region", { name: "Environment request recovery", exact: true }).waitFor();
    const id = new URL(page.url()).searchParams.get("warmRequest");
    assert(id);
    return id;
  };
  return {
    page,
    context,
    start,
    accepted,
    submissions,
    release,
    holdLookup,
    retain: (id: string) => {
      const spec = checkedSpecs[0];
      assert(spec);
      return create(id, spec, "");
    },
    preflights: () => preflights,
    setMode: (value: Mode) => {
      mode = value;
    },
    recovery: page.getByRole("region", { name: "Environment request recovery", exact: true }),
  };
}

try {
  {
    const f = await fixture("normal");
    const id = await f.start();
    await f.page.getByRole("link", { name: "Open created environment", exact: true }).waitFor();
    const details = f.recovery.locator(".warm-creation-details");
    await f.page.waitForFunction(() => {
      const details = document.querySelector<HTMLDetailsElement>(".warm-creation-details");
      return details && !details.open && details.textContent?.includes("Creation confirmed");
    });
    const bounds = await f.recovery.boundingBox();
    assert(bounds && bounds.height < 100);
    for (const theme of ["light", "dark"]) {
      await f.page.evaluate((theme) => {
        document.documentElement.dataset.theme = theme;
      }, theme);
      await f.page.setViewportSize({ width: 390, height: 844 });
      await f.recovery.scrollIntoViewIfNeeded();
      assert(
        await f.page
          .locator(".page")
          .evaluate((element) => element.scrollWidth <= element.clientWidth + 1),
      );
      await f.page.screenshot({
        path: join(output, `confirmed-mobile-${theme}.png`),
        fullPage: true,
      });
    }
    const summary = f.recovery.getByText("Creation confirmed", { exact: false }).first();
    await summary.focus();
    await f.page.keyboard.press("Enter");
    await f.recovery.getByRole("button", { name: "recovery link", exact: true }).waitFor();
    assert(await details.evaluate((element) => (element as HTMLDetailsElement).open));
    await f.recovery.getByRole("button", { name: "Check result", exact: true }).click();
    await f.recovery.getByRole("link", { name: "Open environment", exact: true }).waitFor();
    assert(await details.evaluate((element) => (element as HTMLDetailsElement).open));
    f.accepted.delete(id);
    await f.recovery.getByRole("button", { name: "Check result", exact: true }).click();
    await f.recovery.getByText("Recorded Run not found", { exact: true }).waitFor();
    assert(await details.evaluate((element) => (element as HTMLDetailsElement).open));
    checks.push(
      "Confirmed selected creation is compact on mobile in both themes; keyboard expansion persists through lookup and a missing retained Run is always expanded",
    );
    await f.context.close();
  }
  {
    const f = await fixture("lost");
    await f.start();
    const open = f.recovery.getByRole("link", { name: "Open environment", exact: true });
    await open.waitFor();
    await open.focus();
    await f.page.keyboard.press("Enter");
    await f.page.locator(".warm-detail-card").waitFor();
    assert(await open.evaluate((element) => document.activeElement === element));
    assert(
      await f.recovery
        .locator(".warm-creation-details")
        .evaluate((element) => (element as HTMLDetailsElement).open),
    );
    checks.push(
      "Keyboard opening a recovered environment keeps its focused control visible instead of collapsing it",
    );
    await f.context.close();
  }
  {
    const f = await fixture("held-check", true);
    const id = await f.start();
    await waitFor(() => f.preflights() === 1);
    await f.page.locator('[data-workflow="scenarios"]').click();
    const link = f.page.locator('[data-workflow="environments"]');
    await link.evaluate((element) => {
      const url = new URL((element as HTMLAnchorElement).href);
      url.searchParams.set("warmRun", "previously-known");
      (element as HTMLAnchorElement).href = url.href;
    });
    await link.click();
    await f.recovery.getByText("Recorded Run not found", { exact: true }).waitFor();
    assert.equal(new URL(f.page.url()).searchParams.get("warmRequest"), id);
    await f.recovery
      .getByRole("button", { name: "Review setup for a separate request", exact: true })
      .click();
    const response = f.page.waitForResponse((response) => response.url().endsWith("/runs/check"));
    f.release();
    await response;
    await f.page.waitForTimeout(100);
    assert.equal(f.submissions.length, 0);
    checks.push(
      "A previously known Run arriving via a recovery URL seeds the shared retry guard even when lookup returns null and storage is blocked",
    );
    await f.context.close();
  }
  {
    const f = await fixture("held-check", true);
    const id = await f.start();
    await waitFor(() => f.preflights() === 1);
    await f.page.locator('[data-workflow="scenarios"]').click();
    await f.page.locator('[data-workflow="environments"]').click();
    const observed = f.retain(id);
    await f.recovery.getByRole("button", { name: "Check result", exact: true }).click();
    await f.page.waitForURL((url) => url.searchParams.get("warmRun") === observed.id);
    await f.recovery
      .getByRole("button", { name: "Review setup for a separate request", exact: true })
      .click();
    assert.equal(new URL(f.page.url()).searchParams.get("warmRequest"), null);
    f.accepted.delete(id);
    const response = f.page.waitForResponse((response) => response.url().endsWith("/runs/check"));
    f.release();
    await response;
    await f.page.waitForTimeout(100);
    assert.equal(f.submissions.length, 0);
    checks.push(
      "A remounted recovery observes a Run during the original preflight; after leaving its URL and deleting the Run, shared browser observation still prevents POST with storage blocked",
    );
    await f.context.close();
  }
  {
    const f = await fixture("normal", true);
    const requestId = "e23c1919-8e20-4e8f-9ef8-ec327dd8146b";
    const found = conversationRun("observed-b");
    found.spec.warm = { idleTimeoutMin: 10, initialStepTimeoutMin: 10, maxSteps: 64 };
    found.spec.timeoutMin = 120;
    found.submission = {
      requestId,
      payloadDigest: contentDigest({ spec: found.spec, folder: "" }),
    };
    f.accepted.set(requestId, found);
    await f.page.goto(
      `${base}/evolution?tab=environments&warmRequest=${requestId}&warmRun=observed-a`,
    );
    await f.recovery
      .getByRole("alert")
      .filter({ hasText: "different Run than the previously observed" })
      .waitFor();
    assert.equal(new URL(f.page.url()).searchParams.get("warmRun"), "observed-a");
    assert.equal(
      await f.recovery
        .getByRole("link", { name: "Inspect observed Run", exact: true })
        .getAttribute("href"),
      "/runs/observed-a",
    );
    f.accepted.clear();
    await f.recovery.getByRole("button", { name: "Check result", exact: true }).click();
    await f.recovery.getByText("Recorded Run not found", { exact: true }).waitFor();
    assert.equal(new URL(f.page.url()).searchParams.get("warmRun"), "observed-a");
    assert.equal(
      await f.recovery.getByRole("button", { name: "Retry same request", exact: true }).count(),
      0,
    );
    assert.equal(f.submissions.length, 0);
    checks.push(
      "A URL's previously observed Run survives an incorrect different lookup result and a later null result without browser storage or a saved body",
    );
    await f.context.close();
  }
  {
    const f = await fixture("lost");
    const first = await f.start();
    await f.recovery.getByRole("link", { name: "Open environment", exact: true }).waitFor();
    const held = f.holdLookup(first);
    await f.page.reload();
    await held.observed;
    await f.recovery
      .getByRole("button", { name: "Review setup for a separate request", exact: true })
      .click();
    await f.page.getByLabel("Initial command", { exact: true }).fill("echo new-request");
    f.setMode("normal");
    await f.page.getByRole("button", { name: "Create environment", exact: true }).click();
    await f.page.getByRole("link", { name: "Open created environment", exact: true }).waitFor();
    const current = new URL(f.page.url()).searchParams;
    const second = current.get("warmRequest");
    const secondRun = current.get("warmRun");
    assert(second && second !== first);
    held.release();
    await f.page.waitForTimeout(100);
    assert.equal(new URL(f.page.url()).searchParams.get("warmRequest"), second);
    assert.equal(new URL(f.page.url()).searchParams.get("warmRun"), secondRun);
    checks.push(
      "A delayed lookup from an earlier recovery card cannot write its Run ID into a newer request",
    );
    await f.context.close();
  }
  {
    const f = await fixture("lost");
    const id = await f.start();
    await f.recovery.getByRole("link", { name: "Open environment", exact: true }).waitFor();
    await f.page.evaluate((id) => {
      const key = `orbit.warm-creation.v1:${id}`;
      const draft = JSON.parse(sessionStorage.getItem(key) ?? "null");
      const snapshot = JSON.parse(draft.snapshot);
      snapshot.input.spec.command = ["different-local-inputs"];
      draft.snapshot = JSON.stringify(snapshot);
      sessionStorage.setItem(key, JSON.stringify(draft));
    }, id);
    await f.page.reload();
    await f.recovery
      .getByRole("alert")
      .filter({ hasText: "does not match the frozen inputs" })
      .waitFor();
    assert.equal(
      await f.recovery.getByRole("link", { name: "Open environment", exact: true }).count(),
      0,
    );
    assert.equal(
      await f.recovery.getByRole("button", { name: "Retry same request", exact: true }).count(),
      0,
    );
    assert.equal(f.submissions.length, 1);
    checks.push(
      "A found UUID with different restored inputs is not presented as a matching request and cannot be resubmitted",
    );
    await f.context.close();
  }
  {
    const f = await fixture("lost");
    const id = await f.start();
    await f.recovery.getByRole("link", { name: "Open environment", exact: true }).waitFor();
    assert.equal(f.accepted.size, 1);
    assert.equal(f.submissions.length, 1);
    assert.equal(new URL(f.page.url()).searchParams.get("environment"), null);
    assert.equal(new URL(f.page.url()).searchParams.get("warmRun"), f.accepted.get(id)?.id);
    await f.context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await f.recovery.getByRole("button", { name: "recovery link", exact: true }).click();
    const copied = new URL(await f.page.evaluate(() => navigator.clipboard.readText()));
    assert.equal(copied.origin, base);
    assert.equal(copied.searchParams.get("warmRequest"), id);
    assert.equal(copied.searchParams.get("warmRun"), f.accepted.get(id)?.id);
    await f.page.reload();
    await f.recovery.getByRole("link", { name: "Open environment", exact: true }).waitFor();
    assert.equal(f.submissions.length, 1);
    assert.equal(f.preflights(), 1);
    await f.page.setViewportSize({ width: 390, height: 844 });
    assert(
      await f.page
        .locator(".page")
        .evaluate((element) => element.scrollWidth <= element.clientWidth + 1),
    );
    await f.page.screenshot({ path: join(output, "recovered-mobile.png"), fullPage: true });
    await f.page.goto(`${f.page.url()}&curriculum=keep-plan&calibrationJob=keep-calibration`);
    await f.recovery.getByRole("link", { name: "Open environment", exact: true }).click();
    await f.page.locator(".warm-detail-card").waitFor();
    assert.equal(new URL(f.page.url()).searchParams.get("curriculum"), "keep-plan");
    assert.equal(new URL(f.page.url()).searchParams.get("calibrationJob"), "keep-calibration");
    await f.page.getByRole("button", { name: "New environment", exact: true }).click();
    assert.equal(new URL(f.page.url()).searchParams.get("warmRequest"), null);
    assert(
      await f.page.getByRole("button", { name: "Create environment", exact: true }).isEnabled(),
    );
    await f.page
      .getByRole("link", { name: "Check the previous creation request", exact: true })
      .waitFor();
    checks.push(
      "Accepted POST with lost response recovers by exact request lookup; refresh does not POST or preflight and opening stays explicit",
    );
    await f.context.close();
  }
  {
    const f = await fixture("unsent");
    const id = await f.start();
    await f.recovery.getByRole("alert").filter({ hasText: "Failed to fetch" }).waitFor();
    await f.page.getByLabel("Initial command", { exact: true }).fill("echo later-edits");
    assert(
      await f.page.getByRole("button", { name: "Create environment", exact: true }).isDisabled(),
    );
    f.setMode("normal");
    await f.recovery.getByRole("button", { name: "Retry same request", exact: true }).click();
    await f.page.getByRole("link", { name: "Open created environment", exact: true }).waitFor();
    assert.equal(f.submissions.length, 2);
    assert.deepEqual(f.submissions[1], f.submissions[0]);
    assert.equal(f.submissions[1]?.input.requestId, id);
    assert.equal(f.preflights(), 1);
    checks.push(
      "Retry sends the exact frozen envelope and original folder despite edited form inputs, without repeating preflight",
    );
    await f.context.close();
  }
  {
    const f = await fixture("pending");
    await f.start();
    await waitFor(() => f.submissions.length === 1);
    await f.page.reload();
    await f.recovery.getByRole("button", { name: "Retry same request", exact: true }).waitFor();
    await f.recovery.getByText(/does not prove it failed or finished/).waitFor();
    await f.recovery.getByRole("button", { name: "Retry same request", exact: true }).click();
    await waitFor(() => f.submissions.length === 2);
    f.release();
    await f.page.getByRole("link", { name: "Open created environment", exact: true }).waitFor();
    await f.recovery.locator(".warm-creation-details > summary").click();
    await f.recovery.getByRole("link", { name: "Open environment", exact: true }).waitFor();
    assert.equal(f.accepted.size, 1);
    assert.equal(f.submissions.length, 2);
    assert.deepEqual(f.submissions[0], f.submissions[1]);
    checks.push(
      "A null lookup while the original request is in flight remains uncertain; explicit same-key retry shares the synthetic admission",
    );
    await f.context.close();
  }
  {
    const f = await fixture("pending");
    const first = await f.start();
    await waitFor(() => f.submissions.length === 1);
    await f.recovery
      .getByRole("button", { name: "Review setup for a separate request", exact: true })
      .click();
    await f.page
      .getByRole("link", { name: "Check the previous creation request", exact: true })
      .waitFor();
    await f.page.getByLabel("Initial command", { exact: true }).fill("echo a-separate-request");
    f.setMode("normal");
    await f.page.getByRole("button", { name: "Create environment", exact: true }).click();
    await f.page.getByRole("link", { name: "Open created environment", exact: true }).waitFor();
    const second = new URL(f.page.url()).searchParams.get("warmRequest");
    const selected = new URL(f.page.url()).searchParams.get("environment");
    assert(second && second !== first);
    f.release();
    await waitFor(() => f.accepted.size === 2);
    await f.page.waitForTimeout(100);
    assert.equal(new URL(f.page.url()).searchParams.get("warmRequest"), second);
    assert.equal(new URL(f.page.url()).searchParams.get("environment"), selected);
    assert.equal(f.submissions[1]?.input.spec.command[2], "echo a-separate-request");
    checks.push(
      "Explicit separate setup preserves the original recovery link and late original POST cannot replace a newer request or selection",
    );
    await f.context.close();
  }
  for (const mode of ["unsupported", "bad-lookup", "preflight-failure"] as const) {
    const f = await fixture(mode);
    await f.start();
    await f.recovery.getByText("Creation request not sent", { exact: true }).waitFor();
    assert.equal(f.submissions.length, 0);
    if (mode !== "preflight-failure") assert.equal(f.preflights(), 0);
    checks.push(`${mode}: no POST is sent and no legacy flat fallback is attempted`);
    await f.context.close();
  }
  {
    const f = await fixture("legacy-after-probe");
    await f.start();
    await f.recovery.getByRole("alert").filter({ hasText: "Legacy RunSpec" }).waitFor();
    assert.equal(f.accepted.size, 0);
    assert.equal(f.submissions.length, 1);
    assert(!("command" in (f.submissions[0]?.input ?? {})));
    checks.push(
      "A daemon becoming legacy after lookup receives only the keyed envelope and cannot silently strip request identity",
    );
    await f.context.close();
  }
  for (const mode of ["no-receipt", "wrong-digest"] as const) {
    const f = await fixture(mode);
    const requestId = await f.start();
    await f.recovery.getByText("Request result needs review", { exact: true }).waitFor();
    assert(new URL(f.page.url()).searchParams.get("warmRun"));
    assert.equal(
      await f.recovery.getByRole("button", { name: "Retry same request", exact: true }).count(),
      0,
    );
    assert.equal(
      await f.recovery.getByRole("link", { name: "Open environment", exact: true }).count(),
      0,
    );
    f.accepted.delete(requestId);
    await f.page.reload();
    await f.recovery.getByText("Recorded Run not found", { exact: true }).waitFor();
    assert.equal(
      await f.recovery.getByRole("button", { name: "Retry same request", exact: true }).count(),
      0,
    );
    assert.equal(f.submissions.length, 1);
    checks.push(
      `${mode}: observed Run ID is retained before receipt validation; deletion or later missing lookup cannot recreate it`,
    );
    await f.context.close();
  }
  for (const blocked of [false, true]) {
    const f = await fixture("unsent", blocked);
    await f.start();
    await f.recovery.getByRole("alert").filter({ hasText: "Failed to fetch" }).waitFor();
    if (blocked) {
      await f.recovery.getByText(/Browser storage could not save/).waitFor();
      await f.recovery.getByRole("button", { name: "Retry same request", exact: true }).click();
      await f.recovery.getByRole("alert").filter({ hasText: "Failed to fetch" }).waitFor();
      assert.equal(f.submissions.length, 2);
      assert.deepEqual(f.submissions[0], f.submissions[1]);
    } else
      await f.page.evaluate(() => {
        for (const key of Object.keys(sessionStorage))
          if (key.startsWith("orbit.warm-creation.")) sessionStorage.removeItem(key);
      });
    const count = f.submissions.length;
    await f.page.reload();
    await f.recovery.getByText(/The original request body is unavailable/).waitFor();
    assert.equal(
      await f.recovery.getByRole("button", { name: "Retry same request", exact: true }).count(),
      0,
    );
    assert.equal(f.submissions.length, count);
    checks.push(
      blocked
        ? "Blocked storage keeps live exact retry but refresh is lookup-only"
        : "Missing saved body after refresh cannot silently use edited or default inputs",
    );
    await f.context.close();
  }
  assert.deepEqual(errors, []);
  assert.deepEqual(unexpected, []);
  await writeFile(
    join(output, "checks.json"),
    JSON.stringify(
      { evidence: "Real Chromium, synthetic API", checks, errors, unexpected },
      null,
      2,
    ),
  );
  console.log(JSON.stringify({ output, checks }, null, 2));
} catch (error) {
  for (const context of browser.contexts())
    for (const page of context.pages())
      await page.screenshot({ path: join(output, "failure.png"), fullPage: true }).catch(() => {});
  console.error(`Warm creation fixture failed: ${output}`);
  throw error;
} finally {
  await browser.close();
  await server.close();
}
