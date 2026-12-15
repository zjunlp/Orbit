import type { SupportedBenchmark } from "../../../contracts/index.ts";
import { harborTasks } from "../recipe.ts";
import { checked, group, route, workspace } from "./shared.ts";

export const terminalBench4: Omit<SupportedBenchmark, "registrationNames"> = {
  id: "terminal-bench-4",
  name: "Terminal-Bench 4.0",
  description:
    "Complete terminal tasks with their own environments, dependencies and executable verification.",
  taxonomyGroups: [group("Terminal tasks", { ...workspace, scoringEvidence: ["artifact"] })],
  integrations: [
    route(
      "Harbor format",
      "docs/tasks/20261010-harbor-sidecars.md",
      "Supported task subset includes compose services; unsupported task conditions remain explicit.",
      "harbor",
    ),
  ],
  verification: checked(
    "Oracle and empty matched independent Harbor 0.27.0 Trials on two Git tasks (single container and Compose). Two of 66 tasks admit only controls on the official path. All 66 task names match Harbor Hub revision 4, but none of the Git task digests match the release packages. Two Hub packages also passed oracle/empty checks. Keep these results separate.",
    "docs/tasks/20261214-harbor-migration.md",
  ),
  suites: ["4.0 task catalog (supported subset)"],
};

export const terminalBench4Recipe = harborTasks(
  "harbor-framework/terminal-bench",
  "452bf305c6daa62fc59061d22133a7cbc7c1572e",
);
