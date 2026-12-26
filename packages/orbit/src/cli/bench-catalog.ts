import type { Command } from "commander";
import type { OrbitClient } from "../client/index.ts";
import {
  type BenchCatalog,
  BenchmarkExecution,
  type SupportedBenchmark,
} from "../contracts/index.ts";
import {
  TAXONOMY_FIELDS,
  TAXONOMY_VALUES,
  type TaxonomyField,
  type TaxonomyFilters,
  taxonomyMatches,
} from "../contracts/taxonomy.ts";
import type { Print } from "./auth.ts";
import { compactTable as table } from "./format.ts";

export function parseCatalogFilters(specs: string[]): TaxonomyFilters {
  const result: Partial<Record<TaxonomyField, string[]>> = {};
  for (const spec of specs) {
    const parts = spec.split("=");
    const key = parts[0] as TaxonomyField;
    const value = parts[1];
    if (parts.length !== 2 || !key || !value?.trim())
      throw new Error(`--filter requires field=value: ${spec}`);
    if (!Object.hasOwn(TAXONOMY_VALUES, key))
      throw new Error(
        `unknown taxonomy field ${key}; use ${Object.keys(TAXONOMY_VALUES).join(", ")}`,
      );
    if (
      !(TAXONOMY_VALUES[key] as readonly string[]).includes(value) &&
      !["unlabeled", "__none__"].includes(value)
    )
      throw new Error(
        `unknown ${key} value ${value}; use ${TAXONOMY_VALUES[key].join(", ")}, unlabeled, __none__`,
      );
    result[key] ??= [];
    result[key].push(value);
  }
  return result;
}

function searchText(entry: SupportedBenchmark, registrations: string[]): string {
  const labels = entry.taxonomyGroups.flatMap((group) => [
    group.label,
    ...Object.entries(group.taxonomy).flatMap(([field, values]) => [
      field,
      ...(values ?? []).flatMap((value) => [
        value,
        TAXONOMY_FIELDS[field as TaxonomyField].values.find((v) => v.value === value)?.label ?? "",
      ]),
    ]),
  ]);
  return [
    entry.id,
    entry.name,
    entry.description,
    ...entry.suites,
    ...registrations,
    ...labels,
    ...entry.integrations.flatMap((i) => [i.id ?? "", i.name, i.scope, i.execution ?? ""]),
    entry.verification.detail,
  ]
    .join(" ")
    .toLowerCase();
}

export function selectCatalog(
  catalog: BenchCatalog,
  options: {
    family?: string;
    integration?: string;
    search?: string;
    filter?: string[];
    execution?: BenchmarkExecution;
    registered?: boolean;
  },
): BenchCatalog {
  const filters = parseCatalogFilters(options.filter ?? []);
  const words = options.search?.toLowerCase().split(/\s+/).filter(Boolean) ?? [];
  const supported: SupportedBenchmark[] = [];
  for (const family of catalog.supported) {
    if (options.family && family.id.toLowerCase() !== options.family.toLowerCase()) continue;
    const route =
      options.integration && family.integrations.find((r) => r.id === options.integration);
    if (options.integration && !route) continue;
    const entry = route
      ? {
          ...family,
          integrations: [route],
          suites: route.suites ?? [],
          registrationNames: route.registrationNames ?? [],
        }
      : family;
    let registrations = entry.registrationNames;
    if (options.execution) {
      const matching = entry.integrations.filter((r) => r.execution === options.execution);
      if (!matching.length) continue;
      registrations = matching.flatMap((r) => r.registrationNames ?? entry.registrationNames);
    }
    if (options.registered && !registrations.length) continue;
    if (!entry.taxonomyGroups.some((group) => taxonomyMatches(group.taxonomy, filters))) continue;
    const text = words.length ? searchText(entry, registrations) : "";
    if (words.every((word) => text.includes(word))) supported.push(entry);
  }
  const names = new Set(supported.flatMap((entry) => entry.registrationNames));
  return { supported, entries: catalog.entries.filter((entry) => names.has(entry.benchmark.name)) };
}

