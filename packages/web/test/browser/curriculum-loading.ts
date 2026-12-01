// Real Chromium with delayed synthetic GET responses; no Docker, model calls or plan writes.
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Route } from "playwright-core";
import { createServer } from "vite";
import { curriculumViewFixture } from "../fixtures/curriculum.ts";

const output = await mkdtemp(join(tmpdir(), "orbit-curriculum-loading-browser-"));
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
type Resource = "list" | "options" | "view";
type Mode = "success" | "hold" | "fail";
const errors: string[] = [];
const unexpected: string[] = [];
const checks: string[] = [];
async function fixture(
  config: { existing?: boolean; modes?: Partial<Record<Resource, Mode>> } = {},
) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  page.setDefaultTimeout(12_000);
  page.on("pageerror", (error) => errors.push(error.message));
  const data = curriculumViewFixture();
  const modes: Record<Resource, Mode> = {
    list: "success",
    options: "success",
    view: "success",
    ...config.modes,
  };
  const reads = { list: 0, options: 0, view: 0 };
  const held = new Map<Resource, Route>();
  const reply = (route: Route, kind: Resource, mode: Mode) =>
    mode === "fail"
      ? route.fulfill({ status: 503, json: { error: `Synthetic ${kind} unavailable` } })
      : route.fulfill({
          json:
            kind === "list"
              ? { plans: config.existing ? [data.plan] : [] }
              : kind === "options"
                ? { reports: [], policies: [] }
                : data,
        });
  await page.route("**/api/v1/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() !== "GET") {
      unexpected.push(`${request.method()} ${path}`);
      return route.fulfill({
        status: 400,
        json: { error: "This read-only fixture forbids mutations" },
      });
    }
    if (path === "/api/v1/health") return route.fulfill({ json: { ok: true } });
    if (path === "/api/v1/stream")
      return route.fulfill({ contentType: "text/event-stream", body: ": fixture\n\n" });
    if (path === "/api/v1/runs") return route.fulfill({ json: { runs: [], next: null } });
    if (path === "/api/v1/benchmarks") return route.fulfill({ json: { benchmarks: [] } });
    const kind: Resource | undefined =
      path === "/api/v1/bench/curricula"
        ? "list"
        : path === "/api/v1/bench/curricula/options"
          ? "options"
          : path === "/api/v1/bench/curricula/plan"
            ? "view"
            : undefined;
    if (kind) {
      reads[kind]++;
      if (modes[kind] === "hold") {
        assert(!held.has(kind), `A previous ${kind} request is still held`);
        held.set(kind, route);
        return;
      }
      return reply(route, kind, modes[kind]);
    }
    unexpected.push(`${request.method()} ${path}`);
    return route.fulfill({ status: 404, json: { error: "Unexpected synthetic request" } });
  });
  await page.goto(`${base}/evolution?tab=order${config.existing ? "&curriculum=plan" : ""}`);
  const release = async (kind: Resource, mode: Mode = "success") => {
    const route = held.get(kind);
    assert(route, `No held ${kind} request`);
    held.delete(kind);
    modes[kind] = mode;
    await reply(route, kind, mode);
  };
  const waitHeld = async (...kinds: Resource[]) => {
    const deadline = Date.now() + 10_000;
    while (kinds.some((kind) => !held.has(kind))) {
      assert(Date.now() < deadline, `Waiting for ${kinds.join(", ")}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  return { page, context, data, modes, reads, release, waitHeld };
}
try {
  {
    const f = await fixture({ modes: { list: "hold" } });
    await f.waitHeld("list");
    await f.page.getByRole("status").filter({ hasText: "Loading comparisons…" }).waitFor();
    await f.release("list", "fail");
    await f.page.getByRole("alert").filter({ hasText: "Could not load comparisons" }).waitFor();
    assert.equal(await f.page.locator(".curriculum-loading").count(), 0);
    assert.equal(
      await f.page.getByRole("button", { name: "Set up orders", exact: true }).count(),
      0,
    );
    const before = { ...f.reads };
    f.modes.list = "success";
    await f.page.getByRole("button", { name: "Retry comparisons", exact: true }).click();
    await f.page.getByRole("button", { name: "Set up orders", exact: true }).waitFor();
    assert.deepEqual(f.reads, { ...before, list: before.list + 1 });
    assert.equal(await f.page.getByRole("alert").count(), 0);
    checks.push(
      "A failed initial list stops loading without pretending the list is empty; retry only reloads comparisons",
    );
    await f.context.close();
  }
  {
    const f = await fixture({ modes: { options: "hold" } });
    await f.page.getByRole("button", { name: "Set up orders", exact: true }).click();
    await f.waitHeld("options");
    await f.page.getByRole("status").filter({ hasText: "Loading comparison inputs…" }).waitFor();
    assert.equal(await f.page.locator(".curriculum-editor").count(), 0);
    await f.release("options", "fail");
    await f.page
      .getByRole("alert")
      .filter({ hasText: "Could not load comparison inputs" })
      .waitFor();
    assert.equal(await f.page.locator(".curriculum-loading").count(), 0);
    const before = { ...f.reads };
    f.modes.options = "hold";
    await f.page.getByRole("button", { name: "Retry comparison inputs", exact: true }).click();
    await f.waitHeld("options");
    await f.page.getByRole("status").filter({ hasText: "Loading comparison inputs…" }).waitFor();
    await f.release("options");
    await f.page.locator(".curriculum-editor").waitFor();
    assert.deepEqual(f.reads, { ...before, options: before.options + 1 });
    checks.push(
      "Opening setup while inputs are pending has feedback; failed inputs offer a local retry that opens the editor on success",
    );
    await f.context.close();
  }
  {
    const f = await fixture({ modes: { options: "hold" } });
    await f.page.getByRole("button", { name: "New comparison", exact: true }).click();
    await f.page.getByRole("status").filter({ hasText: "Loading comparison inputs…" }).waitFor();
    await f.page.getByRole("button", { name: "Close editor", exact: true }).click();
    await f.waitHeld("options");
    await f.release("options");
    await f.page.getByRole("button", { name: "Set up orders", exact: true }).waitFor();
    assert.equal(await f.page.locator(".curriculum-editor").count(), 0);
    await f.page.getByRole("button", { name: "New comparison", exact: true }).click();
    await f.page.locator(".curriculum-editor").waitFor();
    assert.equal(f.reads.options, 1);
    checks.push(
      "Closing setup during loading stays closed after the response; reopening uses the fetched inputs",
    );
    await f.context.close();
  }
  {
    const f = await fixture({ existing: true, modes: { options: "hold" } });
    await f.page.getByRole("heading", { name: "Order comparison", exact: true }).waitFor();
    await f.page.locator(".curriculum-plan").waitFor();
    await f.page.getByRole("button", { name: "New comparison", exact: true }).click();
    await f.page.getByRole("status").filter({ hasText: "Loading comparison inputs…" }).waitFor();
    assert.equal(await f.page.locator(".curriculum-detail").isVisible(), true);
    await f.waitHeld("options");
    await f.release("options", "fail");
    await f.page
      .getByRole("alert")
      .filter({ hasText: "Could not load comparison inputs" })
      .waitFor();
    assert.equal(await f.page.locator(".curriculum-detail").isVisible(), true);
    assert.equal(await f.page.locator(".curriculum-plan").isVisible(), true);
    assert.equal(new URL(f.page.url()).searchParams.get("curriculum"), "plan");
    checks.push(
      "Slow or failed setup inputs leave the saved plan, its selected detail and URL readable",
    );
    await f.context.close();
  }
  {
    const f = await fixture({ existing: true });
    await f.page.getByRole("heading", { name: "Order comparison", exact: true }).waitFor();
    await f.page.getByRole("button", { name: "New comparison", exact: true }).click();
    await f.page
      .locator(".curriculum-editor")
      .getByLabel("Name", { exact: true })
      .fill("Preserved editor draft");
    Object.assign(f.modes, { list: "hold", options: "hold", view: "hold" });
    await f.page.getByRole("button", { name: "Refresh evidence", exact: true }).click();
    await f.waitHeld("list", "options", "view");
    await f.page.getByRole("status").filter({ hasText: "Refreshing comparison inputs…" }).waitFor();
    assert.equal(await f.page.locator(".curriculum-plan").isVisible(), true);
    assert.equal(await f.page.locator(".curriculum-detail").isVisible(), true);
    assert.equal(
      await f.page.locator(".curriculum-editor").getByLabel("Name", { exact: true }).inputValue(),
      "Preserved editor draft",
    );
    for (const kind of ["list", "options", "view"] as const) await f.release(kind, "fail");
    await f.page
      .getByRole("alert")
      .filter({ hasText: "Could not refresh this comparison" })
      .waitFor();
    assert.equal(await f.page.getByRole("alert").count(), 3);
    assert.equal(await f.page.locator(".curriculum-loading").count(), 0);
    assert.equal(await f.page.locator(".curriculum-plan").isVisible(), true);
    assert.equal(await f.page.locator(".curriculum-detail").isVisible(), true);
    assert.equal(
      await f.page.locator(".curriculum-editor").getByLabel("Name", { exact: true }).inputValue(),
      "Preserved editor draft",
    );
    await f.page.setViewportSize({ width: 390, height: 844 });
    for (const theme of ["dark", "light"]) {
      await f.page.evaluate((value) => {
        document.documentElement.dataset.theme = value;
      }, theme);
      await f.page.evaluate(() => document.querySelector(".page")?.scrollTo(0, 0));
      await f.page.screenshot({ path: join(output, `mobile-${theme}.png`) });
      assert(
        await f.page.evaluate(() => {
          const page = document.querySelector(".page");
          return (
            document.documentElement.scrollWidth <= innerWidth + 1 &&
            Boolean(page && page.scrollWidth <= page.clientWidth + 1)
          );
        }),
      );
    }
    const before = { ...f.reads };
    f.modes.view = "success";
    f.data.plan.input.name = "Refreshed comparison";
    await f.page.getByRole("button", { name: "Retry this comparison", exact: true }).click();
    await f.page.getByRole("heading", { name: "Refreshed comparison", exact: true }).waitFor();
    assert.deepEqual(f.reads, { ...before, view: before.view + 1 });
    f.modes.list = "success";
    await f.page.getByRole("button", { name: "Retry comparisons", exact: true }).click();
    await f.page.locator(".curriculum-plan").filter({ hasText: "Refreshed comparison" }).waitFor();
    f.modes.options = "success";
    await f.page.getByRole("button", { name: "Retry comparison inputs", exact: true }).click();
    await f.page.getByRole("alert").waitFor({ state: "detached" });
    assert.equal(
      await f.page.locator(".curriculum-editor").getByLabel("Name", { exact: true }).inputValue(),
      "Preserved editor draft",
    );
    checks.push(
      "Refreshes keep cached lists, detail and editor drafts visible through pending/failure; independent retries update only their own resource",
    );
    checks.push(
      "Mobile light/dark loading errors and local retry controls fit without horizontal overflow",
    );
    await f.context.close();
  }
  {
    const f = await fixture({ existing: true, modes: { list: "fail", options: "hold" } });
    await f.page.getByRole("alert").filter({ hasText: "Could not load comparisons" }).waitFor();
    await f.page.getByRole("heading", { name: "Order comparison", exact: true }).waitFor();
    assert.equal(await f.page.locator(".curriculum-loading").count(), 0);
    await f.waitHeld("options");
    await f.release("options");
    checks.push("A selected comparison can load directly even if its list request fails");
    await f.context.close();
  }
  {
    const f = await fixture({ existing: true, modes: { view: "fail" } });
    await f.page.getByRole("alert").filter({ hasText: "Could not load this comparison" }).waitFor();
    assert.equal(await f.page.locator(".curriculum-plan").isVisible(), true);
    assert.equal(await f.page.locator(".curriculum-detail").count(), 0);
    assert.equal(await f.page.locator(".curriculum-loading").count(), 0);
    f.modes.view = "hold";
    await f.page.getByRole("button", { name: "Retry this comparison", exact: true }).click();
    await f.waitHeld("view");
    await f.page.getByRole("status").filter({ hasText: "Loading comparison…" }).waitFor();
    await f.release("view");
    await f.page.getByRole("heading", { name: "Order comparison", exact: true }).waitFor();
    checks.push(
      "An initial detail error has a local retry; its loading status clears when evidence arrives",
    );
    await f.context.close();
  }
  assert.deepEqual(errors, []);
  assert.deepEqual(unexpected, []);
  await writeFile(
    join(output, "checks.json"),
    JSON.stringify({ checks, errors, unexpected }, null, 2),
  );
  console.log(JSON.stringify({ output, checks }, null, 2));
} catch (error) {
  for (const context of browser.contexts()) {
    const page = context.pages()[0];
    if (page && !page.isClosed()) {
      await page.screenshot({ path: join(output, "failure.png"), fullPage: true }).catch(() => {});
      await writeFile(join(output, "failure.txt"), await page.locator("body").innerText());
    }
  }
  console.error(JSON.stringify({ output, checks, errors, unexpected }, null, 2));
  throw error;
} finally {
  await browser.close();
  await server.close();
}
