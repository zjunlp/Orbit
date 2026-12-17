import type { PreparationResource, SupportedBenchmark } from "../../../contracts/index.ts";
import { harborPython, type RecipeDefinition } from "../recipe.ts";
import { checked, group, route, workspace } from "./shared.ts";

export const terminalBench4: Omit<SupportedBenchmark, "registrationNames"> = {
  id: "terminal-bench-4",
  name: "Terminal-Bench 4",
  description:
    "Terminal tasks with executable verification. Preparation uses the 4.1.1 release from Harbor Hub.",
  taxonomyGroups: [group("Terminal tasks", { ...workspace, scoringEvidence: ["artifact"] })],
  integrations: [
    route(
      "Harbor format",
      "docs/guides/benchmark-resources.md",
      "Supported task subset includes compose services; unsupported task conditions remain explicit.",
      "harbor",
    ),
  ],
  verification: checked(
    "Harbor Hub revision 6. Preparation checks all 66 task packages and the official configuration. Two tasks admit only controls. Earlier Git controls used different task contents.",
    "docs/tasks/20261217-swe-tb411.md",
  ),
  suites: ["4.1.1 (Harbor Hub revision 6)"],
};

export const terminalBenchHub: PreparationResource = {
  id: "hub",
  kind: "harbor",
  access: "public",
  url: "https://hub.harborframework.com/orgs/terminal-bench/datasets/terminal-bench/6/tasks",
  label: "Terminal-Bench 4.1.1 (Harbor Hub revision 6)",
  revision: "6",
  sha256: "bdba8bc617c2c6564db8745ace4339142e1a2c72d134ac7573d806be98980aa6",
  instructions:
    "Download with the official Harbor Python or reuse a complete Hub export including official-config.yaml.",
};

export const terminalBench4Recipe: RecipeDefinition = {
  adapter: "harbor",
  fields: [harborPython],
  resources: [terminalBenchHub],
  path: "{hub}",
  guide: "docs/guides/benchmark-resources.md",
};
