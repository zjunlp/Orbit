import type { SupportedBenchmark } from "../../contracts/index.ts";
import { checked, group, native, nativeRoute } from "./shared.ts";

export const robomimic: Omit<SupportedBenchmark, "registrationNames"> = {
  id: "robomimic",
  name: "RoboMimic",
  description:
    "Evaluate policies on the five classic proficient-human manipulation tasks in robosuite.",
  taxonomyGroups: [
    group("Low-dimensional PH manipulation", {
      ...native,
      modalities: ["structured-data"],
    }),
    group("RGB PH manipulation", {
      ...native,
      modalities: ["image", "structured-data"],
    }),
  ],
  integrations: [
    nativeRoute(
      "PH tasks on robosuite 1.5.1. Evaluate low-dimensional and RGB profiles separately with 50 episodes per checkpoint.",
      "examples/bench-adapters/embodied/benchmarks/robomimic/README.md",
    ),
  ],
  verification: checked(
    "All five tasks passed native low-dimensional and RGB checks. Two published demonstrations replayed successfully.",
    "docs/tasks/20261110-robomimic.md",
  ),
  suites: ["Proficient Human (PH)", "Low-dimensional", "RGB"],
};
