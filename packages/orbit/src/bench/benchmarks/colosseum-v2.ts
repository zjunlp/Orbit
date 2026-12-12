import type { SupportedBenchmark } from "../../contracts/index.ts";
import { checked, group, native, nativeRoute } from "./shared.ts";

export const colosseumV2: Omit<SupportedBenchmark, "registrationNames"> = {
  id: "colosseum-v2",
  name: "Colosseum V2",
  description:
    "Evaluate manipulation under visual, language and physical perturbations in ManiSkill.",
  taxonomyGroups: [
    group("Unperturbed single-arm and bimanual tasks", native),
    group("Perturbed single-arm and bimanual tasks", {
      ...native,
      targets: ["control", "robustness"],
    }),
  ],
  integrations: [
    nativeRoute(
      "28 tasks and 21 presets yield 518 applicable pairs. Each uses 200 episodes. The paper compares perturbations to tasks scoring at least 10% without perturbations.",
      "examples/bench-adapters/embodied/benchmarks/colosseum-v2/README.md",
    ),
  ],
  verification: checked(
    "Both control profiles passed full-horizon fixed-action native comparisons. Four tasks require additional PartNet models.",
    "docs/tasks/20261110-colosseum-v2.md",
  ),
  suites: ["Single-arm", "Bimanual"],
};
