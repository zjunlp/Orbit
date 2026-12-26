// The dataset catalog behind `orbit pull`: curated releases that adapters read but do not download,
// plus every family's downloadable preparation sources. A version pins its resources by commit or
// SHA-256 wherever the upstream recipe does, so a name and version mean the same bytes.
import { basename, join } from "node:path";
import type { z } from "zod";
import {
  DatasetEntry,
  type DatasetPullInput,
  type DatasetVersion,
  type PreparationResource,
} from "../../contracts/index.ts";
import { shellQuote } from "../../contracts/naming.ts";
import { UserError } from "../../lib/errors.ts";
import { packageLayout } from "../../lib/package.ts";
import { verifiedSplit } from "./benchmarks/swebench.ts";
import { terminalBench21Hub } from "./benchmarks/terminal-bench-2-1.ts";
import { terminalBenchHub } from "./benchmarks/terminal-bench-4.ts";
import { preparationRecipes } from "./preparation-recipes.ts";
import { gitResource } from "./recipe.ts";

const hf = (
  id: string,
  repo: string,
  revision: string,
  label: string,
  includes?: string[],
  access: "public" | "authorization" = "public",
): PreparationResource => ({
  id,
  label,
  kind: "huggingface",
  url: `https://huggingface.co/datasets/${repo}`,
  revision,
  ...(includes ? { includes } : {}),
  access,
  instructions:
    access === "authorization"
      ? "Accept the dataset terms on Hugging Face, then pull with --accept-terms and --token-env naming a daemon variable that holds your token."
      : "Downloaded from the Hugging Face Hub at the pinned commit; every file is checked against the Hub's SHA-256 or Git blob ID.",
  ...(access === "authorization"
    ? { authorizationUrl: `https://huggingface.co/datasets/${repo}` }
    : {}),
});
const file = (
  id: string,
  url: string,
  sha256: string,
  label: string,
  filename = basename(new URL(url).pathname),
): PreparationResource => ({
  id,
  label,
  kind: "file",
  url,
  sha256,
  filename,
  access: "public",
  instructions: "Downloaded from the original publisher and checked against the pinned SHA-256.",
});
const source = (repo: string, revision: string, label = "Original benchmark source") => ({
  ...gitResource(repo, revision),
  label,
});
const guide = (family: string) => `Setup guide: orbit bench resources ${family} --guide`;

const healthbenchMainSha256 = "e99dd3c6372c10d6fcc5e385c5fae69d0dd40392dae56836ef9493ae324ecd2f";

