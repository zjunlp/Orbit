import type { SupportedBenchmark } from "../../contracts/index.ts";
import { checked, group, native, nativeRoute } from "./shared.ts";

export const robolab: Omit<SupportedBenchmark, "registrationNames"> = {
  id: "robolab",
  name: "RoboLab",
  description: "Evaluate DROID manipulation in the official high-fidelity Isaac Lab environments.",
  taxonomyGroups: [group("Native DROID manipulation", native)],
  integrations: [
    nativeRoute(
      "RoboLab v0.3.3 covers 120 DROID tasks. Reports native episode success and separate progress metrics. Requires the pinned Isaac Sim runtime and assets.",
      "examples/bench-adapters/embodied/benchmarks/robolab/README.md",
    ),
  ],
  verification: checked(
    "The v0.3.3 catalog and published asset metadata were checked on CPU. Native hold controls, rescore and a successful replay were checked on the earlier profile. The updated simulator remains unverified.",
    "docs/tasks/20261109-robodojo-robolab.md",
  ),
  suites: ["Native DROID tasks"],
};
