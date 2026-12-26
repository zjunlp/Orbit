import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  statSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import {
  checkedDataTree,
  checkedRecordDirectory,
  type OrbitPaths,
  physicalPath,
  runDirs,
} from "../../config/paths.ts";
import {
  BenchmarkInput,
  type PreparationInput,
  type PreparationPreview,
  type PreparationRecipe,
  type PreparationResource,
  type Run,
} from "../../contracts/index.ts";
import { UserError } from "../../lib/errors.ts";
import { matchesIntegration, supportedBenchmarks } from "./benchmarks/index.ts";
import { previewInstanceImages } from "./benchmarks/swebench.ts";
import { preparationDefinition } from "./preparation-recipes.ts";

/** New plans follow their Run. Older installations kept individual plans under bench/. */
export function savedPlanFile(
  paths: OrbitPaths,
  run: Run,
  kind: "pull" | "preparation",
): string | undefined {
  const file = run.spec.command.at(-1);
  if (!file || file !== resolve(file)) return;
  const name = basename(file);
  let dir: string;
  if (name === basename(runDirs(paths, run.id).processPlan))
    dir = checkedRecordDirectory(paths, "runs", run.id);
  else if (name.startsWith(`${kind}-`) && name.endsWith(".json"))
    dir = checkedDataTree(paths, "bench");
  else return;
  // Only read through the current, checked root, even if an older command used an alias.
  if (dirname(file) !== dir && physicalPath(dirname(file)) !== physicalPath(dir)) return;
  const plan = join(dir, name);
  return lstatSync(plan, { throwIfNoEntry: false })?.isFile() ? plan : undefined;
}

type Input = ReturnType<typeof PreparationInput.parse>;

export const preparationIntegrations = new Map(
  supportedBenchmarks([]).map((family) => [
    family.id,
    family.integrations.map((i) => ({
      id: i.id as string,
      name: i.name,
      preparation: i.preparation as "family" | "import",
    })),
  ]),
);

/** Re-evaluate the filesystem in the worker before trusting any reuse decision. */
export function resourceStep(
  resource: PreparationResource,
  input: Input,
  directory: string,
): PreparationPreview["resources"][number] {
  const { id, revision, sha256 } = resource;
  const item = { id, version: revision ?? sha256 };
  const supplied = input.reuse[id];
  if (supplied) return { ...item, action: "reuse", path: supplied };
  if (resource.kind === "manual") return { ...item, action: "manual" };
  if (resource.access === "authorization" && !input.authorized.includes(id))
    return { ...item, action: "authorize" };
  const path = join(directory, "resources", id, resource.filename ?? "");
  return { ...item, action: existsSync(path) ? "cached" : "download", path };
}

export function checkPreparationSettings(family: string, input: Input) {
  const file = input.registrationFile ?? input.values.registration;
  if (input.values.harborPython !== undefined && (file || !input.values.harborPython.trim()))
    throw new UserError(
      "Use harborPython with an absolute path and a generated registration only.",
    );
  if (
    family === "humaneval" &&
    input.values.variant !== undefined &&
    (file || !["model", "text"].includes(input.values.variant))
  )
    throw new UserError("HumanEval variant must be model or text on a generated registration.");
  const preparePython = input.values.preparePython;
  if (preparePython !== undefined && preparePython !== "python3" && !preparePython.startsWith("/"))
    throw new UserError("preparePython must be python3 or an absolute interpreter path.");
  const namespaces = input.values.hostNamespaces;
  if (
    namespaces !== undefined &&
    (file || family !== "embodied-first-exam" || namespaces !== "allow")
  )
    throw new UserError(
      "hostNamespaces requires allow on a generated Embodied First Exam registration",
    );
  if (file !== undefined && !file.startsWith("/"))
    throw new UserError("Use an absolute registration file path.");
  return file;
}

