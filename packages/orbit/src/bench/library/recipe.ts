import type { PreparationField, PreparationResource } from "../../contracts/index.ts";

export interface PreparationAction {
  label: string;
  argv: string[];
  unless?: string;
  capture?: string;
  output?: string;
  cwd?: string;
}
export interface RecipeDefinition {
  identity?: { id: string; name: string };
  resources: PreparationResource[];
  fields?: PreparationField[];
  actions?: PreparationAction[];
  adapter?: string;
  path?: string;
  config?: Record<string, string>;
  passEnv?: string[];
  generated?: boolean;
  datasets?: Record<string, string>;
  guide?: string;
  instructions?: string;
  hashes?: Record<string, string>;
}

const gh = "https://github.com/";
export const gitResource = (
  repo: string,
  revision: string,
  id = "source",
): PreparationResource => ({
  id,
  label: id === "source" ? "Official source and task files" : id,
  kind: "git",
  url: gh + repo,
  revision,
  access: "public",
  instructions:
    "Download the declared upstream revision, or reuse a clean checkout at that revision. Existing checkouts are never modified.",
});
export const field = (
  id: string,
  label: string,
  kind: PreparationField["kind"],
  help: string,
  value?: string,
): PreparationField => ({
  id,
  label,
  kind,
  help,
  required: true,
  ...(value ? { default: value } : {}),
});
export const harborPython = field(
  "harborPython",
  "Official Harbor Python",
  "path",
  "Absolute Python path on the daemon host. Orbit checks the official Trial and pins the Harbor version. Use a new registration name for a migration.",
);
export const image = field(
  "image",
  "Prepared runtime image",
  "image",
  "Use the image built with this benchmark's setup guide. The original configurator validates its identity.",
);
export const adapter = (name: string) => `examples/bench-adapters/${name}/adapter.py`;
export const direct = (
  repo: string,
  revision: string,
  name: string,
  config: Record<string, string> = {},
): RecipeDefinition => ({
  resources: [gitResource(repo, revision)],
  adapter: adapter(name),
  config,
  guide: `examples/bench-adapters/${name}/README.md`,
});

export const standardBuild = (folder: string, contexts: string[] = []): PreparationAction[] => [
  {
    label: "Build the pinned benchmark runtime",
    unless: "image",
    argv: [
      "docker",
      "build",
      "--label",
      "orbit.task=benchmark-preparation",
      ...contexts,
      "-f",
      `{bundle}/examples/bench-adapters/${folder}/Dockerfile`,
      "-t",
      "{imageTag}",
      `{bundle}/examples/bench-adapters/${folder}`,
    ],
  },
  {
    label: "Freeze the runtime image identity",
    unless: "image",
    argv: ["docker", "image", "inspect", "--format", "{{.Id}}", "{imageTag}"],
    capture: "image",
  },
];

export const optionalImage: PreparationField = {
  ...image,
  required: false,
  help: "Optional: reuse an existing runtime. Otherwise Orbit builds the adapter's pinned Dockerfile and records its immutable image ID.",
};

export const harborTasks = (repo: string, revision: string): RecipeDefinition => ({
  resources: [gitResource(repo, revision)],
  adapter: "harbor",
  fields: [harborPython],
  path: "{source}/tasks",
  guide: "docs/guides/bench-adapter.md",
});
