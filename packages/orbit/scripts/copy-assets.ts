// Package the Web UI and the canonical skills alongside the compiled entrypoints.
import { chmodSync, cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { build } from "tsdown";
import {
  preparationDefinition,
  preparationRecipes,
} from "../src/bench/library/preparation-recipes.ts";
import { VERSION } from "../src/lib/version.ts";

const pkg = join(import.meta.dirname, "..");
const from = join(pkg, "../web/dist");
const to = join(pkg, "dist/web");
if (!existsSync(join(from, "index.html"))) {
  console.error("copy-assets: packages/web/dist is missing; run `pnpm build` at the repo root");
  process.exit(1);
}
rmSync(to, { recursive: true, force: true });
cpSync(from, to, { recursive: true });
cpSync(join(pkg, "../../LICENSE"), join(pkg, "LICENSE"));
rmSync(join(pkg, "dist/assets"), { recursive: true, force: true });
cpSync(join(pkg, "assets"), join(pkg, "dist/assets"), { recursive: true });
const integrations = join(pkg, "../../integrations/rsi/orbit_rsi");
if (existsSync(integrations)) {
  cpSync(integrations, join(pkg, "dist/assets/python/orbit_rsi"), {
    recursive: true,
    filter: (path) => !path.includes("__pycache__") && !path.endsWith(".pyc"),
  });
}
const plugin = join(pkg, "../../plugin");
rmSync(join(pkg, "dist/plugin/skills"), { recursive: true, force: true });
cpSync(join(plugin, "skills"), join(pkg, "dist/plugin/skills"), { recursive: true });
cpSync(join(plugin, "cordis.patch.yml"), join(pkg, "dist/plugin/cordis.patch.yml"));
// One relocatable CLI for SSH workers, with no package manager on the target.
await build({
  config: false,
  entry: { worker: join(pkg, "src/bin.ts") },
  outDir: join(pkg, "dist"),
  format: "esm",
  platform: "node",
  target: "node24",
  define: { ORBIT_BUNDLED_VERSION: JSON.stringify(VERSION) },
  deps: { alwaysBundle: [/^[^./]/], onlyBundle: false },
  outputOptions: { codeSplitting: false },
  dts: false,
  clean: false,
});
const examples = join(pkg, "../../examples");
await build({
  config: false,
  entry: {
    "bench-assets/examples/bench-adapters/harbor-suites/adapter": join(
      examples,
      "bench-adapters/harbor-suites/adapter.ts",
    ),
  },
  outDir: join(pkg, "dist"),
  format: "esm",
  platform: "node",
  target: "node24",
  dts: false,
  clean: false,
});
for (const directory of ["bench-adapters", "sdk", "tools", "bench-manifests"]) {
  if (!existsSync(join(examples, directory))) continue;
  cpSync(join(examples, directory), join(pkg, "dist/bench-assets/examples", directory), {
    recursive: true,
    filter: (path) =>
      !path.includes("__pycache__") && !path.endsWith(".pyc") && !path.includes("/node_modules/"),
  });
}
for (const path of new Set(
  preparationRecipes().map((recipe) => preparationDefinition(recipe.id).guide),
)) {
  if (!path) throw new Error("Every preparation recipe must declare a bundled guide");
  const destination = join(pkg, "dist/bench-assets", path);
  mkdirSync(dirname(destination), { recursive: true });
  cpSync(join(pkg, "../..", path), destination);
}
chmodSync(join(pkg, "dist/bench-assets/examples/bench-adapters/harbor-suites/adapter.mjs"), 0o755);
console.log("copy-assets: Web, plugins and benchmark preparation assets ready");
