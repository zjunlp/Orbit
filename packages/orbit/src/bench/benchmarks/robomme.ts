import type { SupportedBenchmark } from "../../contracts/index.ts";
import { checked, group, native, nativeRoute } from "./shared.ts";

export const robomme: Omit<SupportedBenchmark, "registrationNames"> = {
  id: "robomme",
  name: "RoboMME",
  description: "Evaluate robot memory in native Panda manipulation tasks.",
  taxonomyGroups: [group("Robot memory", native)],
  integrations: [
    nativeRoute(
      "16 joint-angle tasks with 800 test and 320 OOD episodes. Optional demonstration history.",
      "examples/bench-adapters/embodied/benchmarks/robomme/README.md",
    ),
  ],
  verification: checked(
    "The original test recipe passed sampled native and checkpoint checks. OOD rollouts remain unverified.",
    "docs/tasks/20261116-robomme-hy-vla-motus.md",
  ),
  suites: ["Counting", "Permanence", "Reference", "Imitation"],
};
