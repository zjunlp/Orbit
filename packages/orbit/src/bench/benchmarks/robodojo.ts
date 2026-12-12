import type { SupportedBenchmark } from "../../contracts/index.ts";
import { checked, group, native, nativeRoute } from "./shared.ts";

export const robodojo: Omit<SupportedBenchmark, "registrationNames"> = {
  id: "robodojo",
  name: "RoboDojo",
  description: "Evaluate dual-arm manipulation in the official Isaac Sim task environments.",
  taxonomyGroups: [group("Native simulated manipulation", native)],
  integrations: [
    nativeRoute(
      "ARX-X5 uses 54 task entries, three seed partitions and 6,300 accepted episodes. The report merges random variants and weights five capabilities equally.",
      "examples/bench-adapters/embodied/benchmarks/robodojo/README.md",
    ),
  ],
  verification: checked(
    "The updated source, dependency manifest and 8,070 layout identities were checked on CPU. Native hold-control and rescore checks used the earlier profile. The updated simulator remains unverified.",
    "docs/tasks/20261109-robodojo-robolab.md",
  ),
  suites: ["Native simulation tasks"],
};
