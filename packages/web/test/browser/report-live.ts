// Opt in after building Orbit. Runs the CPU tutorial on a private daemon and a local Docker image.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { BenchReport, BenchReportVersion, CalibrationReport } from "@zjunlp/orbit/contracts";
import { type Browser, chromium, type Page } from "playwright-core";
import { type OrbitClient, tryConnect } from "../../../orbit/src/client/index.ts";
import { orbitPaths } from "../../../orbit/src/config/paths.ts";
import { LABEL_HOME, LABEL_RUN } from "../../../orbit/src/executor/layout.ts";

const dist = fileURLToPath(new URL("../../../orbit/dist/", import.meta.url));
const cli = join(dist, "cli.mjs");
await access(cli);
await access(join(dist, "web", "index.html"));
const root = await mkdtemp(join(tmpdir(), "orbit-report-live-"));
const env = {
  PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
  HOME: join(root, "user"),
  ORBIT_HOME: join(root, "state"),
  ORBIT_DATA: join(root, "data"),
  ORBIT_PORT: "0",
  PYTHONDONTWRITEBYTECODE: "1",
};
const paths = orbitPaths(env);
const home = createHash("sha256").update(paths.home).digest("hex").slice(0, 12);
const label = `label=${LABEL_HOME}=${home}`;
const image = "python:3.12-slim";

const execute = promisify(execFile);
async function command(binary: string, args: string[]) {
  try {
    const result = await execute(binary, args, {
      cwd: root,
      env,
      encoding: "utf8",
      timeout: 180_000,
      maxBuffer: 8 * 1024 * 1024,
    });
    return result.stdout.trim();
  } catch {
    // Never forward private daemon output or login credentials to the test runner.
    const action = binary === process.execPath ? args.slice(1, 3) : args.slice(0, 2);
    throw new Error(`Live report check failed during ${action.join(" ")}.`);
  }
}
const orbit = (...args: string[]) => command(process.execPath, [cli, ...args]);
const ownContainers = () => command("docker", ["ps", "-aq", "--filter", label]);
const createdRuns = async (since: string) =>
  (
    await command("docker", [
      "events",
      "--since",
      since,
      "--until",
      new Date().toISOString(),
      "--filter",
      "type=container",
      "--filter",
      "event=create",
      "--filter",
      label,
      "--format",
      `{{index .Actor.Attributes "${LABEL_RUN}"}}`,
    ])
  ).split("\n");

async function waitUntil(condition: () => Promise<boolean>, message: string) {
  const deadline = Date.now() + 40_000;
  while (!(await condition())) {
    assert(Date.now() < deadline, message);
    await delay(200);
  }
}

