import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  preparationIntegrations,
  resolvePreparation,
} from "../src/bench/library/preparation-plan.ts";
import {
  preparationDefinition,
  preparationRecipes,
} from "../src/bench/library/preparation-recipes.ts";
import { prepareResources } from "../src/bench/library/preparation-worker.ts";
import { PreparationInput } from "../src/contracts/index.ts";

it("keeps model completions as the default and opts into a separate HumanEval source candidate", async () => {
  const family = "humaneval";
  const recipe = preparationRecipes().find((r) => r.id === family);
  if (!recipe) throw new Error("Missing HumanEval recipe");
  recipe.integrations = preparationIntegrations.get(family);
  const directory = mkdtempSync(join(tmpdir(), "orbit-humaneval-fixture-"));
  const source = { ...preparationDefinition(family), path: "{directory}/data", resources: [] };
  const plan = (variant?: string) =>
    resolvePreparation(
      recipe,
      PreparationInput.parse({ values: variant ? { variant } : {} }),
      directory,
      [],
    );
  const prepare = async (variant?: string) => {
    const { input, preview } = plan(variant);
    expect(preview.pending).toEqual([]);
    expect(preview.fields).toContainEqual({
      id: "variant",
      source: variant ? "explicit" : "optional",
    });
    const result = await prepareResources({ family, directory, input }, source);
    return result.definitions[0];
  };
  try {
    expect(() => plan("workspace")).toThrow(/model or text/);
    const baseline = await prepare();
    expect(baseline?.config).toEqual({});
    expect(await prepare("model")).toEqual(baseline);
    const text = await prepare("text");
    expect(text?.config).toEqual({ variant: "text" });
    expect(text?.labels?.identity?.variant).toBe("text");
    expect(text?.path).toBe(baseline?.path);
    expect(text?.adapter).toBe(baseline?.adapter);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it("checks offline Harbor export integrity, interrupted downloads and image inventories", () => {
  execFileSync(
    "python3",
    ["-B", join(import.meta.dirname, "../../../scripts/test_terminal_bench_4.py")],
    {
      stdio: "pipe",
    },
  );
});

it("keeps original task roots and optional image reuse in family-owned recipes", () => {
  expect(preparationDefinition("terminal-bench-4")).toMatchObject({
    adapter: "harbor",
    path: "{hub}",
    fields: [{ id: "harborPython", required: true }],
    resources: [
      { id: "hub", kind: "harbor", revision: "6", sha256: expect.stringMatching(/^[a-f0-9]{64}$/) },
    ],
  });
  expect(preparationDefinition("terminal-bench-science")).toMatchObject({
    adapter: "harbor",
    path: "{source}/tasks",
    fields: [{ id: "harborPython", required: true }],
    resources: [{ id: "source", kind: "git", revision: expect.stringMatching(/^[a-f0-9]{40}$/) }],
  });
  expect(preparationDefinition("miniwob")).toMatchObject({
    adapter: "examples/bench-adapters/browsergym/adapter.py",
    fields: [{ id: "image", required: false }],
    actions: [{ unless: "image" }, { unless: "image", capture: "image" }],
  });
});
