import type { SupportedBenchmark } from "../../contracts/index.ts";
import { adapter, checked, group, route } from "./shared.ts";

export const embodiedClbench: Omit<SupportedBenchmark, "registrationNames"> = {
  id: "embodied-clbench",
  name: "EmbodiedCLBench",
  description: "Evaluate embodied agents and experience reuse across native task sequences.",
  taxonomyGroups: [
    group("Basic and zero-shot episodes", {
      domains: ["robotics"],
      taskTypes: ["navigation", "manipulation"],
      targets: ["planning", "tool-use", "perception-grounding"],
      modalities: ["text", "image"],
      interfaces: ["tool-api"],
      platforms: ["simulation"],
      world: ["controlled"],
      feedback: ["step"],
      participants: [],
      scoringEvidence: ["trajectory", "final-state"],
      scoringMethods: ["rule-check"],
    }),
    group("Continual sequences and imported skills", {
      domains: ["robotics"],
      taskTypes: ["navigation", "manipulation"],
      targets: [
        "memory",
        "learning-adaptation",
        "generalization",
        "planning",
        "tool-use",
        "perception-grounding",
      ],
      modalities: ["text", "image"],
      interfaces: ["tool-api"],
      platforms: ["simulation"],
      world: ["controlled"],
      feedback: ["step"],
      participants: [],
      scoringEvidence: ["trajectory", "final-state"],
      scoringMethods: ["rule-check"],
    }),
  ],
  integrations: [
    route(
      "Native sequence MCP adapter",
      adapter("embodied-clbench"),
      "The full stage covers 168 basic and 100 advanced targets. Each advanced target supports zero-shot, in-context and imported skill prompts. Automatic skill distillation remains unsupported.",
    ),
  ],
  verification: checked(
    "CPU reference replay passed one example per setting. Basic and in-context samples also passed visual CLI checks. Full-suite parity is unverified.",
    "docs/tasks/20261110-embodied-harness-benchmarks.md",
  ),
  suites: ["Basic", "Zero-shot", "In-context continual learning", "Imported skills"],
};
