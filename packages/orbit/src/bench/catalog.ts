// The catalog page (design §7.8): one entry per registered benchmark, from its cached task
// listing, its calibration jobs and the real methods its jobs ran. Pure; the service caches the
// listings and reads the store.
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import {
  type BenchCapabilities,
  type BenchCatalogJob,
  type BenchIdentity,
  type Benchmark,
  type BenchTask,
  type BenchTaxonomy,
  benchCoverage,
  type CalibrationReport,
  type CatalogEntry,
  type CatalogMethod,
  isAgentMethod,
  type Method,
  type MethodSummary,
  TAXONOMY_VALUES,
  type TaxonomyField,
} from "../contracts/index.ts";
import { methodBasis, revisionOf } from "../harness/revision.ts";
import { contentDigest, stableDigest } from "../lib/content-digest.ts";
import { contentReview, type ReviewedListing } from "./library/content.ts";
import type { Listing } from "./library/index.ts";
import { legacyTaxonomy, matchesRegistration } from "./library/registry.ts";

/** What makes two methods of different jobs the same method. */
export function methodKey(m: Method): string {
  if (m.agent === "policy")
    return `policy · ${m.policyRef ?? "?"}@${m.policySnapshot?.version ?? "?"} · ${contentDigest(m.policySnapshot ?? {}).slice(7, 23)}`;
  if (m.agent === "external") return `external · ${m.entrypoint ?? "?"}`;
  return [m.agent, m.model ?? "default model", m.effort].filter(Boolean).join(" · ");
}

export function catalogListing(at: string, data: ReviewedListing): CatalogEntry["listing"] {
  const tagged = data.tasks.filter((t) => t.tags.oracle !== undefined);
  return {
    at,
    ...contentReview(data),
    capabilities: data.capabilities ?? null,
    metrics: data.metrics ?? [],
    official: data.official ?? null,
    coverage: benchCoverage(data.tasks),
    oracleTasks: tagged.length
      ? tagged.filter((t) => t.supported && t.tags.oracle === "full").length
      : null,
  };
}

/**
 * What benchmark a registration is: its own labels, else its adapter's declaration, else its
 * adapter and data path (design §7.8).
 */
export function benchIdentity(
  b: Benchmark,
  caps: BenchCapabilities | null,
): { identity: BenchIdentity; source: "label" | "adapter" | "derived" } {
  if (b.labels?.identity) return { identity: b.labels.identity, source: "label" };
  if (caps?.identity) return { identity: caps.identity, source: "adapter" };
  let path = resolve(b.path);
  try {
    path = realpathSync(path);
  } catch {}
  return {
    identity: { id: `derived-${stableDigest([b.adapter, path])}`, name: b.name },
    source: "derived",
  };
}

/** Specific fields replace defaults; null and [] deliberately prevent inheritance. */
export function resolveTaxonomy(...layers: (BenchTaxonomy | undefined)[]): BenchTaxonomy {
  const values: Record<string, string[] | null> = {};
  for (const layer of layers) {
    for (const [key, value] of Object.entries(layer ?? {})) {
      if (value !== undefined) values[key] = value;
    }
  }
  const result: Record<string, string[] | null> = {};
  for (const field of Object.keys(TAXONOMY_VALUES)) {
    const value = values[field];
    if (value !== undefined) result[field] = value === null ? null : [...new Set(value)].sort();
  }
  return result as BenchTaxonomy;
}

/** Preserve conjunctions at task scope, while compressing identical descriptors for the catalog. */
export function catalogTaxonomy(
  benchmark: Benchmark,
  capabilities: BenchCapabilities | null,
  tasks: BenchTask[] | null,
): Pick<CatalogEntry, "taxonomy" | "taxonomyGroups"> {
  const defaults = resolveTaxonomy(capabilities?.taxonomy, benchmark.labels?.taxonomy);
  if (tasks === null || (tasks.length > 0 && tasks.every((t) => !t.taxonomy && !t.tags.domain)))
    return {
      taxonomy: defaults,
      taxonomyGroups: [{ taxonomy: defaults, taskCount: tasks?.length ?? null }],
    };
  const groups = new Map<string, { taxonomy: BenchTaxonomy; taskCount: number }>();
  for (const task of tasks) {
    const taxonomy = resolveTaxonomy(
      defaults,
      legacyTaxonomy(task.tags.domain ? [task.tags.domain] : undefined),
      task.taxonomy,
    );
    const key = JSON.stringify(taxonomy);
    const group = groups.get(key);
    if (group) group.taskCount++;
    else groups.set(key, { taxonomy, taskCount: 1 });
  }
  const taxonomyGroups = [...groups.values()];
  const union: Record<string, string[] | null> = {};
  for (const field of Object.keys(TAXONOMY_VALUES) as TaxonomyField[]) {
    const values = taxonomyGroups.map((g) => g.taxonomy[field]);
    const known = values.filter((v): v is NonNullable<typeof v> => Array.isArray(v));
    if (known.length) union[field] = [...new Set(known.flat())].sort();
    else if (values.some((v) => v === null)) union[field] = null;
  }
  return { taxonomy: union as BenchTaxonomy, taxonomyGroups };
}