const CURATED: z.input<typeof DatasetEntry>[] = [
  {
    id: "terminal-bench-2-1",
    name: "Terminal-Bench 2.1",
    description:
      "Published single-step Harbor tasks. Docker tags are separate from the task packages.",
    homepage: terminalBench21Hub.url,
    family: "terminal-bench-2-1",
    origin: "curated",
    versions: [
      {
        version: "2.1",
        default: true,
        description: terminalBench21Hub.label,
        resources: [terminalBench21Hub],
        notes:
          "Pass --harbor-python or configure ORBIT_HARBOR_PYTHON on the daemon. Check Docker tag digests separately.",
        usage: [
          "orbit bench prepare terminal-bench-2-1 --name tb21 --set harborPython=/absolute/path/to/python",
        ],
      },
    ],
  },
  {
    id: "terminal-bench-4",
    name: "Terminal-Bench 4",
    description: "Original Harbor tasks with executable verifiers and pinned environments.",
    homepage: terminalBenchHub.url,
    family: "terminal-bench-4",
    origin: "curated",
    versions: [
      {
        version: "4.1.1",
        default: true,
        description: terminalBenchHub.label,
        resources: [terminalBenchHub],
        notes:
          "Pass --harbor-python or configure ORBIT_HARBOR_PYTHON on the daemon. The download excludes Docker images.",
        usage: [
          "Prepare: orbit bench prepare terminal-bench-4 --name tb411 --set harborPython=/absolute/path/to/python",
        ],
      },
      {
        version: "452bf30",
        description:
          "Legacy Git checkout for reproducing earlier registrations. Its tasks differ from Hub packages.",
        resources: [
          gitResource(
            "harbor-framework/terminal-bench",
            "452bf305c6daa62fc59061d22133a7cbc7c1572e",
          ),
        ],
        usage: [
          "Register this checkout separately with orbit bench add and the original runtime settings.",
        ],
      },
    ],
  },
  {
    id: "swe-bench-verified",
    name: "SWE-bench Verified",
    description: "500 human-validated GitHub issues with their repository states and tests.",
    homepage: "https://huggingface.co/datasets/princeton-nlp/SWE-bench_Verified",
    license: "See the dataset card",
    family: "swebench",
    origin: "curated",
    versions: [
      {
        version: "2025-02-18",
        default: true,
        description: "princeton-nlp release pinned by Orbit's SWE-bench adapter (Verified-test).",
        resources: [verifiedSplit],
        size: "2 MB",
        usage: [
          "Test split: {path}/data/test-00000-of-00001.parquet",
          "Prepare all 500 rows: orbit bench prepare swebench --set harnessDeps=/path/to/deps --set imageMap=/path/to/images.json",
          guide("swebench"),
        ],
      },
      {
        version: "2026-08-16",
        description: "SWE-bench organization release with embedded evaluation scripts.",
        resources: [
          hf(
            "data",
            "SWE-bench/SWE-bench_Verified",
            "78f471bf655a3137b2e8a75af1501690ec009ec3",
            "Verified test split (Parquet)",
          ),
        ],
        size: "6 MB",
        notes:
          "Orbit's SWE-bench adapter does not accept this release; it is listed for frameworks that read it directly.",
        usage: ["Test split: {path}/data/test-00000-of-00001.parquet"],
      },
    ],
  },
  {
    id: "swe-bench-lite",
    name: "SWE-bench Lite",
    description: "300-task SWE-bench test subset and its 23-task dev split.",
    homepage: "https://huggingface.co/datasets/princeton-nlp/SWE-bench_Lite",
    license: "See the dataset card",
    family: "swebench",
    origin: "curated",
    versions: [
      {
        version: "2025-03-03",
        default: true,
        description: "princeton-nlp release.",
        resources: [
          hf(
            "data",
            "princeton-nlp/SWE-bench_Lite",
            "6ec7bb89b9342f664a54a6e0a6ea6501d3437cc2",
            "Lite dev and test splits (Parquet)",
            ["data/*.parquet"],
          ),
        ],
        size: "1 MB",
        usage: ["Test split: {path}/data/test-00000-of-00001.parquet", guide("swebench")],
      },
    ],
  },
  {
    id: "legalbench",
    name: "LegalBench",
    description: "Complete test sets of the LegalBench tasks with the pinned original source.",
    homepage: "https://huggingface.co/datasets/nguha/legalbench",
    license: "Per task; see the dataset card",
    family: "legalbench",
    origin: "curated",
    versions: [
      {
        version: "daec823",
        default: true,
        description: "Test TSVs and source revisions pinned by Orbit's LegalBench adapter.",
        resources: [
          source("HazyResearch/legalbench", "b46bf4ffae90524b2b72aaa30e7745fe9db64481"),
          hf(
            "data",
            "nguha/legalbench",
            "daec8237410aa23e3faf4bc41ad8b3a7e1696826",
            "Test TSVs of every task",
            ["data/*/test.tsv"],
          ),
        ],
        size: "80 MB",
        usage: [
          'Copy each test set into the checkout: for d in {path:data}/data/*/; do cp "$d/test.tsv" {path:source}/tasks/"$(basename "$d")"/; done',
          "Register: orbit bench add legalbench {path:source} --adapter <bundle>/examples/bench-adapters/legalbench/adapter.py --create-only",
          guide("legalbench"),
        ],
      },
    ],
  },
  {
    id: "mmau-test-mini",
    name: "MMAU test-mini",
    description: "1000 audio understanding questions with their sound, music and speech clips.",
    homepage: "https://huggingface.co/datasets/gamma-lab-umd/MMAU-test-mini",
    license: "See the dataset card",
    family: "mmau",
    origin: "curated",
    versions: [
      {
        version: "ccd9696",
        default: true,
        description: "Audio Parquet and original annotations pinned by Orbit's MMAU adapter.",
        resources: [
          source("Sakshi113/MMAU", "110127f54c0dfba3faa5ec9feee4a7e4148679c5"),
          hf(
            "data",
            "gamma-lab-umd/MMAU-test-mini",
            "ccd9696c0111ea7060827598f310558df0b71b0a",
            "Audio clips and annotations (Parquet)",
            ["*.parquet"],
          ),
        ],
        size: "1.2 GB",
        usage: [
          "Parquet: {path:data}/test_mini.parquet; extract WAVs with the adapter's prepare_audio.py.",
          guide("mmau"),
        ],
      },
    ],
  },
  {
    id: "longmemeval",
    name: "LongMemEval",
    description: "Long-term chat memory questions in the oracle, S and M retrieval conditions.",
    homepage: "https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned",
    license: "MIT",
    family: "longmemeval",
    origin: "curated",
    versions: [
      {
        version: "cleaned-2025-09",
        default: true,
        description: "Upstream cleaned release (recommended by the authors).",
        resources: [
          hf(
            "data",
            "xiaowu0162/longmemeval-cleaned",
            "98d7416c24c778c2fee6e6f3006e7a073259d48f",
            "Oracle, S and M histories (JSON)",
            ["*.json"],
          ),
        ],
        size: "3 GB (oracle only: 15 MB)",
        usage: [
          "Match the file to the variant (oracle, s or m). Pass the file's SHA-256 as -c dataSha256=SHA256.",
          "Oracle example: -c variant=oracle -c data={path:data}/longmemeval_oracle.json",
          guide("longmemeval"),
        ],
      },
      {
        version: "original-2024",
        description: "First public release, before the 2025 history cleanup.",
        resources: [
          hf(
            "data",
            "xiaowu0162/longmemeval",
            "2ec2a557f339b6c0369619b1ed5793734cc87533",
            "Oracle, S and M histories",
            ["longmemeval_*"],
          ),
        ],
        size: "3 GB",
        usage: [
          "Set -c data to the full path of the extensionless file in {path:data}.",
          "Pass its SHA-256 as -c dataSha256=SHA256 and set -c variant to oracle, s or m.",
          guide("longmemeval"),
        ],
      },
    ],
  },
  {
    id: "healthbench",
    name: "HealthBench",
    description:
      "Health conversations with physician-written rubrics: main, hard and consensus sets.",
    homepage: "https://github.com/openai/simple-evals",
    license: "MIT",
    family: "healthbench",
    origin: "curated",
    versions: [
      {
        version: "2025-05",
        default: true,
        description: "Original simple-evals JSONL files referenced by the pinned grader revision.",
        resources: [
          file(
            "main",
            "https://openaipublic.blob.core.windows.net/simple-evals/healthbench/2025-05-07-06-14-12_oss_eval.jsonl",
            healthbenchMainSha256,
            "HealthBench main set",
            "healthbench.jsonl",
          ),
          file(
            "hard",
            "https://openaipublic.blob.core.windows.net/simple-evals/healthbench/hard_2025-05-08-21-00-10.jsonl",
            "b0320430e5cd974e746585594c1dd10b5a3fc2aff9c72b26106c2c4a069d74e9",
            "HealthBench hard subset",
          ),
          file(
            "consensus",
            "https://openaipublic.blob.core.windows.net/simple-evals/healthbench/consensus_2025-05-09-20-00-46.jsonl",
            "fabe37553327238928b05357d8b309737b5d426d6dee432a3376da618d0969d6",
            "HealthBench consensus subset",
          ),
        ],
        size: "110 MB",
        usage: [
          `Main set registration flags: -c data={path:main} -c dataSha256=${healthbenchMainSha256}`,
          guide("healthbench"),
        ],
      },
    ],
  },
  {
    id: "lawbench",
    name: "LawBench",
    description: "Chinese legal knowledge tasks; Orbit evaluates the zero-shot data.",
    homepage: "https://github.com/open-compass/LawBench",
    license: "Apache-2.0",
    family: "lawbench",
    origin: "curated",
    versions: [
      {
        version: "e30981b",
        default: true,
        description:
          "Source and zero-shot data at the revision pinned by Orbit's LawBench adapter.",
        resources: [source("open-compass/LawBench", "e30981bb3ff54c41571f222e0b23e92d27375388")],
        usage: ["Zero-shot data: {path}/data/zero_shot", guide("lawbench")],
      },
    ],
  },
  {
    id: "financebench",
    name: "FinanceBench",
    description:
      "150 public financial questions with their original filings and human grading data.",
    homepage: "https://github.com/patronus-ai/financebench",
    license: "CC-BY-NC-4.0",
    family: "financebench",
    origin: "curated",
    versions: [
      {
        version: "cc39aeb",
        default: true,
        description:
          "Questions, document metadata and source PDFs at the adapter's pinned revision.",
        resources: [source("patronus-ai/financebench", "cc39aeb4afdf33909ee1412188bf89035950c2eb")],
        usage: [
          "Register: orbit bench add financebench {path} --adapter <bundle>/examples/bench-adapters/financebench/adapter.py -c variant=full-document --create-only",
          guide("financebench"),
        ],
      },
    ],
  },
  {
    id: "agentdojo",
    name: "AgentDojo",
    description: "Tool-using agent tasks with prompt-injection security cases.",
    homepage: "https://github.com/ethz-spylab/agentdojo",
    license: "MIT",
    family: "agentdojo",
    origin: "curated",
    versions: [
      {
        version: "089ed46",
        default: true,
        description: "Source archive at the revision pinned by Orbit's AgentDojo adapter.",
        resources: [source("ethz-spylab/agentdojo", "089ed468cf3ed0322acc66b0211f26d9d90dbf60")],
        usage: [guide("agentdojo")],
      },
    ],
  },
];

