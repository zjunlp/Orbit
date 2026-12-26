import type { Command } from "commander";
import type { OrbitClient } from "../client/index.ts";
import {
  BenchIdentity,
  PreparationInput,
  type PreparationPreview,
  type PreparationRecipe,
} from "../contracts/index.ts";
import type { Print } from "./auth.ts";
import { registrationStatus } from "./format.ts";
import { checkInput, kv, optionPath } from "./options.ts";

export function formatRecipe(recipe: PreparationRecipe): string {
  const requiresFile = recipe.fields.some((f) => f.id === "registration" && f.required);
  const prepare = `orbit bench prepare ${recipe.id}`;
  const registration = "--registration-file /absolute/benchmark.json";
  return [
    recipe.name,
    recipe.description,
    ...(recipe.integrations ?? []).map(
      (r) =>
        `  --integration ${r.id} · ${r.name}${r.preparation === "import" ? " (import only)" : ""}`,
    ),
    recipe.resources.some((r) => r.kind !== "manual")
      ? "Resources: download or reuse; complete any manual prerequisites separately."
      : "Resources: manual setup; no automatic resource downloads.",
    `Guide: ${recipe.guide}`,
    `Read bundled guide: orbit bench resources ${recipe.id} --guide`,
    ...recipe.resources.flatMap((r) => [
      `\n${r.id}: ${r.label} (${r.access}; ${r.kind})`,
      `  ${r.url}${r.revision ? ` @ ${r.revision}` : ""}`,
      `  ${r.instructions}`,
      ...(r.access === "authorization"
        ? [
            `  Access / license: ${r.authorizationUrl ?? r.url}`,
            ...(r.kind !== "manual"
              ? [`  After access is granted: --authorized ${r.id} --token-env TOKEN_VARIABLE_NAME`]
              : []),
          ]
        : []),
      ...(requiresFile ? [] : [`  Reuse: --reuse ${r.id}=/absolute/path`]),
    ]),
    ...recipe.fields
      .filter((f) => f.id !== "registration")
      .map((f) => `\n--set ${f.id}=VALUE: ${f.label}\n  ${f.help}`),
    `\nSteps:\n${[...new Set(recipe.steps)].map((s) => `  ${s}`).join("\n")}`,
    ...(requiresFile
      ? [`\nImport: ${prepare} ${registration}`]
      : [`\nPrepare: ${prepare}`, `Import an existing definition: ${registration}`]),
    "Importing a complete definition skips resource downloads and preparation commands.",
    "Paths refer to the daemon's machine; credentials are passed by environment variable name only.",
  ].join("\n");
}

function formatPreview(plan: PreparationPreview): string {
  return [
    `${plan.family} · ${plan.integration} · ${plan.mode} · preview only`,
    `Directory: ${plan.directory}`,
    ...plan.registrationNames.map((n) => `Existing registration: ${n}`),
    ...plan.fields.map((f) => `Setting ${f.id}: ${f.source}`),
    ...plan.resources.map(
      (r) =>
        `${r.id}: ${r.action}${r.path ? ` ${r.path}` : ""}${r.version ? ` @ ${r.version}` : ""}`,
    ),
    ...(plan.imageMap
      ? [
          `Image map: ${plan.imageMap.pinned}/${plan.imageMap.entries} immutable entries${plan.imageMap.minimumMissing === undefined ? "" : `, at least ${plan.imageMap.minimumMissing} missing for full Verified coverage`}`,
        ]
      : []),
    ...plan.actions.map((action) => `Prepare: ${action}`),
    ...plan.pending.map((item) => `Action needed: ${item}`),
    ...plan.checks.map((item) => `At execution: ${item}`),
  ].join("\n");
}