export function resolvePreparation(
  recipe: PreparationRecipe,
  input: Input,
  directory: string,
  registrations: string[],
) {
  const family = recipe.id;
  const route = recipe.integrations?.find((i) =>
    input.integration ? i.id === input.integration : i.preparation === "family",
  );
  if (!route) throw new UserError(`Unknown integration for ${family}: ${input.integration}`);
  for (const key of [...Object.keys(input.reuse), ...input.authorized])
    if (!recipe.resources.some((r) => r.id === key))
      throw new UserError(`Unknown resource: ${key}`);
  for (const key of Object.keys(input.values))
    if (!recipe.fields.some((f) => f.id === key))
      throw new UserError(`Unknown preparation setting: ${key}`);
  const file = checkPreparationSettings(family, input);
  const importing = Boolean(
    file ||
      route.preparation === "import" ||
      recipe.fields.some((f) => f.id === "registration" && f.required),
  );
  const preview: PreparationPreview = {
    family,
    integration: route.id,
    directory,
    registrationNames: registrations,
    mode: importing ? "import" : "recipe",
    resources: [],
    fields: [],
    actions: [],
    pending: [],
    checks: [],
  };
  if (importing) {
    if (!file)
      preview.pending.push("Supply --registration-file with a complete benchmark JSON definition.");
    else if (!statSync(file, { throwIfNoEntry: false })?.isFile())
      preview.pending.push("Registration file not found on this node.");
    preview.checks.push(
      "Validate the definition, identity and adapter task listing at registration.",
    );
    return { preview, input, importOnly: route.preparation === "import" };
  }
  for (const field of recipe.fields) {
    const id = field.id;
    const explicit = input.values[id] !== undefined;
    const node = id === "harborPython" && !explicit ? process.env.ORBIT_HARBOR_PYTHON : undefined;
    if (node) input.values[id] = node;
    const setting = input.values[id] ?? field.default;
    const source = !setting
      ? field.required
        ? "missing"
        : "optional"
      : explicit
        ? "explicit"
        : node
          ? "node"
          : "recipe";
    preview.fields.push({ id, source });
    if (source === "missing") preview.pending.push(`${id}: ${field.help}`);
    if (setting && field.kind === "path" && (!setting.startsWith("/") || !existsSync(setting)))
      preview.pending.push(`${id}: supply an existing absolute path on this node.`);
    if (setting && id.endsWith("Url")) {
      const url = URL.parse(setting);
      if (!url || url.username || url.password)
        throw new UserError(`${id}: use a valid URL without credentials.`);
    }
    if (setting && id === "harborPython")
      preview.checks.push(
        `Load the official Harbor Trial with ${setting} and pin the installed version.`,
      );
    if (setting && field.kind === "image")
      preview.checks.push(`Check the prepared ${id} image with the native configurator.`);
  }
  for (const resource of recipe.resources) {
    const step = resourceStep(resource, input, directory);
    preview.resources.push(step);
    if (step.action === "authorize" || step.action === "manual")
      preview.pending.push(
        `${resource.id}: ${resource.instructions} ${resource.authorizationUrl ?? resource.url}`,
      );
    if (step.action === "reuse" && step.path && !existsSync(step.path))
      preview.pending.push(`${resource.id}: local reuse path not found.`);
  }
  if (family === "swebench") {
    previewInstanceImages({ ...input.values, variant: "Verified-test" }, readMetadata, preview);
    if (input.values.checkImages && !["local", "defer"].includes(input.values.checkImages))
      throw new UserError("checkImages must be local or defer.");
  }
  for (const action of preparationDefinition(family).actions ?? [])
    if (!action.unless || !input.values[action.unless]) preview.actions.push(action.label);
  if (preview.fields.some((f) => f.id === "harborPython" && f.source === "missing"))
    preview.checks.push("Acquisition waits for the official Harbor interpreter.");
  preview.checks.push(
    "Verify local resources, execute available preparation steps and validate the adapter task listing before registration.",
  );
  return { preview, input, importOnly: false };
}

/** Only inspect bounded local metadata. No task discovery during previews. */
function readMetadata(file: string): unknown {
  if (!file.startsWith("/")) return;
  let fd: number | undefined;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || !stat.size || stat.size > 1024 * 1024) return;
    const bytes = Buffer.alloc(stat.size);
    if (readSync(fd, bytes, 0, stat.size, null) === stat.size)
      return JSON.parse(bytes.toString("utf8"));
  } catch {
    // Parser and filesystem diagnostics could include private definition contents.
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function previewImport(preview: PreparationPreview, input: Input) {
  const file = input.registrationFile ?? input.values.registration;
  if (!file || preview.pending.length) return;
  const result = BenchmarkInput.safeParse(readMetadata(file));
  if (!result.success) {
    preview.pending.push("Preview requires a readable benchmark JSON definition up to 1 MiB.");
    return;
  }
  const { family, integration } = preview;
  const identity = result.data.labels?.identity;
  const alternate = preparationIntegrations
    .get(family)
    ?.some((r) => r.id === integration && r.preparation === "import");
  if (
    !identity ||
    (!alternate && identity.id !== (preparationDefinition(family).identity?.id ?? family)) ||
    !matchesIntegration(result.data, family, integration)
  ) {
    preview.pending.push(
      `Definition does not declare a matching identity for ${family}/${integration}.`,
    );
    return;
  }
  if (family === "swebench") previewInstanceImages(result.data.config, readMetadata, preview);
}
