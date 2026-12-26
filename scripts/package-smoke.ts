// Install the release tarball away from the checkout and exercise its public entrypoints.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  accessSync,
  constants,
  copyFileSync,
  existsSync,
  globSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { checkPackageFiles } from "../packages/orbit/scripts/package-files.ts";

import {
  preparationDefinition,
  preparationRecipes,
} from "../packages/orbit/src/bench/library/preparation-recipes.ts";
import {
  BenchJobDetail,
  BenchReport,
  CalibrationReport,
} from "../packages/orbit/src/contracts/bench.ts";
import {
  BenchCoverage,
  BenchRegistrationCheck,
} from "../packages/orbit/src/contracts/benchmark.ts";
import { EvidencePage } from "../packages/orbit/src/contracts/evidence.ts";
import { PreparationGuide } from "../packages/orbit/src/contracts/preparation.ts";
import { Run } from "../packages/orbit/src/contracts/runs.ts";
import { checkPackageDoctor } from "./package-smoke-doctor.ts";
import { checkPackageUpgrade } from "./package-smoke-upgrade.ts";

const root = resolve(import.meta.dirname, "..");
const manifest = JSON.parse(readFileSync(join(root, "packages/orbit/package.json"), "utf8"));
const portable = JSON.parse(readFileSync(join(root, "plugin/plugin.json"), "utf8"));
const claude = JSON.parse(readFileSync(join(root, "plugin/.claude-plugin/plugin.json"), "utf8"));
assert.equal(portable.name, claude.name);
assert.equal(
  portable.version,
  claude.version,
  "Codex and Claude must receive the same plugin version",
);
const temp = mkdtempSync(join(tmpdir(), "orbit-package-"));
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("ORBIT_"))),
  ORBIT_HOME: join(temp, "state"),
  HOME: join(temp, "user"),
};
const tarball = process.argv[2]
  ? resolve(process.argv[2])
  : join(temp, `zjunlp-orbit-${manifest.version}.tgz`);