async function checkCancellation(client: OrbitClient, page: Page) {
  const path = await mkdtemp(join(root, "manifest-"));
  const tasks = ["one", "two", "three"];
  const benchmark = "cancel-siblings";
  await writeFile(
    join(path, "orbit-bench.yaml"),
    JSON.stringify({
      version: 1,
      image,
      tasks: { list: tasks.map((id) => ({ id })) },
      methods: {
        oracle: {
          command: ["sleep", "90"],
          resources: { cpus: 1, memGB: 1, gpus: 0 },
          network: false,
          timeoutMin: 2,
        },
      },
      result: { file: "result.json", score: { path: "pass" } },
    }),
  );
  await orbit("config", "max-docker-runs", "1");
  await client.benchmarkPut({ name: benchmark, adapter: "manifest", path });
  const since = new Date().toISOString();
  const { id } = await client.benchSubmit({
    benchmark,
    tasks,
    methods: [{ name: "oracle", agent: "oracle" }],
  });
  const members = async () =>
    (await client.list({ limit: 100 })).filter((r) => r.spec.tags.job === id);
  const cleaned = async () =>
    (await members()).filter((run) => run.cleanup === "done").length === tasks.length;
  let complete = false;
  try {
    await waitUntil(async () => {
      const runs = await members();
      return (
        runs.filter((r) => r.state === "queued").length === 2 &&
        runs.some((r) => r.state === "running" && r.containerId)
      );
    }, "Expected exactly one running task and two queued siblings");
    const active = (await members()).find((run) => run.state === "running");
    assert(active?.containerId);
    const origin = client.info.url;
    await page.goto(`${origin}/bench/${encodeURIComponent(id)}`);
    const url = `${origin}/api/v1/bench/jobs/${encodeURIComponent(id)}/cancel`;
    // The outer route still rejects any other mutation, including a second cancellation.
    await page.route(
      url,
      (route) => (route.request().method() === "POST" ? route.continue() : route.fallback()),
      { times: 1 },
    );
    await page.locator(".inspection-actions .more-menu summary").click();
    const [response] = await Promise.all([
      page.waitForResponse(url),
      page.getByRole("button", { name: "Cancel job", exact: true }).click(),
    ]);
    assert.equal(response.request().method(), "POST");
    assert.equal(response.status(), 200);
    const rows = page.locator(".inspection-list tbody tr");
    await rows
      .filter({ hasText: /cancelled/i })
      .nth(2)
      .waitFor();
    await waitUntil(cleaned, "Run cleanup did not finish after cancellation");
    complete = true;
    const result = await client.benchJob(id);
    assert.equal(result.job.state, "cancelled");
    assert.deepEqual(
      result.trials.map((t) => t.outcome?.cleanup),
      ["done", "done", "done"],
    );
    const final = await members();
    assert.equal(final.length, tasks.length);
    for (const run of final) {
      assert.equal(run.state, "cancelled");
      if (run.id === active.id) assert.equal(run.lease?.state, "released");
      else {
        assert.equal(run.lease, null);
        assert.equal(run.startedAt, null);
        assert.equal(run.containerId, null);
      }
    }
    assert.deepEqual(await createdRuns(since), [active.id]);
    assert.equal(await ownContainers(), "");
  } finally {
    if (!complete) {
      await client.benchCancel(id);
      await waitUntil(cleaned, "Private cancellation fixture did not finish cleanup");
    }
  }
}

