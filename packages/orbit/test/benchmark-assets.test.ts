import { EventEmitter } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { officialSolve, runnerScript } from "../src/bench/adapters/harbor/official-runtime.ts";
import { BenchmarkPreparation } from "../src/bench/library/preparation.ts";
import {
  assertOutsideBundle,
  preparationAsset,
  preparationBundle,
} from "../src/bench/library/preparation-recipes.ts";
import { prepareResources } from "../src/bench/library/preparation-worker.ts";
import { PreparationInput } from "../src/contracts/index.ts";
import * as installation from "../src/lib/package.ts";

let project: string;
beforeEach(() => {
  project = realpathSync(mkdtempSync(join(tmpdir(), "orbit benchmark assets-")));
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(project, { recursive: true, force: true });
});

const human = "examples/bench-adapters/humaneval";
const runner = "assets/python/orbit_harbor_trial.py";

function write(file: string, content = "# fixture") {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

// Only the location of the emitting module is substituted. All files are inert.
function layout(entry: string) {
  const module = join(project, entry);
  mkdirSync(dirname(module), { recursive: true });
  const paths = installation.packageLayout(module);
  vi.spyOn(installation, "packageLayout").mockReturnValue(paths);
  return paths;
}

it.each(["node_modules/@zjunlp/orbit/dist", "site-packages/orbit_cli/_payload/dist"])(
  "keeps guides, download protection and the Harbor runner local to %s",
  (dir) => {
    const paths = layout(join(dir, "chunk.mjs"));
    write(join(project, human, "adapter.py"));
    write(join(project, human, "README.md"), "unrelated project");
    write(join(project, runner));
    const guide = join(paths.benchmarks, human, "README.md");
    write(guide, "installed guide");
    // Guide lookup needs no Run or store. Only the constructor's event source is a double.
    const preparation = new BenchmarkPreparation({
      runs: new EventEmitter(),
    } as unknown as ConstructorParameters<typeof BenchmarkPreparation>[0]);
    expect(preparationBundle()).toBe(paths.benchmarks);
    expect(preparation.guide("humaneval").markdown).toBe("installed guide");
    expect(() => preparationAsset(`${human}/adapter.py`)).toThrow("Reinstall");
    rmSync(guide);
    expect(() => preparation.guide("humaneval")).toThrow("Reinstall");
    expect(() => assertOutsideBundle(join(project, "data"))).not.toThrow();
    const alias = join(project, "alias");
    symlinkSync(paths.root, alias);
    expect(() => assertOutsideBundle(join(alias, "data"))).toThrow("outside the Orbit");

    const staging = join(project, "staging");
    expect(() =>
      officialSolve({} as never, { trial: { method: { agent: "empty" }, staging } } as never, {
        harborPython: "/fixture/python",
      }),
    ).toThrow("Reinstall");
    expect(existsSync(staging)).toBe(false);
    const local = join(paths.dist, runner);
    write(local);
    expect(runnerScript()).toBe(local);
    rmSync(local);
    symlinkSync(join(project, runner), local);
    expect(() => runnerScript()).toThrow("Reinstall");
  },
);

it.each(["bench-assets/packages/orbit/src/lib/package.ts", "orbit/dist/chunk.mjs"])(
  "uses the adapter format and ownership boundary for %s",
  async (entry) => {
    const paths = layout(entry);
    const owned = paths.source ? paths.benchmarks : paths.root;
    const adapter = "examples/bench-adapters/harbor-suites/adapter.ts";
    const ts = join(paths.benchmarks, adapter);
    const js = ts.replace(/\.ts$/, ".mjs");
    write(ts);
    write(js);
    const plan = {
      family: "wandr",
      directory: join(project, "data"),
      input: PreparationInput.parse({}),
    };
    const prepare = () => prepareResources(plan, { resources: [], adapter, path: "{directory}" });
    expect(() => assertOutsideBundle(plan.directory)).not.toThrow();
    expect(() => assertOutsideBundle(join(owned, "data"))).toThrow("outside the Orbit");
    const expected = paths.source ? ts : js;
    expect((await prepare()).definitions[0]?.adapter).toBe(expected);
    const metadata = join(dirname(expected), "resources.json");
    write(join(project, "resources.json"), "{}");
    symlinkSync(join(project, "resources.json"), metadata);
    await expect(prepare()).rejects.toThrow("resources.json");
    rmSync(metadata);
    rmSync(expected);
    await expect(prepare()).rejects.toThrow("Reinstall");
  },
);

it("rejects missing or redirected bundle inputs before invoking a preparation helper", async () => {
  const paths = layout("orbit/dist/chunk.mjs");
  write(join(project, human, "adapter.py"));
  expect(() => preparationBundle()).toThrow("Reinstall");
  mkdirSync(paths.benchmarks);
  symlinkSync(join(project, "examples"), join(paths.benchmarks, "examples"));
  expect(() => preparationAsset(`${human}/adapter.py`)).toThrow("Reinstall");
  const action = { label: "Fixture", argv: ["unused", `{bundle}/${human}/adapter.py`] };
  await expect(
    prepareResources(
      { family: "humaneval", directory: join(project, "data"), input: PreparationInput.parse({}) },
      { resources: [], actions: [action] },
    ),
  ).rejects.toThrow("Reinstall");
});
