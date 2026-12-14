import type { SupportedBenchmark } from "../../../contracts/index.ts";
import { adapter, checked, group, route, workspace } from "./shared.ts";

export const researchclawbench: Omit<SupportedBenchmark, "registrationNames"> = {
  id: "researchclawbench",
  name: "ResearchClawBench",
  description:
    "Carry out scientific research and submit code, outputs and a report for rubric-based judging.",
  taxonomyGroups: [
    group("Natural-science research", {
      ...workspace,
      domains: ["science"],
      taskTypes: ["experimentation"],
      world: ["controlled"],
      participants: [],
      scoringEvidence: ["artifact"],
      scoringMethods: ["model-judge"],
    }),
    group("Mathematical research", {
      ...workspace,
      domains: ["mathematics"],
      taskTypes: ["experimentation"],
      world: ["controlled"],
      participants: [],
      scoringEvidence: ["artifact"],
      scoringMethods: ["model-judge"],
    }),
    group("Machine-learning research", {
      ...workspace,
      domains: ["machine-learning"],
      taskTypes: ["experimentation"],
      world: ["controlled"],
      participants: [],
      scoringEvidence: ["artifact"],
      scoringMethods: ["model-judge"],
    }),
  ],
  integrations: [
    route(
      "ResearchClawBench adapter",
      adapter("researchclawbench"),
      "Original instructions and score_run judge; CLI methods, no reference oracle.",
    ),
  ],
  verification: checked(
    "Adapter and judge failure-path fixtures passed; full real-agent evaluation is pending.",
    adapter("researchclawbench"),
  ),
  suites: ["Original research task catalog"],
};
