import type { SupportedBenchmark } from "../../contracts/index.ts";
import { checked, group, native, nativeRoute } from "./shared.ts";

export const metaworld: Omit<SupportedBenchmark, "registrationNames"> = {
  id: "metaworld",
  name: "Meta-World",
  description: "Evaluate Sawyer manipulation across the native MT50 task set.",
  taxonomyGroups: [
    group("MT50 state and task identity", { ...native, modalities: ["structured-data"] }),
    group("Visual MT50 and RLinf MT1", native),
  ],
  integrations: [
    nativeRoute(
      "Meta-World 3.1.2 MT50 with 50 episodes per task and 500 controls each. Visual MT50 and 160-step RLinf MT1 are separate profiles.",
      "examples/bench-adapters/embodied/benchmarks/tabletop/README.md",
    ),
  ],
  verification: checked(
    "3.1.2 CPU resets, software rendering and controls passed for all 50 tasks. A scripted reach and a timeout passed verification. Full policy results remain unverified.",
    "docs/tasks/20261212-embodied-evaluation-alignment.md",
  ),
  suites: ["MT50", "MT50 visual", "RLinf MT1"],
};
