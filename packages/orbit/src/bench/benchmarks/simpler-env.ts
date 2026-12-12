import type { SupportedBenchmark } from "../../contracts/index.ts";
import { checked, group, native, nativeDocs, nativeRoute } from "./shared.ts";

export const simplerEnv: Omit<SupportedBenchmark, "registrationNames"> = {
  id: "simpler-env",
  name: "SimplerEnv",
  description:
    "Evaluate robot manipulation with Google Robot and WidowX in fixed simulation recipes and scene grids.",
  taxonomyGroups: [
    group("Native robot tasks with proprioception", native),
    group("RT-1 and Octo paper sweeps", { ...native, modalities: ["text", "image"] }),
    group("WidowX RGB224 visual-matching recipe", {
      ...native,
      modalities: ["text", "image"],
    }),
  ],
  integrations: [
    nativeRoute(
      "Octo and RT-1 scene grids with native RGB, policy termination and separate task scores. GR00T grids and prepackaged tasks remain available.",
      "examples/bench-adapters/embodied/benchmarks/simpler-env/README.md",
    ),
  ],
  verification: checked(
    "Native checks and selected GR00T episodes passed. Octo and RT-1 grids have plan checks only.",
    nativeDocs,
  ),
  suites: ["Google Robot", "WidowX", "Prepackaged", "Visual matching", "Variant aggregation"],
};