export function formatCatalog(catalog: BenchCatalog, detail: boolean): string {
  if (!catalog.supported.length) return "no matching benchmark families";
  if (!detail)
    return [
      table([
        ["FAMILY", "NAME", "EXECUTION", "ROUTES", "REGISTERED"],
        ...catalog.supported.map((entry) => [
          entry.id,
          entry.name,
          [...new Set(entry.integrations.map((i) => i.execution ?? "-"))].join(", "),
          entry.integrations.map((i) => i.name).join(", "),
          entry.registrationNames.join(", ") || "-",
        ]),
      ]),
      "",
      "Registration does not establish resource readiness or calibration.",
      "Details: orbit bench catalog <family>; local registrations: orbit bench ls",
    ].join("\n");
  return catalog.supported
    .map((entry) =>
      [
        `${entry.name} (${entry.id})`,
        entry.description,
        `Suites: ${entry.suites.join(", ") || "not specified"}`,
        ...entry.taxonomyGroups.map(
          (group) =>
            `Profile ${group.label}: ${Object.entries(group.taxonomy)
              .map(
                ([key, values]) =>
                  `${key}=${values === null ? "unknown" : values.join(",") || "none"}`,
              )
              .join("; ")}`,
        ),
        ...entry.integrations.flatMap((route) => [
          `Route ${route.name}${route.execution ? ` [${route.execution}]` : ""}: ${route.scope}`,
          ...(route.id
            ? [
                `  Integration ${route.id} · ${route.preparation === "import" ? "import definition" : "family recipe"} · local: ${route.registrationNames?.join(", ") || "none"}`,
              ]
            : []),
          `  ${route.url}`,
        ]),
        `Verification: ${entry.verification.detail}`,
        `  ${entry.verification.url}`,
        `Local registrations: ${entry.registrationNames.join(", ") || "none"}`,
        ...catalog.entries
          .filter((local) => entry.registrationNames.includes(local.benchmark.name))
          .map((local) =>
            [
              `${local.benchmark.name}: listing ${local.listing ? `${local.listing.coverage.supported}/${local.listing.coverage.total} supported tasks at ${local.listing.at}` : "not available"}; ${local.calibrations.length} recorded calibration(s)${local.setupEvidence ? " with matching registered settings" : ""}${local.listingError ? `; listing error: ${local.listingError}` : ""}`,
              ...(local.benchmark.adapter === "harbor" ||
              (local.benchmark.config?.runtime === "official" &&
                local.benchmark.config.harborPython)
                ? [
                    `  Runtime: ${local.benchmark.config.runtime === "official" ? "official Harbor" : "TS runtime retired — re-register with harborPython"}${local.benchmark.config.harborVersion ? ` ${local.benchmark.config.harborVersion}` : ""}`,
                  ]
                : []),
              ...(local.setupEvidence
                ? [
                    `  Saved evaluations: ${local.setupEvidence.matchingJobs} matching settings; ${local.setupEvidence.otherJobs} other settings; ${local.setupEvidence.unknownJobs} without a saved setup. History: orbit bench jobs`,
                  ]
                : []),
            ].join("\n"),
          ),
        "Registration does not establish resource readiness or full-suite validation.",
        `Resources and setup: orbit bench resources ${entry.id}`,
        ...entry.integrations
          .filter((r) => r.id)
          .map((r) => `Preview: orbit bench prepare ${entry.id} --integration ${r.id} --plan`),
      ].join("\n"),
    )
    .join("\n\n");
}

export function registerBenchCatalog(
  bench: Command,
  client: () => Promise<OrbitClient>,
  print: Print,
): void {
  bench
    .command("catalog [family]")
    .description("discover supported benchmark families, separately from local registrations")
    .option(
      "--search <text>",
      "match all words across descriptions, routes, local names and taxonomy labels",
    )
    .option(
      "--filter <field=value>",
      "taxonomy filter (repeatable; same field OR, different fields AND)",
      (value, previous: string[]) => [...previous, value],
      [],
    )
    .option(
      "--execution <path>",
      `families with this integration (${BenchmarkExecution.options.join(" | ")})`,
      (raw: string) => {
        const parsed = BenchmarkExecution.safeParse(raw);
        if (!parsed.success)
          throw new Error(
            `unknown execution path: ${raw}. Use ${BenchmarkExecution.options.join(", ")}`,
          );
        return parsed.data;
      },
    )
    .option("--static", "only product definitions and cached links, without refreshing adapters")
    .option("--integration <id>", "limit suites and local registrations to one integration ID")
    .option("--registered", "only families with an associated local registration")
    .option("--json", "print filtered { supported, entries }")
    .action(
      async (
        family: string | undefined,
        options: {
          search?: string;
          filter: string[];
          execution?: BenchmarkExecution;
          registered?: boolean;
          integration?: string;
          static?: boolean;
          json?: boolean;
        },
      ) => {
        parseCatalogFilters(options.filter);
        const orbit = await client();
        const catalog = options.static
          ? await orbit.benchCatalogStatic()
          : await orbit.benchCatalog();
        const result = selectCatalog(catalog, { ...options, family });
        print(options.json, result, () => formatCatalog(result, !!family));
      },
    );
}
