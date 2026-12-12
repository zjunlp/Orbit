import type { SupportedBenchmark } from "../../contracts/index.ts";
import { adapter, checked, group, route, workspace } from "./shared.ts";

export const rleBench: Omit<SupportedBenchmark, "registrationNames"> = {
  id: "rle-bench",
  name: "RLE-Bench",
  description: "Evaluate coding agents on robotic engineering, control and design tasks.",
  taxonomyGroups: [
    group("Robotic engineering workflows", {
      ...workspace,
      domains: ["robotics"],
      taskTypes: ["implementation", "experimentation", "optimization"],
      targets: ["planning", "tool-use", "control"],
      platforms: ["simulation"],
      world: ["controlled"],
      scoringEvidence: ["artifact"],
      participants: [],
      scoringMethods: ["execution-test"],
    }),
  ],
  integrations: [
    route(
      "Native Harbor bridge",
      adapter("rle-bench"),
      "Orbit can plan 46 of 51 tasks with prepared assets and images. Task 05 needs unsupported container restrictions and task 09 lacks grader isolation. Results are grouped by family.",
    ),
  ],
  verification: checked(
    "All 51 original tasks were generated and 46 plans checked with placeholder image IDs. Native empty and reference calibration passed on task08. Other native environments remain unverified.",
    "docs/tasks/20261110-embodied-harness-benchmarks.md",
  ),
  suites: ["Robot perception", "Policy learning", "Control", "Robot design"],
};
