import type { SupportedBenchmark } from "../../contracts/index.ts";
import { checked, group, native, nativeRoute } from "./shared.ts";

export const maniskill3: Omit<SupportedBenchmark, "registrationNames"> = {
  id: "maniskill3",
  name: "ManiSkill3",
  description:
    "Evaluate manipulation tasks across a native tabletop catalog and the RLinf Plate-25 recipe.",
  taxonomyGroups: [
    group("Plate-25 and visual tabletop profiles", {
      ...native,
      modalities: ["text", "image"],
    }),
    group("Tabletop profiles with target coordinates", {
      ...native,
      modalities: ["text", "image", "structured-data"],
    }),
  ],
  integrations: [
    nativeRoute(
      "20 tabletop tasks in 11 profiles and RLinf Plate-25. Both report success once and success at the time limit.",
      "examples/bench-adapters/embodied/benchmarks/tabletop/README.md",
    ),
  ],
  verification: checked(
    "Earlier native checks covered 18 tabletop tasks and Plate-25. Full-horizon runs, AssemblingKits and TurnFaucet need validation.",
    "docs/tasks/20261109-embodied-benchmark-coverage.md",
  ),
  suites: ["Plate-25 (RLinf)", "Native tabletop profiles"],
};