const short = (r: PreparationResource) =>
  (r.revision === "HEAD"
    ? "unpinned"
    : r.revision && /^[0-9a-f]{40}$/.test(r.revision)
      ? r.revision.slice(0, 7)
      : r.revision) ??
  r.sha256?.slice(0, 7) ??
  "pinned";

/** A family's downloadable preparation sources, as one pinned version. */
function recipeEntries(curated: Set<string>): DatasetEntry[] {
  return preparationRecipes().flatMap((recipe) => {
    const resources = recipe.resources.filter((r) => r.kind !== "manual");
    if (!resources.length || curated.has(recipe.id)) return [];
    return [
      {
        id: recipe.id,
        name: recipe.name,
        description: recipe.description,
        homepage: recipe.guide,
        family: recipe.id,
        origin: "recipe" as const,
        versions: [
          {
            version: short(resources[0] as PreparationResource),
            default: true,
            description: "The sources pinned by this family's preparation recipe.",
            resources,
            usage: [
              `Prepare and register (reuses this download): orbit bench prepare ${recipe.id}`,
              guide(recipe.id),
            ],
          },
        ],
      },
    ];
  });
}

let cached: DatasetEntry[] | undefined;
export function datasetCatalog(): DatasetEntry[] {
  cached ??= [...CURATED, ...recipeEntries(new Set(CURATED.map((d) => d.id)))]
    .map((d) => DatasetEntry.parse(d))
    .sort((a, b) => a.id.localeCompare(b.id));
  return cached;
}

