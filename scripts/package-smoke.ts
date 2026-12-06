// Install the release tarball away from the checkout and exercise its public entrypoints.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  accessSync,
  constants,
  cpSync,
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

import { preparationDefinition } from "../packages/orbit/src/bench/preparation-recipes.ts";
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
  ...process.env,
  ORBIT_HOME: join(temp, "home"),
  ORBIT_DATA: join(temp, "data"),
  ORBIT_PORT: "",
};
const tarball = process.argv[2]
  ? resolve(process.argv[2])
  : join(temp, `zjunlp-orbit-${manifest.version}.tgz`);

function run(command: string, args: string[], cwd = temp, allowFailure = false): string {
  const result = spawnSync(command, args, {
    cwd,
    env,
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
  writeFileSync(join(temp, "package.json"), '{"private":true,"type":"module"}\n');
  run("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund", tarball]);
  assert.equal(run(cli, ["--version"]).trim(), manifest.version);
  const pkg = join(temp, "node_modules/@zjunlp/orbit");
  assert.equal(existsSync(join(pkg, "dist/assets/harnessgrad/runner.py")), false);
  for (const command of ["harnessgrad", "harnessgrad-result"]) {
    const removed = spawnSync(cli, [command], {
      cwd: temp,
      env,
      encoding: "utf8",
      timeout: 10_000,
    });
    assert.equal(removed.status, 1);
    assert.match(removed.stderr, /unknown command/);
  }
  const taskSdk = run(cli, ["harnessgrad-task", "--sdk-path"]).trim();
  assert.equal(taskSdk, join(pkg, "dist/assets/harnessgrad"));
  for (const name of [
    "orbit_harnessgrad.py",
    "orbit_harnessgrad_task.py",
    "demo.py",
    "demo_harness/agent.py",
    "demo_harness/harness.json",
  ])
    assert.equal(
      readFileSync(join(taskSdk, name), "utf8"),
      readFileSync(join(root, "packages/orbit/assets/harnessgrad", name), "utf8"),
    );
  assert.ok(run(cli, ["harnessgrad-task", "--help"]).includes("--request-id"));
  run("python3", [
    "-B",
    "-c",
    "import sys; sys.path.insert(0, sys.argv[1]); from orbit_harnessgrad import OrbitTrialExecutor; from orbit_harnessgrad_task import OPTIONS; assert 'env' in OPTIONS",
    taskSdk,
  ]);
  assert.ok(run("python3", ["-B", join(taskSdk, "demo.py"), "--help"]).includes("--check-only"));
  const taskRequest = join(temp, "task.json");
  writeFileSync(
    taskRequest,
    JSON.stringify({
      schema: "orbit.harnessgrad-task/1",
      harness: join(temp, "candidate"),
      task: { task_id: "fixture" },
      context: { experiment: "package-control", round: 0 },
    }),
  );
  const invalidNativeProject = JSON.parse(
    run(cli, ["harnessgrad-task", taskRequest, "--project", temp, "--check", "--json"], temp, true),
  );
  assert.equal(invalidNativeProject.ok, false);
  assert.equal(invalidNativeProject.checks[0].name, "HarnessGrad");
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
  for (const name of ["orbit", "orbit-bench", "orbit-evolve"]) checkSkillTree(name);
  const evolve = join(pkg, "dist/plugin/skills/orbit-evolve");
  const baselineRequest = join(temp, "baseline.json");
  writeFileSync(
    baselineRequest,
    JSON.stringify({
      variant: "bounded-notes",
      base: join(evolve, "assets/minimal-bundle"),
      parent: join(evolve, "assets/minimal-bundle"),
      out: join(temp, "notes-bundle"),
      limits: { changedLines: 5, changedBytes: 4096, noteLines: 2 },
      notes: ["Verify the result before reporting completion."],
    }),
  );
  const baseline = JSON.parse(
    run(process.execPath, [join(evolve, "scripts/build-baseline.mjs"), baselineRequest]),
  );
  assert.equal(baseline.totalNoteLines, 1);
  assert.equal(
    readFileSync(join(baseline.out, "AGENTS.md"), "utf8"),
    readFileSync(join(evolve, "assets/minimal-bundle/AGENTS.md"), "utf8") +
      "- Verify the result before reporting completion.\n",
  );
  run(process.execPath, [
    "--input-type=module",
    "-e",
    `import assert from 'node:assert/strict';
     const helper = await import(${JSON.stringify(join(evolve, "scripts/run-isolated.mjs"))});
     assert.throws(() => helper.requestFrom({}), /invalid parent/);
     const files = await import(${JSON.stringify(join(evolve, "scripts/isolated-files.mjs"))});
     assert.throws(() => files.instructionEntries([{path:'../escape',body:'YQo='}]), /unsafe/);
     const entries = files.instructionEntries([{path:'AGENTS.md',body:'VmVyaWZ5Lgo='}]);
     files.writeSnapshot('isolated-package-candidate', entries);
     assert.deepEqual(files.snapshot('isolated-package-candidate'), entries);`,
  ]);
  const copiedSkill = join(temp, "copied-evolve-skill");
  cpSync(evolve, copiedSkill, { recursive: true });
  run("npm", [
    "exec",
    "--package=@zjunlp/orbit",
    "--offline",
    "--",
    "node",
    "--input-type=module",
    "-e",
    `import assert from 'node:assert/strict';
     const helper = await import(${JSON.stringify(join(copiedSkill, "scripts/run-isolated.mjs"))});
     assert.throws(() => helper.requestFrom({}), /invalid parent/);`,
  ]);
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
  const resources = JSON.parse(run(cli, ["bench", "resources", "--json"]));
  assert.equal(resources.recipes.length, 63);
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
    "All 63 installed benchmark guides match their bundled files; Markdown and JSON CLI reads passed",
  );
  const page = await fetch(info.url);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /<html/);
  const assets = [...html.matchAll(/(?:src|href)="(\/assets\/[^" ]+)"/g)];
  assert.ok(assets.length > 0, "bundled Web assets must be referenced");
  for (const asset of assets) assert.equal((await fetch(`${info.url}${asset[1]}`)).status, 200);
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
