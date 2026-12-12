import type { SupportedBenchmark } from "../../contracts/index.ts";
import { checked, group, native, nativeDocs, nativeRoute } from "./shared.ts";

export const liberoPlus: Omit<SupportedBenchmark, "registrationNames"> = {
  id: "libero-plus",
  name: "LIBERO-Plus",
  description:
    "Measure manipulation robustness across 10,030 variants and seven perturbation categories.",
  taxonomyGroups: [group("LIBERO robustness", { ...native, targets: ["control", "robustness"] })],
  integrations: [
    nativeRoute(
      "Four native suites with one trial per variant. The pooled registration reports seven perturbation groups and a sample-weighted total.",
      "examples/bench-adapters/embodied/benchmarks/libero-plus/README.md",
    ),
  ],
  verification: checked(
    "The full reset catalog was checked. Native samples span all seven perturbations, and two OFT episodes passed.",
    nativeDocs,
  ),
  suites: ["Spatial", "Object", "Goal", "Long"],
};
