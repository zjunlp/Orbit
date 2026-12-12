import type { SupportedBenchmark } from "../../contracts/index.ts";
import { checked, group, native, nativeRoute } from "./shared.ts";

export const liberoMem: Omit<SupportedBenchmark, "registrationNames"> = {
  id: "libero-mem",
  name: "LIBERO-Mem",
  description:
    "Evaluate memory-dependent ordered manipulation with native subgoal progression and alternative valid branches.",
  taxonomyGroups: [
    group("Ordered manipulation tasks", { ...native, targets: ["control", "memory"] }),
  ],
  integrations: [
    nativeRoute(
      "Ten ordered tasks with separate seen and unseen splits of 20 demonstrations each. The task mean measures ordered progress. Full success is checked at each demonstration’s horizon.",
      "examples/bench-adapters/embodied/benchmarks/libero-mem/README.md",
    ),
  ],
  verification: checked(
    "The earlier VoLoAgent timing passed reset, control and sampled model checks. Full-suite model evaluation on the demonstration budgets remains pending.",
    "docs/tasks/20261114-libero-mem.md",
  ),
  suites: ["Ordered manipulation (10 tasks)"],
};
