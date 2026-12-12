import type { SupportedBenchmark } from "../../contracts/index.ts";
import { checked, group, native, nativeRoute } from "./shared.ts";

export const ebNavigation: Omit<SupportedBenchmark, "registrationNames"> = {
  id: "eb-navigation",
  name: "EB-Navigation",
  description:
    "Follow language instructions in AI2-THOR using the original first-person view or SeeNav's annotated dual view.",
  taxonomyGroups: [group("Vision-language navigation", { ...native, taskTypes: ["navigation"] })],
  integrations: [
    nativeRoute(
      "Five 60-episode subsets with separate success rates, a 20-action limit and automatic stopping within one meter.",
      "examples/bench-adapters/embodied/benchmarks/eb-navigation/README.md",
    ),
  ],
  verification: checked(
    "The SeeNav setup passed native reset and rendering on all 300 episodes. Sampled SeeNav and Qwen rollouts passed CPU verification. The first-person setup has separate CPU tests.",
    "docs/tasks/20261114-eb-navigation.md",
  ),
  suites: ["Base", "Common sense", "Complex instruction", "Visual appearance", "Long horizon"],
};
