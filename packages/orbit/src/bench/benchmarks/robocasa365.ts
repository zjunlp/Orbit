import type { SupportedBenchmark } from "../../contracts/index.ts";
import { checked, group, native, nativeDocs, nativeRoute } from "./shared.ts";

export const robocasa365: Omit<SupportedBenchmark, "registrationNames"> = {
  id: "robocasa365",
  name: "RoboCasa365",
  description:
    "Evaluate kitchen manipulation on 50 multitask targets, lifelong phases, 317 dataset tasks or all 365 environments.",
  taxonomyGroups: [
    group("Seen multitask and full-catalog manipulation", native),
    group("Unseen tasks and held-out kitchen/object splits", {
      ...native,
      targets: ["control", "generalization"],
    }),
    group("Lifelong phase and cumulative retention evaluation", {
      ...native,
      targets: ["control", "learning-adaptation"],
    }),
  ],
  integrations: [
    nativeRoute(
      "OpenPI, GR00T N1.5 and Diffusion Policy use different rollout rules. The full365 extension adds 48 tasks with step limits set by Orbit.",
      "examples/bench-adapters/embodied/benchmarks/robocasa365/README.md",
    ),
  ],
  verification: checked(
    "All 365 environments passed CPU reset, camera and control checks. Real policies have been tested on selected tasks only.",
    nativeDocs,
  ),
  suites: [
    "target50 (default)",
    "Atomic-Seen",
    "Composite-Seen",
    "Composite-Unseen",
    "all_tasks (317 dataset tasks)",
    "all_atomic_tasks",
    "all_composite_tasks",
    "full365 (Orbit extension)",
    "Lifelong phases and cumulative evaluation",
  ],
};