let browser: Browser | undefined;
let started = false;
try {
  await mkdir(env.HOME, { mode: 0o700 });
  assert(await command("docker", ["image", "inspect", "--format", "{{.Id}}", image]));
  assert.equal(await ownContainers(), "");
  const since = new Date().toISOString();
  const dir = join(root, "cpu tutorial");
  started = true;
  await orbit("bench", "init", "demo", dir);
  const client = await tryConnect(paths);
  assert(client, "Cannot connect to the isolated tutorial daemon");
  assert.deepEqual(await client.list(), []);

  const origin = client.info.url;
  assert.equal(new URL(origin).hostname, "127.0.0.1");
  browser = await chromium.launch({
    ...(process.env.ORBIT_CHROMIUM_PATH ? { executablePath: process.env.ORBIT_CHROMIUM_PATH } : {}),
    args: ["--no-sandbox"],
    env,
  });
  const page = await browser.newPage({
    viewport: { width: 1280, height: 900 },
    serviceWorkers: "block",
  });
  page.setDefaultTimeout(15_000);
  const errors: string[] = [];
  const reads: string[] = [];
  let endpoint = "";
  page.on("pageerror", (e) => errors.push(e.name));
  await page.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin || request.method() !== "GET") {
      errors.push("Unexpected external request or mutation");
      return route.abort();
    }
    if (url.pathname === endpoint) reads.push(url.search);
    return route.continue();
  });
  const responseFor = (query: string) =>
    page.waitForResponse((response) => {
      const url = new URL(response.url());
      return url.pathname === endpoint && url.search === query && response.ok();
    });
  const login = await client.loginCode();
  const authenticated = await page.request
    .get(`${origin}/login`, {
      params: { code: login.code },
      maxRedirects: 0,
    })
    .catch(() => {
      throw new Error("Login to isolated browser failed");
    });
  assert.equal(authenticated.status(), 302);
  await page.goto(`${origin}/bench`);
  const welcome = page.getByRole("region", { name: "No evaluations yet" });
  await welcome.getByRole("link", { name: "Add a benchmark" }).waitFor();
  await orbit("bench", "add-file", join(dir, "benchmark.json"), "--create-only");
  const calibration = CalibrationReport.parse(
    JSON.parse(await orbit("bench", "calibrate", "demo", "--sample", "1", "--json")),
  );
  assert(calibration.calibrated);
  const job = calibration.job;
  await page.locator(`a.ev-name[href="/bench/${encodeURIComponent(job)}"]`).waitFor();
  await page.getByRole("link", { name: "Benchmarks (1 registered)", exact: true }).waitFor();
  await page.getByRole("link", { name: "New evaluation", exact: true }).waitFor();
  const reports = await Promise.all(
    [1, 2].map(async (revision) => {
      const report = BenchReport.parse(
        JSON.parse(await orbit("bench", "report", job, "--revision", String(revision), "--json")),
      );
      assert.equal(report.jobId, job);
      assert.equal(report.revision, revision);
      assert.equal(report.deliverable, true);
      return report;
    }),
  );
  const runs = await client.list();
  assert(runs.length > 0);
  for (const run of runs) {
    assert.equal(run.spec.image, image);
    assert.equal(run.spec.network, false);
    assert.equal(run.spec.resources.gpus, 0);
    assert.equal(run.cleanup, "done");
    assert.equal(run.state, "succeeded");
  }
  assert.deepEqual((await createdRuns(since)).sort(), runs.map((run) => run.id).sort());
  assert.equal(await ownContainers(), "");

  endpoint = `/api/v1/bench/jobs/${encodeURIComponent(job)}/reports`;
  const [index] = await Promise.all([
    responseFor("?view=versions"),
    page.goto(`${origin}/bench/${encodeURIComponent(job)}`),
  ]);
  const versions = reports.map((report) => BenchReportVersion.parse(report));
  const body = (await index.json()) as { reports: BenchReportVersion[] };
  assert.deepEqual(
    body.reports.sort((a, b) => a.revision - b.revision),
    versions,
  );
  const picker = page.getByRole("combobox", { name: "Report version", exact: true });
  await picker.waitFor();
  assert.equal(await picker.inputValue(), "");
  assert.deepEqual(reads, ["?view=versions"]);
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  for (const report of reports) {
    const revision = String(report.revision);
    const [response] = await Promise.all([
      responseFor(`?revision=${revision}`),
      picker.selectOption(revision),
    ]);
    const selected = await response.json();
    assert.deepEqual(selected, { reports: [report] });
    await page.getByText(`Saved report r${revision} ·`, { exact: false }).waitFor();
    await button("Export").click();
    await button("Report JSON").click();
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      page.getByRole("link", { name: "Download report JSON" }).click(),
    ]);
    assert.equal(download.suggestedFilename(), `orbit-${job}-report-r${revision}.json`);
    const file = await download.path();
    assert(file);
    assert.deepEqual(JSON.parse(await readFile(file, "utf8")), report);
    await page.keyboard.press("Escape");
    await page.getByRole("dialog", { name: "Export" }).waitFor({ state: "hidden" });
  }
  assert.deepEqual(reads, ["?view=versions", "?revision=1", "?revision=2"]);
  await checkCancellation(client, page);
  assert.deepEqual(errors, []);
  console.log(
    `Verified live setup refresh, ${runs.length} CPU tutorial Runs, both report downloads and cancellation of one running and two queued tasks.`,
  );
} finally {
  try {
    await browser?.close();
  } finally {
    if (started) {
      await orbit("daemon", "--stop");
      assert.equal(
        await ownContainers(),
        "",
        "Private containers remain. Preserving the test directory.",
      );
    }
    await rm(root, { recursive: true, force: true });
  }
}
