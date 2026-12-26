import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { assetFilter, checkPackageFiles } from "../packages/orbit/scripts/package-files.ts";

const root = resolve(import.meta.dirname, "..");
const source = join(root, "packages/orbit");
const manifest = JSON.parse(readFileSync(join(source, "package.json"), "utf8"));
const temp = mkdtempSync(join(tmpdir(), "orbit-python-build-"));
const project = join(temp, "python");
const payload = join(project, "orbit_cli/_payload");

function run(command: string, args: string[], cwd = root): string {
  const result = spawnSync(command, args, {
    cwd,
    // The payload version check must not read the maintainer's Orbit configuration.
    env: { ...process.env, ORBIT_HOME: join(temp, "home"), ORBIT_DATA: join(temp, "data") },
    encoding: "utf8",
    timeout: 180_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command}: ${result.stderr}\n${result.stdout}`);
  return result.stdout.trim();
}

function checkPayload(directory: string) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    // Dependency CLI shims are not used by Orbit and may contain absolute build paths.
    if (entry.name === ".bin" || entry.name === "__pycache__" || entry.name.endsWith(".pyc")) {
      rmSync(path, { recursive: true, force: true });
      continue;
    }
    assert(!entry.isSymbolicLink(), `Python packages cannot preserve runtime symlinks: ${path}`);
    assert(!entry.name.endsWith(".node"), `Native dependencies need platform wheels: ${path}`);
    if (entry.isDirectory()) checkPayload(path);
    else {
      const file = relative(payload, path);
      // Apply the npm release allowlist to Orbit's files in both the sdist and wheel.
      if (!file.startsWith("node_modules/")) checkPackageFiles([`package/${file}`]);
    }
  }
}

try {
  assert(existsSync(join(source, "dist/cli.mjs")), "Build Orbit first with pnpm pack:python");
  cpSync(join(root, "packages/python"), project, { recursive: true, filter: assetFilter(root) });
  cpSync(join(root, "LICENSE"), join(project, "LICENSE"));
  // Deploy uses the workspace lockfile; hoisting avoids wheel-incompatible pnpm symlinks.
  run("pnpm", [
    "--filter",
    "@zjunlp/orbit",
    "deploy",
    "--prod",
    "--offline",
    "--ignore-scripts",
    "--config.inject-workspace-packages=true",
    "--config.node-linker=hoisted",
    "--config.package-import-method=copy",
    "--store-dir",
    run("pnpm", ["store", "path", "--silent"]),
    payload,
  ]);
  const packaged = JSON.parse(readFileSync(join(payload, "package.json"), "utf8"));
  packaged.exports = manifest.publishConfig.exports;
  writeFileSync(join(payload, "package.json"), `${JSON.stringify(packaged, null, 2)}\n`);
  for (const file of [
    "dist/cli.mjs",
    "dist/web/index.html",
    "dist/web/THIRD_PARTY_LICENSES.md",
    "LICENSE",
  ])
    assert(existsSync(join(payload, file)), `Missing Python payload: ${file}`);
  for (const file of [
    "pnpm-lock.yaml",
    "node_modules/.pnpm",
    "node_modules/.modules.yaml",
    "node_modules/.pnpm-workspace-state-v1.json",
  ])
    rmSync(join(payload, file), { recursive: true, force: true });
  checkPayload(payload);
  assert.equal(
    run(process.execPath, [join(payload, "dist/cli.mjs"), "--version"]),
    manifest.version,
  );
  const metadata = readFileSync(join(project, "pyproject.toml"), "utf8");
  const nodeRange = manifest.engines.node.replaceAll(" ", ",");
  assert(
    metadata.includes(`nodejs-wheel-binaries${nodeRange}`),
    "Python and npm Node requirements must match",
  );
  console.log(
    run(process.env.PYTHON ?? "python3", [
      "-m",
      "build",
      "--sdist",
      "--wheel",
      "--outdir",
      join(root, "dist/python"),
      project,
    ]),
  );
} finally {
  rmSync(temp, { recursive: true, force: true });
}
