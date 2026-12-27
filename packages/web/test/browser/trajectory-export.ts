// Chromium with explicit HTTP fixtures. No daemon, real exports or Run submissions.
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { EvidencePage, EvidenceQuery, TrajectoryExportRequest } from "@zjunlp/orbit/contracts";
import { chromium } from "playwright-core";
import { createServer } from "vite";
import { conversationJob, conversationRun } from "../fixtures/conversation.ts";
import { exportReport } from "../fixtures/export-report.ts";

const output = await mkdtemp(join(tmpdir(), "orbit-export-ui-"));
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
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
const errors: string[] = [];
page.setDefaultTimeout(10000);
page.on("pageerror", (e) => errors.push(e.message));
const run = conversationRun("synthetic-export"),
  job = conversationJob(),
  report = exportReport();
const selectedRuns = [run, conversationRun("another-execution")];
const runs = [
  ...selectedRuns,
  { ...conversationRun("pending-cleanup"), cleanup: "pending" },
  conversationRun("unselected"),
  conversationRun("solve-many-turns"),
  conversationRun("verify-many-turns"),
];
const release = Promise.withResolvers<void>();
const requests: TrajectoryExportRequest[] = [];
const liveReads: string[] = [];
const evidenceReads: string[] = [];
const agentMissing = "No Agent recording at publication of r1.";
const environmentMissing = "Conversation unavailable for r1.";
const entry = report.methods[0]?.entries[0];
assert(entry);
const sample = { ...entry, position: 0, method: "empty", verdict: null, outcome: "fail" };
entry.trajectory = null;
function reportPage(kind: "agent_trajectory" | "environment_trajectory") {
  const agent = kind === "agent_trajectory";
  const evidence = agent
    ? {
        status: "missing",
        reason: agentMissing,
        run: sample.solveRunId,
        pinned: true,
        shared: false,
      }
    : {
        status: "unavailable",
        files: [
          {
            status: "unavailable",
            reason: environmentMissing,
            label: "Synthetic conversation",
            phase: "verify",
            path: "conversation.json",
            kind: "conversation",
            run: sample.verifyRunId,
          },
        ],
      };
  return EvidencePage.parse({
    job: report.jobId,
    reportRevision: report.revision,
    metric: report.metric,
    counts: { planned: 2, matched: 1, excluded: { trial: 1 } },
    samples: [{ ...sample, evidence: { [kind]: evidence } }],
    nextCursor: null,
  });
}
let checked = false,
  rebuilt = false;