/** What one pull fetches: a catalog version, or a source given directly. */
export interface DatasetTarget {
  ref: string;
  id: string;
  catalog: boolean;
  entry?: DatasetEntry;
  version: DatasetVersion;
}

const HF_REF =
  /^(?:hf:|https:\/\/huggingface\.co\/)(?:(datasets|models|spaces)\/)?([\w.-]+\/[\w.-]+)$/;
const GIT_REF = /^(?:git\+)?(https:\/\/(?:github\.com|gitlab\.com)\/[\w.-]+\/[\w.-]+?)(?:\.git)?$/;

const adHocId = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .slice(0, 48) || "dataset";

/**
 * `id[@version]` from the catalog, or a direct source: `hf:org/name[@rev]` (datasets by default;
 * `hf:models/org/name`), a GitHub/GitLab repository URL `[@rev]`, or an https file URL.
 */
export function resolveDatasetTarget(
  ref: string,
  input: Pick<DatasetPullInput, "version" | "sha256" | "includes"> = {},
): DatasetTarget {
  const at = ref.lastIndexOf("@");
  const prefix = at > 0 && at > ref.lastIndexOf("/") ? ref.slice(0, at) : ref;
  const entry = datasetCatalog().find((d) => d.id === prefix);
  const hfMatch = HF_REF.exec(prefix);
  const gitMatch = GIT_REF.exec(prefix);
  // Only catalog entries and repositories accept revisions. A file URL keeps its literal @.
  const base = entry || hfMatch || gitMatch ? prefix : ref;
  const inline = base === ref ? undefined : ref.slice(at + 1);
  if (inline === "") throw new UserError("Specify a revision after @ or omit @ for the default.");
  if (inline && input.version && inline !== input.version)
    throw new UserError(`Conflicting versions: ${ref} and --version ${input.version}`);
  const wanted = inline ?? input.version;
  if (input.sha256 && (entry || hfMatch || gitMatch))
    throw new UserError(
      "--sha256 applies only to direct file URLs. Use @version to pin a dataset or repository.",
    );
  if (entry) {
    const version = wanted
      ? entry.versions.find((v) => v.version === wanted)
      : (entry.versions.find((v) => v.default) ?? entry.versions[0]);
    if (!version)
      throw new UserError(
        `${entry.id} has no version ${wanted}; available: ${entry.versions.map((v) => v.version).join(", ")}`,
      );
    const resources = input.includes?.length
      ? version.resources.map((r) =>
          r.kind === "huggingface" ? { ...r, includes: input.includes } : r,
        )
      : version.resources;
    if (input.includes?.length && !version.resources.some((r) => r.kind === "huggingface"))
      throw new UserError(`--include applies to Hugging Face resources; ${entry.id} has none`);
    return { ref: base, id: entry.id, catalog: true, entry, version: { ...version, resources } };
  }
  const direct = (resource: PreparationResource, name: string): DatasetTarget => ({
    ref: base,
    id: adHocId(name),
    catalog: false,
    version: {
      version: (wanted ?? "latest").replace(/[^A-Za-z0-9._+-]/g, "-").slice(0, 40),
      default: true,
      description: `Direct source ${base}`,
      resources: [resource],
      usage: [],
    },
  });
  const instructions = "Downloaded directly from the given source.";
  if (hfMatch) {
    const [, type = "datasets", repo = ""] = hfMatch;
    return direct(
      {
        id: "data",
        label: repo,
        kind: "huggingface",
        url: `https://huggingface.co/${type === "models" ? "" : `${type}/`}${repo}`,
        revision: wanted ?? "main",
        ...(input.includes?.length ? { includes: input.includes } : {}),
        access: "public",
        instructions,
      },
      repo.split("/")[1] ?? repo,
    );
  }
  if (input.includes?.length)
    throw new UserError(
      "--include selects Hugging Face files. Use hf:ORG/NAME or omit --include to fetch the entire source.",
    );
  if (gitMatch) {
    const url = gitMatch[1] as string;
    return direct(
      {
        id: "source",
        label: url,
        kind: "git",
        url,
        revision: wanted ?? "HEAD",
        access: "public",
        instructions,
      },
      basename(url),
    );
  }
  if (/^https:\/\/[^/]+\/.+/.test(base)) {
    const name = basename(new URL(base).pathname);
    if (wanted) throw new UserError("A file URL has no versions; pass --sha256 to pin its content");
    return direct(
      {
        id: "file",
        label: name,
        kind: "file",
        url: base,
        filename: name,
        ...(input.sha256 ? { sha256: input.sha256 } : {}),
        access: "public",
        instructions,
      },
      name.replace(/\.[^.]+$/, ""),
    );
  }
  throw new UserError(
    `Unknown dataset ${ref}. Search with orbit data search, or pull a source directly: hf:ORG/NAME[@REV], https://github.com/ORG/REPO[@REV] or an https file URL.`,
  );
}

/** Where each resource lands: the directory itself for one resource, else `<directory>/<id>`. */
export function resourcePaths(version: DatasetVersion, directory: string): Record<string, string> {
  const single = version.resources.length === 1;
  return Object.fromEntries(
    version.resources.map((r) => {
      const root = single ? directory : join(directory, r.id);
      return [
        r.id,
        r.kind === "file" ? join(root, r.filename ?? basename(new URL(r.url).pathname)) : root,
      ];
    }),
  );
}

/** Fill in dataset and installed adapter paths for shell commands. */
export function renderUsage(lines: string[], directory: string, paths: Record<string, string>) {
  return lines.map((line) =>
    line.replace(/<bundle>|\{path(?::([\w-]+))?\}/g, (whole, id?: string) => {
      const path = whole === "<bundle>" ? packageLayout().benchmarks : id ? paths[id] : directory;
      return path ? shellQuote([path]) : whole;
    }),
  );
}
