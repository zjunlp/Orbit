import type { SupportedBenchmark } from "../../contracts/index.ts";
import { checked, group, native, nativeRoute } from "./shared.ts";

export const behavior1k: Omit<SupportedBenchmark, "registrationNames"> = {
  id: "behavior-1k",
  name: "BEHAVIOR-1K",
  description: "Evaluate native R1Pro policies on household activities in OmniGibson.",
  taxonomyGroups: [group("Native household manipulation", native)],
  integrations: [
    nativeRoute(
      "The 2026 R1Pro public score covers 100 tasks × 10 instances on v3.9.3-post1. Requires licensed data and an RTX runtime. Public instances 10–19 are for local testing.",
      "examples/bench-adapters/embodied/benchmarks/behavior-1k/README.md",
    ),
  ],
  verification: checked(
    "Source, frozen-instance and evidence checks; native physics calibration remains pending.",
    "docs/tasks/20261113-behavior-robotagent.md",
  ),
  suites: ["2026 R1Pro public test"],
};
