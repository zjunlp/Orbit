import type { SupportedBenchmark } from "../../../contracts/index.ts";
import { checked, group, route } from "./shared.ts";

export const textarena: Omit<SupportedBenchmark, "registrationNames"> = {
  id: "textarena",
  name: "TextArena",
  description:
    "Play text-based single-player games using the native game rules and terminal reward.",
  taxonomyGroups: [
    group("Single-player games", {
      domains: ["games"],
      taskTypes: ["gameplay"],
      modalities: ["text"],
      platforms: ["software-system"],
      world: ["controlled"],
      feedback: ["step"],
      participants: [],
      scoringEvidence: ["final-state"],
      scoringMethods: ["rule-check"],
    }),
  ],
  integrations: [
    route(
      "Harbor TextArena conversion",
      "docs/tasks/20261105-samples-c1-c7.md",
      "38 single-player games with reference solutions. Supported game servers record actions and observations through a Compose overlay on official Trials. Multiplayer and Elo are outside this integration.",
      "harbor",
    ),
  ],
  verification: checked(
    "Official Trials passed reference and empty controls on GuessTheNumber-v0. Game logs and conversation artifacts were retrieved for both controls.",
    "docs/tasks/20261214-harbor-migration.md",
  ),
  suites: ["Single-player reference-supported games"],
};
