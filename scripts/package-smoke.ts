// Install the release tarball away from the checkout and exercise its public entrypoints.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  accessSync,
  constants,
  existsSync,
  globSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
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
import { PreparationGuide } from "../packages/orbit/src/contracts/preparation.ts";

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

function run(command: string, args: string[], cwd = temp, allowFailure = false): string {
  const result = spawnSync(command, args, {
    cwd,
    // Package managers may need their existing offline stores. Isolate all CLI invocations.
    env: command === "pnpm" || (command === "npm" && args[0] === "install") ? process.env : env,
    encoding: "utf8",
    timeout: 180_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (!allowFailure && result.status !== 0)
    throw new Error(`${command} failed (${result.status}): ${result.stderr}\n${result.stdout}`);
  return result.stdout;
}

const cli = join(temp, "node_modules/.bin/orbit");
try {
  if (!process.argv[2])
    run("pnpm", ["--filter", "@zjunlp/orbit", "pack", "--pack-destination", temp], root);
  checkPackageFiles(run("tar", ["-tzf", tarball]).trimEnd().split("\n"));
  writeFileSync(join(temp, "package.json"), '{"private":true,"type":"module"}\n');
  run("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund", tarball]);
  assert.equal(run(cli, ["--version"]).trim(), manifest.version);
  const pkg = join(temp, "node_modules/@zjunlp/orbit");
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
  const taskSdk = run(cli, ["sdk-path"]).trim();
  assert.equal(existsSync(join(taskSdk, "orbit_tasks")), false);
  assert.equal(taskSdk, join(pkg, "dist/assets/python"));
  for (const name of [
    "pyproject.toml",
    "orbit_evals/client.py",
    "orbit_evals/protocol.py",
    "orbit_evals/checkpoint.py",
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
  assert.ok(!existsSync(env.ORBIT_HOME), "read-only CLI commands created Orbit state");
  const storage = join(temp, "large files");
  run(cli, ["config", "data", storage]);
  assert.equal(run(cli, ["config", "data"]).trim(), storage);
  assert.deepEqual(readdirSync(env.ORBIT_HOME), ["config.json"]);
  assert.equal(statSync(join(env.ORBIT_HOME, "config.json")).mode & 0o777, 0o600);
  run("python3", [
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
  // A missing Docker/GPU prerequisite is legitimate on CI; the JSON response must still work.
  const report = JSON.parse(
    run("npm", ["exec", "--offline", "--", "orbit", "doctor", "--json"], temp, true),
  );
  assert.equal(typeof report.ok, "boolean");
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
  assert.ok(report.checks.length > 0);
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
  const html = await page.text();
  assert.match(html, /<html/);
  const assets = new Set(html.match(/\/assets\/[\w.-]+/g) ?? []);
  assert.ok(assets.size > 0, "bundled Web assets must be referenced");
  const webRoot = join(pkg, "dist/web");
  for (const css of globSync("assets/*.css", { cwd: webRoot }))
    for (const [url] of readFileSync(join(webRoot, css), "utf8").matchAll(/\/assets\/[\w.-]+/g))
      assets.add(url);
  for (const asset of assets) {
    const expected = readFileSync(join(webRoot, asset));
    const response = await fetch(info.url + asset);
    assert.equal(response.status, 200);
    assert.ok(expected.equals(Buffer.from(await response.arrayBuffer())), asset);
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
