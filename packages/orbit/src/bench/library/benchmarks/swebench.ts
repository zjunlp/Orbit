import type { PreparationPreview, SupportedBenchmark } from "../../../contracts/index.ts";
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

/** The map cannot establish membership in the pinned dataset or local image availability. */
export function previewInstanceImages(
  config: Record<string, string>,
  readMetadata: (path: string) => unknown,
  preview: PreparationPreview,
) {
  const entries = config.imageMap ? readMetadata(config.imageMap) : {};
  if (!entries || typeof entries !== "object" || Array.isArray(entries)) {
    preview.pending.push("Provide a readable JSON object for the SWE-bench image map.");
    return;
  }
  const images = Object.values(entries);
  const pinned = images.filter(
    (value) => typeof value === "string" && /(?:^|@)sha256:[a-f0-9]{64}$/.test(value),
  ).length;
  preview.imageMap = {
    entries: images.length,
    pinned,
    ...(config.variant === "Verified-test" ? { minimumMissing: Math.max(0, 500 - pinned) } : {}),
  };
  if (pinned !== images.length)
    preview.pending.push("Replace mutable image references with immutable image IDs or digests.");
  preview.checks.push(
    "Check dataset identity and per-instance image mappings with the SWE-bench adapter. Verify image availability on the execution node.",
  );
}
