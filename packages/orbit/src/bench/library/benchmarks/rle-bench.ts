import type { SupportedBenchmark } from "../../../contracts/index.ts";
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
      "All 51 workflows remain visible; the official Trial requires prepared solver and verifier image pins. Preparation covers tasks 07 and 08. Task 09 lacks native grader isolation; other unsupported runtime conditions remain explicit.",
      "harbor-bridge",
    ),
  ],
  verification: checked(
    "Official Trials met the native reference floor and empty expectation on task08 with independent verification. Task07 and full-suite equivalence remain unverified.",
    "docs/tasks/20261214-harbor-migration.md",
  ),
  suites: ["Robot perception", "Policy learning", "Control", "Robot design"],
};
