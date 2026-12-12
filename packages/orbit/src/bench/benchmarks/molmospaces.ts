import type { SupportedBenchmark } from "../../contracts/index.ts";
import { checked, group, native, nativeRoute } from "./shared.ts";

export const molmospaces: Omit<SupportedBenchmark, "registrationNames"> = {
  id: "molmospaces",
  name: "MolmoSpaces-Bench",
  description: "Evaluate DROID manipulation across frozen indoor scenes and object configurations.",
  taxonomyGroups: [group("Indoor manipulation", native)],
  integrations: [
    nativeRoute(
      "Four MS tracks and seven MolmoBot v2 conditions with separate final-frame and any-frame success rates. Pi stops at first success by default.",
      "examples/bench-adapters/embodied/benchmarks/molmospaces/README.md",
    ),
  ],
  verification: checked(
    "Plans cover 3,915 MS episodes and 7,000 MolmoBot v2 condition runs. Sampled native resets and controls passed on all eleven tracks.",
    "docs/tasks/20261113-molmobot-v2.md",
  ),
  suites: [
    "Pick-v1.1",
    "PnP-v1",
    "Open-v1",
    "Close-v1",
    "Pick-v1.5",
    "Pick-v2-classic",
    "Pick-v2-filament",
    "Pick-v2-rand-cam",
    "PnP-v2",
    "PnP-next-to-v2",
    "PnP-color-v2",
  ],
};
