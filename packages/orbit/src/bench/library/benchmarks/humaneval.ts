import type { SupportedBenchmark } from "../../../contracts/index.ts";
import { direct, type RecipeDefinition } from "../recipe.ts";
import { checked, group, route } from "./shared.ts";

export const humaneval: Omit<SupportedBenchmark, "registrationNames"> = {
  id: "humaneval",
  name: "HumanEval",
  description: "Generate Python functions from specifications and check them with execution tests.",
  taxonomyGroups: [
    group("Function generation", {
      domains: ["software"],
      taskTypes: ["implementation"],
      modalities: ["text"],
      interfaces: ["response"],
      platforms: ["software-system"],
      world: ["controlled"],
      feedback: ["none"],
      participants: [],
      scoringEvidence: ["artifact"],
      scoringMethods: ["execution-test"],
    }),
  ],
  integrations: [
    route(
      "HumanEval adapter",
      "examples/bench-adapters/humaneval/adapter.py",
      "164 Python tasks with oracle and empty controls. Separate external variants for model completions or single-question text source candidates.",
    ),
  ],
  verification: checked(
    "Reference and empty checks passed; this is integration validation, not a model leaderboard result.",
    "docs/tasks/20261105-samples-c1-c7.md",
  ),
  suites: ["Python function completion"],
};

export const humanevalRecipe: RecipeDefinition = {
  ...direct("openai/human-eval", "312c5e5532f0e0470bf47f77a6243e02a61da530", "humaneval"),
  path: "{source}/data",
  fields: [
    {
      id: "variant",
      label: "Subject protocol",
      kind: "text",
      required: false,
      help: "Use model (default) for completions, or text for single-question source candidates. Use separate registration names for each.",
    },
  ],
};
