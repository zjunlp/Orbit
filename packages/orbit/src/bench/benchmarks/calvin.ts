import type { SupportedBenchmark } from "../../contracts/index.ts";
import { checked, group, native, nativeRoute } from "./shared.ts";

export const calvin: Omit<SupportedBenchmark, "registrationNames"> = {
  id: "calvin",
  name: "CALVIN",
  description: "Evaluate chains of five language instructions in the held-out scene D environment.",
  taxonomyGroups: [
    group("Scene D instruction sequences", {
      ...native,
      targets: ["control", "instruction-following", "generalization"],
    }),
  ],
  integrations: [
    nativeRoute(
      "1,000 five-instruction sequences with 360 controls per instruction. The RLinf recipe allows 480.",
      "examples/bench-adapters/embodied/benchmarks/calvin/README.md",
    ),
  ],
  verification: checked(
    "Original and RLinf catalogs matched. One 360-step timeout passed CPU verification with software rendering. Earlier π₀.₅ runs used 480 steps per instruction.",
    "docs/tasks/20261212-embodied-evaluation-alignment.md",
  ),
  suites: ["ABC→D", "D→D", "ABCD→D"],
};
