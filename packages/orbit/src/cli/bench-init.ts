import { lstatSync, opendirSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import type { Command } from "commander";
import type { OrbitClient } from "../client/index.ts";
import { BenchInitRequest, BenchmarkInput, ProfileName } from "../contracts/index.ts";
import type { Print } from "./auth.ts";

const ENTRY_LIMIT = 10_000;

/** Read directory entries only. Even an adapter's task listing can run untrusted code. */
export function inspectBenchmark(path: string, entryLimit = ENTRY_LIMIT) {
  const directory = resolve(path);
  if (!lstatSync(directory).isDirectory())
    throw new Error("Choose a local directory directly. Files and symbolic links are unsupported.");
  const matches: { kind: "manifest" | "adapter" | "harbor"; paths: string[]; count: number }[] = [];
  const links = new Set<string>();
  const marker = (dir: string, name: string) => {
    const file = join(dir, name);
    const info = lstatSync(file, { throwIfNoEntry: false });
    if (info?.isSymbolicLink()) links.add(file);
    return info;
  };
  for (const [kind, name] of [
    ["manifest", "orbit-bench.yaml"],
    ["adapter", "adapter.py"],
  ] as const)
    if (marker(directory, name)?.isFile()) matches.push({ kind, paths: [name], count: 1 });

  const examples: string[] = [];
  let tasks = 0;
  let visited = 0;
  const walk = (dir: string, depth: number) => {
    if (marker(dir, "task.toml")?.isFile()) {
      tasks++;
      if (examples.length < 5) examples.push(relative(directory, dir) || ".");
      return;
    }
    if (depth === 0) return;
    const stream = opendirSync(dir);
    try {
      while (visited <= entryLimit) {
        const entry = stream.readSync();
        if (!entry) break;
        visited++;
        if (visited > entryLimit) break;
        if (entry.name.startsWith(".")) continue;
        if (entry.isSymbolicLink()) links.add(join(dir, entry.name));
        if (entry.isDirectory()) walk(join(dir, entry.name), depth - 1);
      }
    } finally {
      stream.closeSync();
    }
  };
  // Match the official adapter's tasks/ preference and four directory levels.
  const base = marker(directory, "tasks");
  if (!base) walk(directory, 4);
  else if (base.isDirectory()) walk(join(directory, "tasks"), 4);
  if (tasks) matches.push({ kind: "harbor", paths: examples, count: tasks });

  let status = "draft";
  if (visited > entryLimit) status = "incomplete";
  else if (matches.length > 1) status = "ambiguous";
  else if (!matches.length) status = "unknown";
  const kind = matches[0]?.kind;
  const draft =
    status === "draft" && kind
      ? BenchmarkInput.parse({
          name: ProfileName.safeParse(basename(directory)).data ?? "my-benchmark",
          path: directory,
          adapter: kind === "adapter" ? join(directory, "adapter.py") : kind,
          ...(kind === "harbor" && {
            config: { runtime: "official", harborPython: "<absolute path to Harbor Python>" },
          }),
        })
      : null;
  const checklist = [
    "Review the source revision, data license, paths and any skipped links.",
    "Inspect executable code, image builds, mounts, network access and the verifier before trusting this directory.",
    ...(tasks
      ? ["Set harborPython to the reviewed interpreter for the official Harbor runtime."]
      : []),
    "Confirm the adapter protocol, task selection, dependencies and scoring conditions.",
    "Use bench add-file --check only with a trusted definition. That check can execute code.",
  ];
  return { directory, status, matches, skippedLinks: links.size, draft, checklist };
}

export function registerBenchInit(
  bench: Command,
  client: () => Promise<OrbitClient>,
  print: Print,
) {
  bench
    .command("inspect <path>")
    .description(
      "Identify a local benchmark and preview a draft without executing or registering it",
    )
    .option("--json", "print JSON")
    .action((path: string, opts) => {
      const result = inspectBenchmark(path);
      print(opts.json, result, () =>
        [
          `Static inspection (${result.status}), skipped links ${result.skippedLinks}`,
          ...result.matches.map((m) => `${m.kind} (${m.count}) ${JSON.stringify(m.paths)}`),
          result.draft
            ? JSON.stringify(result.draft, null, 2)
            : "No draft selected. Review the layout or inspect a narrower directory.",
          ...result.checklist.map((item) => `- ${item}`),
        ].join("\n"),
      );
    });
  bench
    .command("init <name> <directory>")
    .description("Create a synthetic CPU tutorial benchmark (does not register or run it)")
    .option("--template <template>", "adapter or manifest", "adapter")
    .option("--json", "print JSON")
    .action(async (name, directory, opts) => {
      const result = await (await client()).benchInit(
        BenchInitRequest.parse({ name, directory: resolve(directory), template: opts.template }),
      );
      print(
        opts.json,
        result,
        () =>
          `Synthetic tutorial created: ${result.directory}\nThis is not real benchmark validation.\n${result.nextSteps.join(" &&\n")}`,
      );
    });
}