export function registerPreparation(
  bench: Command,
  client: () => Promise<OrbitClient>,
  print: Print,
): void {
  bench
    .command("resources [family]")
    .description("official resources and preparation instructions for every supported benchmark")
    .option(
      "--guide",
      "read the guide bundled with the daemon's Orbit installation (requires family)",
    )
    .option("--json", "print JSON")
    .action(async (family: string | undefined, o: { json?: boolean; guide?: boolean }) => {
      if (family !== undefined)
        checkInput(BenchIdentity.shape.id, family, "bench resources family");
      if (o.guide) {
        if (!family)
          throw new Error("Specify a benchmark family: orbit bench resources <family> --guide");
        const guide = await (await client()).benchGuide(family);
        print(o.json, guide, () => guide.markdown);
        return;
      }
      const catalog = await (await client()).benchResources();
      const recipe = family ? catalog.recipes.find((r) => r.id === family) : undefined;
      if (family && !recipe) throw new Error(`Unknown benchmark: ${family}`);
      print(o.json, recipe ?? catalog, () =>
        recipe
          ? formatRecipe(recipe)
          : [
              `Preparation directory: ${catalog.directory}`,
              ...catalog.recipes.map(
                (r) =>
                  `${r.id.padEnd(25)} ${r.name} · ${r.resources.some((resource) => resource.kind !== "manual") ? "download / reuse" : "manual setup"}`,
              ),
              "\nRun orbit bench resources <family> for sources, local reuse and authorization instructions.",
            ].join("\n"),
      );
    });
  bench
    .command("prepare <family>")
    .description("download or reuse official resources, prepare and validate registration")
    .option("--plan", "preview resource reuse, missing settings and checks without starting a Run")
    .option("--integration <id>", "select a catalog integration within the family")
    .option("--name <name>", "registration name (single-suite recipes)")
    .option("--directory <path>", "persistent resource directory on the daemon's machine", (v) =>
      optionPath("--directory", v),
    )
    .option(
      "--reuse <RESOURCE=PATH>",
      "reuse existing resources without changing them",
      (v, p: string[]) => [...p, v],
      [],
    )
    .option(
      "--set <KEY=VALUE>",
      "recipe input; see bench resources <family>",
      (v, p: string[]) => [...p, v],
      [],
    )
    .option(
      "--authorized <resource>",
      "acknowledge that you have completed the official access requirements",
      (v, p: string[]) => [...p, v],
      [],
    )
    .option(
      "--registration-file <path>",
      "import an existing benchmark definition after validation",
      (v) => optionPath("--registration-file", v),
    )
    .option(
      "--proxy <url>",
      "HTTP download proxy without credentials; applies only to this preparation",
    )
    .option(
      "--token-env <name>",
      "daemon environment variable holding the download token; never the token itself",
    )
    .option("--json", "print JSON")
    .action(
      async (
        family: string,
        o: {
          plan?: boolean;
          integration?: string;
          name?: string;
          directory?: string;
          reuse: string[];
          set: string[];
          authorized: string[];
          registrationFile?: string;
          proxy?: string;
          tokenEnv?: string;
          json?: boolean;
        },
      ) => {
        const { registration, ...values } = kv(o.set, "--set");
        const body = {
          integration: o.integration,
          name: o.name,
          directory: o.directory,
          reuse: Object.fromEntries(
            Object.entries(kv(o.reuse, "--reuse")).map(([key, path]) => [
              key,
              optionPath("--reuse", path),
            ]),
          ),
          values,
          authorized: o.authorized,
          registrationFile:
            o.registrationFile ??
            (registration === undefined
              ? undefined
              : optionPath("--set registration", registration)),
          proxy: o.proxy,
          tokenEnv: o.tokenEnv,
        };
        checkInput(BenchIdentity.shape.id, family, "bench prepare family");
        checkInput(PreparationInput, body, "bench prepare");
        const api = await client();
        if (o.plan) {
          const preview = await api.benchPreparePlan(family, body);
          print(o.json, preview, () => formatPreview(preview));
          return;
        }
        const run = await api.benchPrepare(family, body);
        print(
          o.json,
          run,
          () =>
            `${run.id}: preparing ${family}\nFollow: orbit logs ${run.id} -f\nWait: orbit wait ${run.id}\nRegistration status: orbit bench preparation ${run.id}`,
        );
      },
    );
  bench
    .command("preparation <run>")
    .description("show resource preparation, required actions and registration results")
    .option("--json", "print JSON")
    .action(async (id: string, o: { json?: boolean }) => {
      const status = await (await client()).benchPreparation(id);
      print(o.json, status, () =>
        [
          registrationStatus(status),
          ...status.registrations.map((n) => `Registered: ${n}`),
          ...Object.entries(status.sourceRevisions ?? {}).map(
            ([id, commit]) => `Source ${id}: ${commit}`,
          ),
          ...status.pending.map((p) => `Action needed: ${p}`),
        ].join("\n"),
      );
    });
}
