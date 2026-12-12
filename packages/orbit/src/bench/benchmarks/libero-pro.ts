import type { SupportedBenchmark } from "../../contracts/index.ts";
import { checked, group, native, nativeRoute } from "./shared.ts";

export const liberoPro: Omit<SupportedBenchmark, "registrationNames"> = {
  id: "libero-pro",
  name: "LIBERO-PRO",
  description:
    "Evaluate manipulation across object, position, language, task and environment perturbations.",
  taxonomyGroups: [
    group("Task and instruction robustness", { ...native, targets: ["control", "robustness"] }),
  ],
  integrations: [
    nativeRoute(
      "The initial release includes 16 groups with published task and reset files plus four generated Environment groups. Each group has 500 trials.",
      "examples/bench-adapters/embodied/benchmarks/libero-pro/README.md",
    ),
  ],
  verification: checked(
    "The generated recipe passed reset and control checks on 200 entries. The published recipe has 160 task and reset pairs with 50 states each.",
    "docs/tasks/20261110-libero-pro.md",
  ),
  suites: ["Spatial", "Object", "Goal", "Long"],
};
