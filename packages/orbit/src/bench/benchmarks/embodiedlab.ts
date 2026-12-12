import type { SupportedBenchmark } from "../../contracts/index.ts";
import { adapter, checked, group, route } from "./shared.ts";

export const embodiedlab: Omit<SupportedBenchmark, "registrationNames"> = {
  id: "embodiedlab",
  name: "EmbodiedLab",
  description:
    "Evaluate agents performing robot-controlled scientific experiments and submitting evidenced results.",
  taxonomyGroups: [
    group("Scientific experiments with T0 robot control", {
      domains: ["science", "robotics"],
      taskTypes: ["experimentation", "analysis", "manipulation"],
      targets: ["knowledge", "tool-use", "control"],
      modalities: ["text", "image", "structured-data"],
      interfaces: ["terminal", "file-edit", "physical-control"],
      platforms: ["simulation"],
      world: ["controlled"],
      feedback: ["step"],
      participants: [],
      scoringEvidence: ["artifact", "trajectory"],
      scoringMethods: ["rule-check"],
    }),
  ],
  integrations: [
    route(
      "Native experiment service adapter",
      adapter("embodiedlab"),
      "T0 covers 35 experiments in v0.2.1 and 30 in the paper release. Private grading records native success, process scores and optimization attainment. T1 and T2 remain unsupported.",
    ),
  ],
  verification: checked(
    "All 35 v0.2.1 registry entries and dev instances were checked on CPU. Calibration requires Isaac Sim 6.0.1 with compatible RTX rendering.",
    "docs/tasks/20261110-embodied-harness-benchmarks.md",
  ),
  suites: ["Mechanics", "Circuits", "Optics", "Thermal physics", "Chemistry"],
};
