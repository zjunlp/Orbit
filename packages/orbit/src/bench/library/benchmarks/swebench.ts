import type {
  PreparationPreview,
  PreparationResource,
  SupportedBenchmark,
} from "../../../contracts/index.ts";
import { field, type RecipeDefinition } from "../recipe.ts";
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

export const verifiedSplit: PreparationResource = {
  id: "data",
  label: "Verified test split (Parquet)",
  kind: "huggingface",
  url: "https://huggingface.co/datasets/princeton-nlp/SWE-bench_Verified",
  revision: "c104f840cc67f8b6eec6f759ebc8b2693d585d4a",
  includes: ["data/*.parquet"],
  access: "public",
  instructions: "Reuse the pulled dataset directory or the original pinned Parquet file.",
};

export const swebenchRecipe: RecipeDefinition = {
  resources: [
    {
      id: "source",
      label: "SWE-bench 3.0.15 source archive",
      kind: "file",
      url: "https://codeload.github.com/SWE-bench/SWE-bench/tar.gz/b524f150d5d76f188c741d75669025f718c89c2e",
      filename: "swebench-3.0.15.tar.gz",
      sha256: "26c3a21ab2060659fbbb7dbc60485891c8287aa3cb997110d50799d54d98764e",
      access: "public",
      instructions: "Orbit checks the archive and all pinned Python files before registration.",
    },
    verifiedSplit,
  ],
  fields: [
    field(
      "preparePython",
      "Preparation Python",
      "text",
      "Use python3 or the absolute path to a Python interpreter with pyarrow for the one-time conversion.",
      "python3",
    ),
    field(
      "harnessDeps",
      "Verifier dependencies",
      "path",
      "Python 3.11 --target installation of swebench==3.0.15.",
    ),
    field(
      "imageMap",
      "Prepared instance images",
      "path",
      "JSON map of selected Verified task IDs to immutable image IDs or digests.",
    ),
    field(
      "caBundle",
      "Optional requests CA overlay",
      "text",
      "Absolute path to a public PEM bundle for psf/requests only, or off.",
      "off",
    ),
    field(
      "checkImages",
      "Image verification",
      "text",
      "Use local to inspect each declared Docker image, or defer for a different execution node.",
      "local",
    ),
    {
      ...field(
        "registration",
        "Existing registration",
        "path",
        "Import a complete definition instead, including legacy Lite registrations.",
      ),
      required: false,
    },
  ],
  generated: true,
  guide: adapter("swebench"),
  instructions:
    "Prepare all 500 Verified rows with their official harness. Supply prepared dependencies and selected images. Existing Lite and Verified definitions can still be imported.",
  actions: [
    {
      label: "Validate the Verified release, convert Parquet once and check instance images",
      argv: [
        "{preparePython}",
        "-B",
        "{bundle}/examples/bench-adapters/swebench/prepare.py",
        "{source}",
        "{data}",
        "{harnessDeps}",
        "{imageMap}",
        "{caBundle}",
        "{checkImages}",
        "{generated}",
      ],
    },
  ],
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
