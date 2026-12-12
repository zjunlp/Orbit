import type { SupportedBenchmark } from "../../contracts/index.ts";
import { checked, group, native, nativeDocs, nativeRoute } from "./shared.ts";

export const vlabench: Omit<SupportedBenchmark, "registrationNames"> = {
  id: "vlabench",
  name: "VLABench",
  description:
    "Evaluate language-conditioned Franka manipulation with fixed scenes and open cross-task evaluation.",
  taxonomyGroups: [
    group("In-distribution, common-sense and seeded cross-task tracks", native),
    group("Cross-category and unseen-texture tracks", {
      ...native,
      targets: ["control", "generalization"],
    }),
    group("Semantic-instruction track", {
      ...native,
      targets: ["control", "instruction-following"],
    }),
  ],
  integrations: [
    nativeRoute(
      "Five fixed tracks with equal episode counts per task and a user-defined cross-task split.",
      "examples/bench-adapters/embodied/benchmarks/vlabench/README.md",
    ),
  ],
  verification: checked(
    "The released catalogs were checked. Earlier compatibility runs covered all six tracks and an OpenWAM episode.",
    nativeDocs,
  ),
  suites: [
    "In distribution",
    "Cross category",
    "Common sense",
    "Semantic instruction",
    "Cross task",
    "Unseen texture",
  ],
};
