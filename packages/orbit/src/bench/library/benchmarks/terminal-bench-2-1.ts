import type { PreparationResource, SupportedBenchmark } from "../../../contracts/index.ts";
import { harborPython, type RecipeDefinition } from "../recipe.ts";
import { checked, group, route, workspace } from "./shared.ts";

export const terminalBench21: Omit<SupportedBenchmark, "registrationNames"> = {
  id: "terminal-bench-2-1",
  name: "Terminal-Bench 2.1",
  description:
    "Single-step terminal tasks with executable verifiers from the Terminal-Bench 2.1 release.",
  taxonomyGroups: [group("Terminal tasks", { ...workspace, scoringEvidence: ["artifact"] })],
  integrations: [
    route(
      "Harbor format",
      "docs/guides/benchmark-resources.md",
      "The official Harbor Trial executes each selected task. Review network requirements and cache the declared Docker tags before running.",
      "harbor",
    ),
  ],
  verification: checked(
    "Preparation checks all 89 task packages against Harbor Hub revision 6. The release uses tagged images. Package verification does not pin image contents.",
    "docs/tasks/20261218-tb21-rsi.md",
  ),
  suites: ["2.1 (Harbor Hub revision 6)"],
};

export const terminalBench21Hub: PreparationResource = {
  id: "hub",
  kind: "harbor",
  access: "public",
  url: "https://hub.harborframework.com/orgs/terminal-bench/datasets/terminal-bench-2-1/6/tasks",
  label: "Terminal-Bench 2.1 (Harbor Hub revision 6)",
  revision: "6",
  sha256: "7d7bdc1cbedad549fc1140404bd4dc45e5fd0ea7c4186773687d177ad3a0699a",
  instructions:
    "Download with the official Harbor Python or reuse the complete Terminal-Bench 2.1 Hub export.",
};

export const terminalBench21Recipe: RecipeDefinition = {
  adapter: "harbor",
  fields: [harborPython],
  resources: [terminalBench21Hub],
  path: "{hub}",
  guide: "docs/guides/benchmark-resources.md",
};
