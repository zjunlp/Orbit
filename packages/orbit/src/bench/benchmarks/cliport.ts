import type { SupportedBenchmark } from "../../contracts/index.ts";
import { checked, group, native, nativeRoute } from "./shared.ts";

export const cliport: Omit<SupportedBenchmark, "registrationNames"> = {
  id: "cliport",
  name: "CLIPort",
  description: "Evaluate RGB-D manipulation on CLIPort’s language and demonstration test splits.",
  taxonomyGroups: [
    group("Demonstration-conditioned test tasks", {
      ...native,
      modalities: ["image"],
      targets: ["control"],
    }),
    group("Seen language-conditioned test tasks", {
      ...native,
      modalities: ["text", "image"],
      targets: ["control"],
    }),
    group("Unseen language-conditioned test tasks", {
      ...native,
      modalities: ["text", "image"],
      targets: ["control", "generalization"],
    }),
  ],
  integrations: [
    nativeRoute(
      "18 language and 10 demonstration tasks with separate pick/place and push profiles. Each test task uses 100 episodes and mean cumulative reward.",
      "examples/bench-adapters/embodied/benchmarks/cliport/README.md",
    ),
  ],
  verification: checked(
    "The language split passed native replay and released-policy action checks. Demonstration checks include one native goal replay and reset checks with synthetic goals. Full seed catalogs and full-suite model statistics remain pending.",
    "docs/tasks/20261112-cliport.md",
  ),
  suites: [
    "Language test: pick/place (16 entries)",
    "Language test: push (2 entries)",
    "Demo test: pick/place (9 entries)",
    "Demo test: push (1 entry)",
  ],
};
