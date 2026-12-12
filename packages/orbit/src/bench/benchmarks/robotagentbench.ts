import type { SupportedBenchmark } from "../../contracts/index.ts";
import { adapter, checked, group, native, route } from "./shared.ts";

export const robotagentbench: Omit<SupportedBenchmark, "registrationNames"> = {
  id: "robotagentbench",
  name: "RobotAgentBench",
  description:
    "Evaluate Agent harnesses using native robot observations and raw physical control tools.",
  taxonomyGroups: [
    group("Raw robot tool tasks", {
      ...native,
      taskTypes: ["manipulation", "navigation"],
      targets: ["planning", "tool-use", "perception-grounding", "control"],
      interfaces: ["tool-api"],
    }),
  ],
  integrations: [
    route(
      "Native raw-22 service adapter",
      adapter("robotagentbench"),
      "The public bank has 49 groups × 30 saved configurations. Room tasks use the original worker. Cloth, recovery and atomic coffee require separately configured native operators. Report each track separately.",
    ),
  ],
  verification: checked(
    "CPU adapter and native receipt fixtures checked. Dedicated operator deployment and Isaac Sim calibration remain unverified.",
    "docs/tasks/20261113-behavior-robotagent.md",
  ),
  suites: [
    "Manipulation",
    "Long",
    "Task Discovery",
    "Context Reasoning",
    "Failure Recovery",
    "Robustness",
    "OpenEnd",
  ],
};