function execute(command: string, args: string[], cwd = temp) {
  const result = spawnSync(command, args, {
    cwd,
    // Package managers may need their existing offline stores. Isolate all CLI invocations.
    env: command === "pnpm" || (command === "npm" && args[0] === "install") ? process.env : env,
    encoding: "utf8",
    timeout: 180_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  return result;
}

function run(command: string, args: string[], cwd = temp): string {
  const result = execute(command, args, cwd);
  if (result.status !== 0)
    throw new Error(`${command} failed (${result.status}): ${result.stderr}\n${result.stdout}`);
  return result.stdout;
}

const cli = join(temp, "node_modules/.bin/orbit");

function checkInstallationErrors(pkg: string): void {
  const metadata = join(pkg, "package.json");
  const saved = join(temp, "saved-package.json");
  const isolated = join(temp, "incomplete", "dist");
  mkdirSync(isolated, { recursive: true });
  const entry = join(isolated, "cli.mjs");
  copyFileSync(join(pkg, "dist", "cli.mjs"), entry);
  const check = (command: string, args: string[]) => {
    const result = execute(command, args);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /^orbit: [^\n]*Reinstall Orbit[^\n]*\n$/);
    assert.equal(existsSync(env.ORBIT_HOME), false);
  };
  check(process.execPath, [entry, "--version"]);
  renameSync(metadata, saved);
  try {
    check(cli, ["--version"]);
    check(cli, ["config", "--json"]);
    writeFileSync(metadata, JSON.stringify({ name: manifest.name, version: "99.0.0-incomplete" }), {
      flag: "wx",
    });
    check(cli, ["--version"]);
    check(cli, ["config", "--json"]);
    const worker = join(pkg, "dist", "worker.mjs");
    assert.equal(run(process.execPath, [worker, "--version"]).trim(), manifest.version);
  } finally {
    renameSync(saved, metadata);
  }
  assert.equal(run(cli, ["-V"]).trim(), manifest.version);
}

function checkTutorialRegistration(): void {
  const dir = join(temp, "cpu tutorial");
  const definition = join(dir, "benchmark.json");
  run(cli, ["bench", "init", "demo", dir]);
  const preview = BenchRegistrationCheck.parse(
    JSON.parse(run(cli, ["bench", "add-file", definition, "--check", "--json"])),
  );
  assert.equal(preview.existing, false);
  run(cli, ["bench", "add-file", definition, "--create-only"]);
  const coverage = BenchCoverage.parse(
    JSON.parse(run(cli, ["bench", "coverage", "demo", "--json"])),
  );
  assert.deepEqual(coverage, preview.coverage);
  assert.equal(coverage.total, 1);
  assert.equal(coverage.supported, 1);
  assert.deepEqual(JSON.parse(run(cli, ["bench", "jobs", "--json"])), []);
  assert.deepEqual(JSON.parse(run(cli, ["ps", "--all", "--json"])), []);
  console.log("CPU tutorial registered: 1/1 tasks supported, no Jobs or Runs");
}

/** Exercise calibration only on an explicitly enabled Docker host. */
function checkTutorial(storage: string): void {
  run("docker", ["image", "inspect", "--format", "{{.Id}}", "python:3.12-slim"]);
  const calibration = CalibrationReport.parse(
    JSON.parse(run(cli, ["bench", "calibrate", "demo", "--sample", "1", "--json"])),
  );
  assert.equal(calibration.calibrated, true);
  const job = calibration.job;
  const revisions = JSON.parse(run(cli, ["bench", "report", job, "--json"]));
  assert.deepEqual(revisions.map((report: { revision: number }) => report.revision).sort(), [1, 2]);
  const held = Run.parse(
    JSON.parse(
      run(cli, [
        "run",
        "--image",
        "python:3.12-slim",
        "--manual",
        "--no-network",
        "--no-project",
        "--cpus",
        "1",
        "--mem",
        "1",
        "--json",
        "--",
        "true",
      ]),
    ),
  );
  assert.equal(held.state, "queued");
  const record = join(storage, "runs", held.id);
  assert.deepEqual(readdirSync(record), ["log.txt"]);
  run(cli, ["daemon", "--stop"]);
  const finished = BenchJobDetail.parse(JSON.parse(run(cli, ["bench", "wait", job, "--json"])));
  run(cli, ["cancel", held.id]);
  const cancelled = Run.parse(JSON.parse(run(cli, ["show", held.id, "--json"])).run);
  assert.equal(cancelled.state, "cancelled");
  assert.equal(cancelled.cleanup, "done");
  assert.equal(cancelled.lease, null);
  assert.deepEqual(readdirSync(record), ["log.txt"]);
  assert.equal(finished.job.id, job);
  assert.equal(finished.job.state, "done");
  assert.ok(finished.trials.length > 0);
  assert.ok(finished.trials.every((t) => t.state === "done" && t.outcome?.cleanup === "done"));
  const first = BenchReport.parse(
    JSON.parse(run(cli, ["bench", "report", job, "--revision", "1", "--json"])),
  );
  assert.equal(first.jobId, job);
  assert.equal(first.deliverable, true);
  const failures = EvidencePage.parse(
    JSON.parse(
      run(cli, [
        "evidence",
        "query",
        job,
        "--report",
        "1",
        "--outcome",
        "fail",
        "--include",
        "verification",
        "--json",
      ]),
    ),
  );
  assert.equal(failures.reportRevision, 1);
  assert.equal(failures.counts.matched, 2);
  assert.equal(failures.samples.length, 2);
  for (const sample of failures.samples) {
    assert.equal(sample.method, "empty");
    assert.equal(sample.evaluation, "valid");
    assert.equal(sample.value, 0);
    assert.equal(sample.cleanup, "done");
    assert.ok(sample.evidence.verification);
  }
  console.log(
    "CPU tutorial passed: calibration, rescoring, daemon restart and verification evidence",
  );
}

try {
  if (!process.argv[2])
    run("pnpm", ["--filter", "@zjunlp/orbit", "pack", "--pack-destination", temp], root);
  checkPackageFiles(run("tar", ["-tzf", tarball]).trimEnd().split("\n"));
  writeFileSync(join(temp, "package.json"), '{"private":true,"type":"module"}\n');
  run("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund", tarball]);
  assert.equal(run(cli, ["--version"]).trim(), manifest.version);
  const pkg = join(temp, "node_modules/@zjunlp/orbit");
  writeFileSync(
    join(pkg, "../package.json"),
    JSON.stringify({ name: manifest.name, version: "0.0.0-neighbour" }),
    { flag: "wx" },
  );
  assert.equal(run(cli, ["--version"]).trim(), manifest.version);
  checkInstallationErrors(pkg);
  assert.equal(existsSync(join(pkg, "dist/assets/harnessgrad/runner.py")), false);
  for (const command of ["harnessgrad", "harnessgrad-result", "harnessgrad-task"]) {
    const removed = spawnSync(cli, [command], {
      cwd: temp,
      env,
      encoding: "utf8",
      timeout: 10_000,
    });
    assert.equal(removed.status, 1);
    assert.match(removed.stderr, /unknown command/);
  }
  // A sibling package can have its own Python project. Never hand it to pip as Orbit's SDK.
  const sibling = join(pkg, "../assets/python");
  mkdirSync(sibling, { recursive: true });
  writeFileSync(join(sibling, "pyproject.toml"), '[project]\nname = "unrelated"\n', { flag: "wx" });
  const taskSdk = run(cli, ["sdk-path"]).trim();
  assert.equal(existsSync(join(taskSdk, "orbit_tasks")), false);
  assert.equal(taskSdk, join(pkg, "dist/assets/python"));
  for (const name of [
    "pyproject.toml",
    "orbit_evals/client.py",
    "orbit_evals/protocol.py",
    "orbit_evals/checkpoint.py",
    "orbit_evals/portable.py",
    "orbit_rsi/_binding.py",
    "orbit_rsi/flashrsi/candidate.py",
    "orbit_rsi/harnessgrad/candidate.py",
    "orbit_rsi/flashrsi/provider.py",
    "orbit_rsi/harnessgrad/provider.py",
    "orbit_evals/adapters/harnessgrad.py",
    "orbit_evals/adapters/flashrsi.py",
  ])
    assert.equal(
      readFileSync(join(taskSdk, name), "utf8"),
      readFileSync(
        join(
          root,
          name.startsWith("orbit_rsi/") ? "integrations/rsi" : "packages/orbit/assets/python",
          name,
        ),
        "utf8",
      ),
    );
  assert.ok(run(cli, ["submit", "--help"]).includes("--request-id"));
  assert.ok(run(cli, ["bench", "submit", "--help"]).includes("--request-id"));
  assert.ok(run(cli, ["bench", "wait", "--help"]).includes("release resources"));
  const initial = JSON.parse(run(cli, ["config", "--json"]));
  assert.equal(initial.home, env.ORBIT_HOME);
  assert.equal(initial.data, join(env.ORBIT_HOME, "data"));
  assert.equal(initial.dataSource, "default");
  assert.equal(initial.configuredData, null);
  assert.ok(!existsSync(env.ORBIT_HOME), "read-only CLI commands created Orbit state");
  const invalid = execute(cli, ["bench", "run", "demo", "-m", "empty", "--seeds", "0"]);
  assert.equal(invalid.status, 1);
  assert.equal(invalid.stdout, "");
  assert.match(invalid.stderr, /^orbit: bench run: --seeds: [^\n]+\n$/);
  assert.ok(!existsSync(env.ORBIT_HOME), "invalid submission created Orbit state");
  const storage = join(temp, "large files");
  run(cli, ["config", "data", storage]);
  assert.equal(JSON.parse(run(cli, ["config", "--json"])).configuredData, storage);
  assert.equal(run(cli, ["config", "data"]).trim(), storage);
  assert.deepEqual(readdirSync(env.ORBIT_HOME), ["config.json"]);
  assert.equal(statSync(join(env.ORBIT_HOME, "config.json")).mode & 0o777, 0o600);
  run("python3", [
    "-I",
    "-S",
    "-B",
    "-c",
    "import sys; sys.path.insert(0, sys.argv[1]); from orbit_evals import EvaluationClient, feedback_samples; from orbit_evals.adapters import harnessgrad, flashrsi; from orbit_rsi.harnessgrad import create_provider; from orbit_rsi.flashrsi import create_evaluator",
    taskSdk,
  ]);
  const examples = join(pkg, "dist/bench-assets/examples");
  const adapterEntries = globSync("*/adapter.py", { cwd: join(root, "examples/bench-adapters") });
  adapterEntries.push("harbor-suites/adapter.mjs");
  for (const entry of adapterEntries) {
    const file = join(examples, "bench-adapters", entry);
    assert.ok(statSync(file).isFile(), `packaged adapter is not a file: ${file}`);
    accessSync(file, constants.X_OK);
  }
  const harbor = await import(join(examples, "bench-adapters/harbor-suites/adapter.mjs"));
  for (const method of ["tasks", "solve", "verify", "score"])
    assert.equal(typeof harbor.suiteAdapter[method], "function", `missing Harbor suite ${method}`);
  for (const file of [
    "sdk/orbit_bench/__init__.py",
    "bench-adapters/embodied/benchmarks/behavior-1k/configure_behavior.py",
  ])
    assert.ok(existsSync(join(examples, file)), `missing packaged benchmark asset: ${file}`);
  assert.ok(existsSync(join(pkg, "LICENSE")));
  assert.ok(existsSync(join(pkg, "README.md")));
  const notices = readFileSync(join(pkg, "dist/web/THIRD_PARTY_LICENSES.md"), "utf8");
  const web = join(root, "packages/web");
  const webManifest = JSON.parse(readFileSync(join(web, "package.json"), "utf8"));
  for (const name of Object.keys(webManifest.dependencies)) {
    const dependency = join(web, "node_modules", name);
    const license = readFileSync(join(dependency, "LICENSE"), "utf8").trim();
    assert.ok(notices.includes(name), `missing attribution for ${name}`);
    assert.ok(notices.includes(license), `missing full license text for ${name}`);
  }
  assert.deepEqual(readdirSync(join(pkg, "dist/plugin/skills")).sort(), ["orbit", "orbit-bench"]);
  const benchHelp = run(cli, ["bench", "--help"]);
  for (const retired of ["gate", "curriculum", "scenario", "transfer"])
    assert.ok(!new RegExp(`^  ${retired}\\b`, "m").test(benchHelp), `retired command: ${retired}`);
  const installed = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8"));
  assert.deepEqual(installed.pi.skills, ["./dist/plugin/skills"]);
  assert.ok(existsSync(join(pkg, installed.dsh.bundle.patch)));
  const dsh = await import(join(pkg, "dist/plugin/dsh.mjs"));
  assert.equal(typeof dsh.apply, "function");
  assert.deepEqual(dsh.inject, ["skills"]);
  assert.ok(
    !existsSync(join(temp, "node_modules/@deepseek-ai/dsh-skill-filesystem")),
    "dsh stays an optional host dependency",
  );
  function checkSkillTree(relative: string) {
    const source = join(root, "plugin/skills", relative);
    for (const entry of readdirSync(source, { withFileTypes: true })) {
      const path = join(relative, entry.name);
      if (entry.isDirectory()) checkSkillTree(path);
      else
        assert.deepEqual(
          readFileSync(join(pkg, "dist/plugin/skills", path)),
          readFileSync(join(root, "plugin/skills", path)),
          `packaged skill resource must match source: ${path}`,
        );
    }
  }
  for (const name of ["orbit", "orbit-bench"]) checkSkillTree(name);
  for (const target of Object.values(installed.exports) as { types: string; import: string }[]) {
    assert.ok(existsSync(join(pkg, target.types)), `missing types: ${target.types}`);
    assert.ok(existsSync(join(pkg, target.import)), `missing runtime: ${target.import}`);
  }
  run(process.execPath, [
    "--input-type=module",
    "-e",
    `
    import assert from 'node:assert/strict';
    import { RunSpec } from '@zjunlp/orbit/contracts';
    import { runDisplayName } from '@zjunlp/orbit/naming';
    import * as metrics from '@zjunlp/orbit/metrics';
    assert.equal(typeof RunSpec.parse, 'function');
    assert.equal(typeof runDisplayName, 'function');
    assert.ok(Object.keys(metrics).length > 0);
  `,
  ]);
  const doctor = execute("npm", ["exec", "--offline", "--", "orbit", "doctor", "--json"]);
  const report = checkPackageDoctor(JSON.parse(doctor.stdout), doctor.status);
  assert.equal(statSync(env.ORBIT_HOME).mode & 0o777, 0o700);
  assert.equal(statSync(join(env.ORBIT_HOME, "daemon.json")).mode & 0o777, 0o600);
  assert.ok(!existsSync(join(env.HOME, ".orbit")), "ignored the configured ORBIT_HOME");
  assert.ok(!existsSync(join(env.ORBIT_HOME, "data")), "ignored the configured data directory");
  const resources = JSON.parse(run(cli, ["bench", "resources", "--json"]));
  const installedIds: string[] = resources.recipes.map((recipe: { id: string }) => recipe.id);
  assert.deepEqual(
    installedIds.toSorted(),
    preparationRecipes()
      .map((r) => r.id)
      .sort(),
  );
  assert.ok(installedIds.includes("terminal-bench-2-1"));
  assert.ok(
    resources.recipes.every(
      (recipe: { id: string; resources: unknown[] }) => recipe.id && recipe.resources.length,
    ),
  );
  console.log(
    `doctor: ${report.ok ? "passed" : "prerequisites missing"}; ${report.checks.length} real checks`,
  );
  const info = JSON.parse(readFileSync(join(env.ORBIT_HOME, "daemon.json"), "utf8"));
  const health = await fetch(`${info.url}/api/v1/health`, {
    headers: { Authorization: `Bearer ${info.token}` },
  });
  assert.equal(health.status, 200);
  await Promise.all(
    resources.recipes.map(async (recipe: { id: string; guide: string }) => {
      const response = await fetch(
        `${info.url}/api/v1/bench/resources/${encodeURIComponent(recipe.id)}/guide`,
        {
          headers: { Authorization: `Bearer ${info.token}` },
        },
      );
      assert.equal(response.status, 200, `installed guide: ${recipe.id}`);
      const guide = PreparationGuide.parse(await response.json());
      const path = preparationDefinition(recipe.id).guide;
      assert(path && !path.startsWith("docs/tasks/"), `user guide required: ${recipe.id}`);
      const installed = readFileSync(join(pkg, "dist/bench-assets", path), "utf8");
      assert.equal(installed, readFileSync(join(root, path), "utf8"));
      assert.equal(guide.family, recipe.id);
      assert.equal(guide.sourceUrl, recipe.guide);
      assert.equal(guide.markdown, installed);
    }),
  );
  assert.equal(
    run(cli, ["bench", "resources", "textarena", "--guide"]).trim(),
    readFileSync(join(root, "docs/guides/textarena.md"), "utf8").trim(),
  );
  assert.equal(
    PreparationGuide.parse(
      JSON.parse(run(cli, ["bench", "resources", "embodied-first-exam", "--guide", "--json"])),
    ).family,
    "embodied-first-exam",
  );
  console.log(
    `Checked ${installedIds.length} installed benchmark guides against bundled files and CLI output`,
  );
  const page = await fetch(info.url);
  assert.equal(page.status, 200);
  assert.equal(page.headers.get("cache-control"), "no-cache");
  const html = await page.text();
  assert.match(html, /<html/);
  const assets = new Set(html.match(/\/assets\/[\w.-]+/g) ?? []);
  assert.ok(assets.size > 0, "bundled Web assets must be referenced");
  const webRoot = join(pkg, "dist/web");
  for (const file of globSync("*", { cwd: join(webRoot, "assets") })) assets.add(`/assets/${file}`);
  for (const css of globSync("assets/*.css", { cwd: webRoot }))
    for (const [url] of readFileSync(join(webRoot, css), "utf8").matchAll(/\/assets\/[\w.-]+/g))
      assets.add(url);
  for (const asset of assets) {
    const expected = readFileSync(join(webRoot, asset));
    const response = await fetch(info.url + asset);
    assert.equal(response.status, 200);
    assert.equal(
      response.headers.get("cache-control"),
      "private, max-age=31536000, immutable",
      asset,
    );
    assert.ok(expected.equals(Buffer.from(await response.arrayBuffer())), asset);
  }
  checkTutorialRegistration();
  if (process.env.ORBIT_E2E === "1") {
    checkTutorial(storage);
    if (process.env.ORBIT_UPGRADE_FROM)
      await checkPackageUpgrade(process.env.ORBIT_UPGRADE_FROM, join(pkg, "dist/cli.mjs"));
  }
  console.log(
    "package smoke passed: installed CLI, npx, exports/types, daemon HTTP, Web, assets and licenses",
  );
} finally {
  if (existsSync(cli)) run(cli, ["daemon", "--stop"]);
  // Wait for the task-owned daemon to remove its endpoint before removing the private home.
  if (existsSync(join(env.ORBIT_HOME, "daemon.json"))) {
    for (let i = 0; i < 100 && existsSync(join(env.ORBIT_HOME, "daemon.json")); i++)
      await new Promise((done) => setTimeout(done, 100));
    assert.ok(
      !existsSync(join(env.ORBIT_HOME, "daemon.json")),
      "package smoke daemon did not stop",
    );
  }
  rmSync(temp, { recursive: true, force: true });
}