/** The current listing takes precedence, even when it declares no capabilities. */
export function registrationEvidence<T extends BenchCatalogJob>(
  benchmark: Benchmark,
  listing: Listing,
  jobs: T[],
) {
  const reviewed = listing.data ? contentReview(listing.data) : undefined;
  const matching = jobs.filter(matchesRegistration(benchmark, reviewed));
  const capabilities =
    listing.data && listing.at
      ? (listing.data.capabilities ?? null)
      : (matching.find((j) => j.capabilities)?.capabilities ?? null);
  return { matching, capabilities };
}

/** Count every matching Job, newest first. Only the latest Job for each key needs scores. */
export function catalogHistory(benchmark: Benchmark, listing: Listing, jobs: BenchCatalogJob[]) {
  const { matching, capabilities } = registrationEvidence(benchmark, listing, jobs);
  const groups = new Map<string, { latest: BenchCatalogJob; aliases: Method[]; jobs: number }>();
  for (const j of matching) {
    if (j.spec.calibration) continue;
    const counted = new Set<string>();
    for (const m of j.spec.methods) {
      if (!isAgentMethod(m)) continue;
      const revision =
        j.revisions[m.name] ??
        revisionOf(methodBasis(m, { authKind: null, cliVersion: null, bundleDigest: null }), true);
      const key = `${methodKey(m)} · ${revision.revision}${revision.approximate ? " (approximate)" : ""}`;
      const group = groups.get(key);
      if (!group) groups.set(key, { latest: j, aliases: [m], jobs: 1 });
      else if (group.latest === j) group.aliases.push(m);
      else if (!counted.has(key)) group.jobs++;
      counted.add(key);
    }
  }
  return { benchmark, listing, jobs, matching, capabilities, groups };
}

export function catalogEntry(
  history: ReturnType<typeof catalogHistory>,
  summaries: ReadonlyMap<string, MethodSummary[]>,
  calibrations: CalibrationReport[],
): CatalogEntry {
  const { benchmark, listing, jobs, matching, capabilities, groups } = history;
  const matchingIds = new Set(matching.map((job) => job.id));
  const unknownJobs = jobs.filter((job) => !job.benchmarkSnapshot).length;
  const methods: CatalogMethod[] = [];
  for (const [key, group] of groups) {
    const { id, createdAt, state } = group.latest;
    const scores = summaries.get(id);
    for (const m of group.aliases) {
      const summary = scores?.find((s) => s.method === m.name);
      if (!summary) continue;
      methods.push({
        key,
        agent: m.agent,
        model: m.model ?? null,
        jobs: group.jobs,
        latest: { job: id, method: m.name, createdAt, state, summary },
      });
      break;
    }
  }
  const view = listing.data && listing.at ? catalogListing(listing.at, listing.data) : null;
  const checks = calibrations.filter((check) => matchingIds.has(check.job));
  const benchmarkChecks = checks.filter((c) => c.mode !== "policy");
  const policyChecks = checks.filter((c) => c.mode === "policy");
  const { identity, source } = benchIdentity(benchmark, capabilities);
  return {
    benchmark,
    listing: view,
    capabilities,
    identity,
    identitySource: source,
    ...catalogTaxonomy(benchmark, capabilities, listing.data?.tasks ?? null),
    listingError: listing.error,
    refreshing: listing.refreshing,
    calibrations: benchmarkChecks.slice(0, 5),
    ...(policyChecks.length ? { policyChecks: policyChecks.slice(0, 5) } : {}),
    jobs: jobs.length,
    setupEvidence: {
      matchingJobs: matching.length,
      otherJobs: jobs.length - matching.length - unknownJobs,
      unknownJobs,
    },
    methods,
  };
}
