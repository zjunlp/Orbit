import type { SupportedBenchmark } from "../../../contracts/index.ts";
import { adapter, checked, group, route } from "./shared.ts";
export const swebench: Omit<SupportedBenchmark, "registrationNames"> = {
  id: "swebench",
  name: "SWE-bench",
  description: "Official test-based software issue repair.",
  taxonomyGroups: [
    group("Issue repair", {
      domains: ["software"],
      taskTypes: ["repair"],
      modalities: ["text"],
      interfaces: ["terminal"],
      platforms: ["software-system"],
      world: ["controlled"],
      feedback: ["none"],
      participants: [],
      scoringEvidence: ["artifact"],
      scoringMethods: ["execution-test"],
    }),
  ],
  integrations: [
    route(
      "SWE-bench adapter",
      adapter("swebench"),
      "Official SWE-bench 3.0.15 Lite and revision-pinned Verified test scripts, parsers and resolved decision.",
    ),
  ],
  verification: checked(
    "Historical Lite oracle/empty checks passed. Sampled Verified oracle/empty controls and native grader parity were checked with a pinned CA overlay; full-suite equivalence is not established.",
    "docs/tasks/20261207-swebench-verified-rsi.md",
  ),
  suites: ["SWE-bench Lite", "SWE-bench Verified"],
};
