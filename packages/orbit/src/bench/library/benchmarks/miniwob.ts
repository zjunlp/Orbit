import type { SupportedBenchmark } from "../../../contracts/index.ts";
import { direct, optionalImage, type RecipeDefinition, standardBuild } from "../recipe.ts";
import { adapter, browser, checked, group, route } from "./shared.ts";

export const miniwob: Omit<SupportedBenchmark, "registrationNames"> = {
  id: "miniwob",
  name: "MiniWoB++",
  description: "Complete browser interaction tasks from screenshots and native task instructions.",
  taxonomyGroups: [
    group("BrowserGym / CUA-Lite tasks", {
      ...browser,
      world: ["controlled"],
      scoringEvidence: ["final-state"],
      scoringMethods: ["rule-check"],
    }),
  ],
  integrations: [
    route(
      "BrowserGym adapter",
      adapter("browsergym"),
      "125 tasks with external/empty methods and GUI-capable CLI agents.",
      "native",
      { id: "browsergym" },
    ),
    route(
      "CUA-Lite adapter",
      adapter("cua-lite"),
      "Screenshot-only interaction with a separate step budget. CLI execution is restricted to calibrated tasks.",
      "native",
      { id: "cua-lite", preparation: "import" },
    ),
  ],
  verification: checked(
    "Native empty checks and selected screenshot-only agent tasks passed. Recipes and step budgets remain separate.",
    "docs/tasks/20261104-p6-cli-agent-bridge.md",
  ),
  suites: ["MiniWoB++ task catalog"],
};

export const miniwobRecipe: RecipeDefinition = {
  ...direct(
    "Farama-Foundation/miniwob-plusplus",
    "7fd85d71a4b60325c6585396ec4f48377d049838",
    "browsergym",
    { image: "{image}" },
  ),
  fields: [optionalImage],
  actions: standardBuild("browsergym"),
};