await page.route("**/api/v1/**", async (route) => {
  const req = route.request();
  const path = new URL(req.url()).pathname.slice("/api/v1".length);
  if (req.method() === "POST") {
    if (path === "/evidence/query") {
      const request = req.postDataJSON();
      const [kind] = EvidenceQuery.parse(request).include;
      assert(kind === "agent_trajectory" || kind === "environment_trajectory");
      assert.deepEqual(request, {
        job: report.jobId,
        reportRevision: 1,
        trials: ["many-turns"],
        include: [kind],
        content: true,
        sensitiveText: "redact",
      });
      evidenceReads.push(kind);
      return route.fulfill({ json: reportPage(kind) });
    }
    if (path === "/trajectory/export") {
      const selection = TrajectoryExportRequest.parse(req.postDataJSON());
      requests.push(selection);
      const out = selection.out;
      if (out.endsWith("interrupted")) return route.abort("connectionreset");
      if (out.endsWith("existing"))
        return route.fulfill({
          status: 400,
          json: { error: "export output already exists; choose a new directory" },
        });
      if (out.endsWith("missing"))
        return route.fulfill({ status: 400, json: { error: "No Agent trajectory" } });
      await release.promise;
      const count = selection.runs.length || 1;
      return route.fulfill({
        json: { runs: count, files: count * 2, out, manifest: `${out}/manifest.json` },
      });
    }
    if (path === "/runs/check") {
      assert.deepEqual(req.postDataJSON(), run.spec);
      checked = true;
      return route.fulfill({
        json: {
          ok: false,
          checks: [{ name: "fixture", ok: false, detail: "Missing fixture image", warn: false }],
        },
      });
    }
    if (path === `/runs/${run.id}/trajectory/rebuild`) {
      rebuilt = true;
      return route.fulfill({ contentType: "application/json", body: "null" });
    }
  }
  if (req.method() === "GET") {
    if (path.endsWith("/trajectory") || path.endsWith("/environment")) liveReads.push(path);
    if (path === "/stream")
      return route.fulfill({ contentType: "text/event-stream", body: ": fixture\n\n" });
    if (path === "/health") return route.fulfill({ json: { ok: true } });
    if (path === "/folders") return route.fulfill({ json: { folders: [] } });
    if (path === "/runs") return route.fulfill({ json: { runs, next: null } });
    if (path === "/bench/jobs") return route.fulfill({ json: { jobs: [] } });
    if (path === `/bench/jobs/${report.jobId}`) return route.fulfill({ json: job });
    if (path === `/bench/jobs/${report.jobId}/reports`)
      return route.fulfill({
        json: { reports: [report, { ...report, revision: 2, reason: "rescore" }] },
      });
    if (
      path === "/runs/verify-many-turns/artifacts" &&
      new URL(page.url()).searchParams.has("report")
    )
      return route.fulfill({
        json: {
          files: [{ path: "conversation.json", bytes: 1024, mtime: report.createdAt }],
          truncated: false,
        },
      });
    if (path.endsWith("/artifacts"))
      return route.fulfill({ json: { files: [], truncated: false } });
    if (path.endsWith("/metrics"))
      return route.fulfill({ json: { series: [], summary: {}, invalidLines: 0 } });
    if (path.endsWith("/trajectory"))
      return route.fulfill({ contentType: "application/json", body: "null" });
    // A complete list omitting a Run would supersede its detail read as a deletion.
    const detail = runs.find((item) => path === `/runs/${item.id}`);
    if (detail) return route.fulfill({ json: detail });
  }
  errors.push(`${req.method()} ${path}`);
  return route.fulfill({ status: 404, json: { error: "Unexpected fixture route" } });
});
const button = (name: string) => page.getByRole("button", { name, exact: true });
const drawer = page.getByRole("dialog", { name: "Export" });
const folder = drawer.getByLabel("New folder on the Orbit server");
const open = async () => {
  await button("Export").click();
  await drawer.waitFor();
};
const send = async (path: string) => {
  await folder.fill(path);
  await button("Export trajectories").click();
};
const close = async () => {
  await page.keyboard.press("Escape");
  await drawer.waitFor({ state: "detached" });
  assert.equal(await page.evaluate(() => document.activeElement?.textContent?.trim()), "Export");
};
try {
  await page.goto(`${origin}/bench/${report.jobId}?report=1`);
  await open();
  await drawer.getByText("Evaluation · Report r1", { exact: true }).waitFor();
  await button("Report JSON").click();
  const download = page.waitForEvent("download");
  await drawer.getByRole("link", { name: "Download report JSON" }).click();
  const file = await download;
  assert.match(file.suggestedFilename(), /report-r1.json$/);
  const data = await file.path();
  assert(data);
  assert.deepEqual(JSON.parse(await readFile(data, "utf8")), report);
  assert.equal(requests.length, 0);
  await button("Trajectories").click();
  await folder.fill("relative/folder");
  assert(await button("Export trajectories").isDisabled());
  await folder.fill(`/${"a".repeat(4096)}`);
  assert(await button("Export trajectories").isDisabled());
  await folder.fill("/synthetic/r1");
  const format = drawer.getByLabel("Format");
  await format.focus();
  await page.keyboard.press("ArrowDown");
  assert.equal(await format.inputValue(), "chat-jsonl");
  await page.screenshot({ path: join(output, "report.png") });
  await button("Export trajectories").click();
  await button("Exporting…").waitFor();
  await page.keyboard.press("Escape");
  assert(await drawer.isVisible());
  release.resolve();
  await drawer.getByText("Saved to the Orbit server").waitFor();
  await drawer.getByText("1 Run · 2 files").waitFor();
  assert.deepEqual(requests, [
    TrajectoryExportRequest.parse({
      jobs: [report.jobId],
      reportRevision: 1,
      validOnly: true,
      out: "/synthetic/r1",
      format: "chat-jsonl",
    }),
  ]);
  await close();
  console.log("passed: revision-pinned request, report download, keyboard controls and receipt");

  await page.goto(`${origin}/runs/${run.id}?tab=session`);
  await button("Reuse setup").click();
  await button("Check setup").click();
  await page.getByText(/Missing fixture image/).waitFor();
  assert(checked);
  await page.keyboard.press("Escape");
  await page.getByRole("dialog").waitFor({ state: "detached" });
  page.once("dialog", async (dialog) => dialog.accept());
  await button("Rebuild trajectory").click();
  await page
    .getByRole("alert")
    .filter({ hasText: "No convertible Agent evidence was found" })
    .waitFor();
  assert(rebuilt);
  await open();
  assert.equal(await drawer.getByLabel("Scope").count(), 0);
  await send("/synthetic/missing");
  await drawer.getByRole("alert").filter({ hasText: "No Agent trajectory" }).waitFor();
  assert.deepEqual(
    requests.at(-1),
    TrajectoryExportRequest.parse({ runs: [run.id], out: "/synthetic/missing" }),
  );
  await send("/synthetic/interrupted");
  await drawer.getByText("Result unknown").waitFor();
  await drawer.getByText("/synthetic/interrupted/manifest.json").waitFor();
  assert.equal(await button("Export trajectories").count(), 0);
  await close();
  await open();
  await send("/synthetic/existing");
  await drawer.getByText("Result unknown").waitFor();
  assert.equal(requests.length, 4);
  await close();
  console.log(
    "passed: setup preflight, rebuild, standalone Run selection, error and unknown outcomes",
  );

  const trial = `${origin}/bench/${report.jobId}/trials/many-turns?tab=session&method=empty`;
  const replay = page.getByRole("link", { name: /Open full environment replay/ });
  const checkPinned = async () => {
    await page.getByText(agentMissing).waitFor();
    await page.getByText(environmentMissing).waitFor();
    assert.deepEqual(
      new Set(evidenceReads.splice(0)),
      new Set(["agent_trajectory", "environment_trajectory"]),
    );
    assert.equal(liveReads.length, 0);
  };
  assert(liveReads.includes(`/runs/${run.id}/trajectory`));
  liveReads.length = 0;
  await page.goto(`${trial}&report=1`);
  await checkPinned();
  await replay.waitFor();
  const query = new URL((await replay.getAttribute("href")) ?? "", origin).searchParams;
  assert.equal(query.get("report"), "1");
  assert.equal(query.get("method"), "empty");
  assert.equal(query.get("tab"), "f0");
  assert.equal(await button("Rebuild trajectory").count(), 0);
  assert.equal(await button("Export").count(), 0);
  const selected = job.trials[0];
  assert(selected?.outcome && selected.verifyRunId && selected.solveRunId);
  const archived = {
    verifyRunId: selected.verifyRunId,
    outcome: selected.outcome,
    endedAt: selected.endedAt,
  };
  selected.history = [archived];
  selected.state = "verifying";
  selected.outcome = null;
  selected.verifyRunId = null;
  const details = page.locator(".trial-timeline a").first();
  const pinned = new URL((await details.getAttribute("href")) ?? "", origin);
  assert.equal(pinned.pathname, "/runs/solve-many-turns");
  assert.equal(pinned.searchParams.get("report"), "1");
  assert.equal(pinned.searchParams.get("trial"), selected.id);
  assert.equal(pinned.searchParams.get("job"), report.jobId);
  pinned.searchParams.set("tab", "session");
  await page.goto(pinned.href);
  await checkPinned();
  await replay.waitFor();
  const returnTo = new URL((await replay.getAttribute("href")) ?? "", origin);
  assert.equal(returnTo.searchParams.get("report"), "1");
  assert.equal(returnTo.searchParams.get("method"), "empty");
  assert.equal(returnTo.searchParams.get("trial"), null);
  assert.equal(await button("Export").count(), 0);
  assert.equal(await button("Rebuild trajectory").count(), 0);
  const verify = new URL(pinned.href);
  verify.pathname = "/runs/verify-many-turns";
  await page.goto(verify.href);
  await page.getByRole("link", { name: /Review the solve and environment in report r1/ }).waitFor();
  assert.equal(await replay.count(), 0);
  pinned.searchParams.set("trial", "single-turn");
  await page.goto(pinned.href);
  await page.getByText("Report evidence unavailable").waitFor();
  assert.equal(await replay.count(), 0);
  assert.deepEqual(evidenceReads, []);
  assert.equal(liveReads.length, 0);
  await page.goto(trial);
  await page.getByText(/Waiting for the new verification/).waitFor();
  assert.equal(await replay.count(), 0);
  assert(liveReads.includes("/runs/solve-many-turns/trajectory"));
  assert.deepEqual(evidenceReads, []);
  Object.assign(selected, archived, { state: "done", history: [] });
  console.log(
    "passed: pinned Run evidence survives rescore and live views do not borrow previous verification",
  );
  await page.goto(trial);
  await open();
  await drawer.getByText("Trial · Current solve").waitFor();
  await send("/synthetic/trial");
  await drawer.getByText("Saved to the Orbit server").waitFor();
  assert.deepEqual(
    requests.at(-1),
    TrajectoryExportRequest.parse({ trials: ["many-turns"], out: "/synthetic/trial" }),
  );
  await close();
  console.log("passed: current Trial export and report-pinned evidence links");

  await page.goto(`${origin}/runs`);
  const select = (id: string) =>
    page.getByRole("row").filter({ hasText: id }).getByRole("checkbox");
  const ids = selectedRuns.map((r) => r.id);
  for (const id of ids) await select(id).check();
  await select("pending-cleanup").check();
  assert(await button("Export").isDisabled());
  await select("pending-cleanup").uncheck();
  await open();
  await drawer.getByText("2 Runs selected").waitFor();
  assert.equal(await drawer.getByLabel("Selected Run IDs").inputValue(), ids.join("\n"));
  assert.equal(await drawer.getByLabel("Scope").count(), 0);
  await send("/synthetic/batch");
  await drawer.getByText("2 Runs · 4 files").waitFor();
  assert.deepEqual(
    requests.at(-1),
    TrajectoryExportRequest.parse({ runs: ids, out: "/synthetic/batch" }),
  );
  await close();
  console.log("passed: bulk selection, cleanup, exact Run IDs and counts");

  await open();
  await drawer.locator("summary").click();
  for (const width of [320, 390, 980]) {
    await page.setViewportSize({ width, height: 680 });
    assert(
      await page
        .locator(".runs-table .badge")
        .first()
        .evaluate(
          (el) =>
            el.getBoundingClientRect().right <=
            (el.parentElement?.getBoundingClientRect().right ?? 0),
        ),
      "Run status fits in its column",
    );
    assert(
      await page
        .locator(".selbar")
        .evaluate(
          (el) =>
            el.scrollWidth <= el.clientWidth + 1 &&
            el.getBoundingClientRect().right <= innerWidth + 1,
        ),
      "Selection actions fit on narrow screens",
    );
    for (const theme of ["light", "dark"]) {
      await page.evaluate((value) => {
        document.documentElement.dataset.theme = value;
      }, theme);
      assert(
        await drawer.evaluate(
          (el) =>
            el.scrollWidth <= el.clientWidth + 1 &&
            el.getBoundingClientRect().right <= innerWidth + 1 &&
            el.getBoundingClientRect().left >= 0,
        ),
      );
      assert(await button("Export trajectories").isVisible());
    }
  }
  await page.screenshot({ path: join(output, "dark.png") });
  assert.deepEqual(errors, []);
  console.log(`passed: narrow and dark layouts · ${output}`);
} finally {
  release.resolve();
  await browser.close();
  await server.close();
}
