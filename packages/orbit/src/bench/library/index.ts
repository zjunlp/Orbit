// The Benchmark library (L2): registered benchmarks, their adapters and cached task listings, and
// dataset preparation. The evaluation engine asks it what a benchmark is and what it offers; the
// library never evaluates.
import { accessSync, constants, existsSync, statSync } from "node:fs";
import type { OrbitPaths } from "../../config/paths.ts";
import {
  type AdapterTasksResponse,
  BenchLabels,
  type Benchmark,
  BenchmarkInput,
  type BenchRegistrationCheck,
  type BenchTask,
  type BenchTaskList,
  benchCoverage,
} from "../../contracts/index.ts";
import { contentDigest } from "../../lib/content-digest.ts";
import { NotFoundError, UserError } from "../../lib/errors.ts";
import { nowIso } from "../../lib/ids.ts";
import type { RunService } from "../../runs/service.ts";
import type { Store } from "../../store/index.ts";
import { DatasetRegistry } from "../../workspace/datasets.ts";
import { AdapterClient } from "./adapter-client.ts";
import { supportedBenchmarks } from "./benchmarks/index.ts";
import { contentReview, type ReviewedListing, reviewContent } from "./content.ts";
import { DatasetPulls } from "./dataset-pull.ts";
import { BenchmarkPreparation } from "./preparation.ts";
import {
  type BenchmarkRegistry,
  benchmarkExecutionDigest,
  benchmarkReviewDigest,
} from "./registry.ts";
import { checkResources, loadResources, resolveResources } from "./resources.ts";

export interface Listing {
  /** Timestamp of the retained successful data. */
  at: string | null;
  /** Last completed attempt, including failures; controls refresh backoff. */
  attemptedAt?: string;
  data: ReviewedListing | null;
  error: string | null;
  refreshing: boolean;
}

export interface BenchmarkLibraryDeps {
  registry: BenchmarkRegistry;
  store: Store;
  runs: RunService;
  paths: OrbitPaths;
  /** Command running this orbit binary; built-in adapters run as `<self> __adapter <name>`. */
  self?: string[];
}

/** How long a cached task listing is shown before the catalog lists the tasks again. */
const LISTING_TTL_MS = 10 * 60_000;

interface CachedListing extends Listing {
  registrationKey: string;
  /** Keep route hints from validation until the first full task list is refreshed. */
  discovery?: Pick<BenchRegistrationCheck, "capabilities" | "coverage">;
}

const listingKey = (b: Benchmark) => `${b.createdAt}:${benchmarkExecutionDigest(b)}`;

function executable(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export class BenchmarkLibrary {
  readonly registry: BenchmarkRegistry;
  readonly datasets: DatasetRegistry;
  readonly preparation: BenchmarkPreparation;
  readonly pulls: DatasetPulls;
  private readonly self: string[] | undefined;
  private readonly paths: OrbitPaths;
  /** Task listings of registered benchmarks for the catalog, refreshed in the background. */
  private readonly listings = new Map<string, CachedListing>();
  private readonly previews = new Map<string, Promise<ReviewedListing>>();
  private listingQueue: Promise<void> = Promise.resolve();

  constructor(deps: BenchmarkLibraryDeps) {
    this.registry = deps.registry;
    this.self = deps.self;
    this.paths = deps.paths;
    this.datasets = new DatasetRegistry(deps.paths.datasets);
    const { datasets } = this;
    this.pulls = new DatasetPulls({ ...deps, self: deps.self ?? [], datasets });
    this.preparation = new BenchmarkPreparation({
      ...deps,
      self: deps.self ?? [],
      datasets,
      reusable: (resource) => this.pulls.reusable(resource),
      validate: (input) => this.validate(input),
      commit: (checked) => this.put(checked),
      registrations: () => deps.registry.list(),
      registrationLinks: (integration) =>
        new Map(
          this.supported().map((family) => {
            const route = family.integrations.find((r) =>
              integration === undefined ? r.preparation === "family" : r.id === integration,
            );
            return [family.id, route?.registrationNames ?? []];
          }),
        ),
    });
  }

  /** Discovery may use a retained listing, but never starts one or reads jobs. */
  supported(benchmarks = this.registry.list()) {
    return supportedBenchmarks(
      benchmarks.map((benchmark) => {
        const cached = this.listings.get(benchmark.name);
        const discovery =
          cached?.registrationKey === listingKey(benchmark) ? cached.discovery : null;
        return {
          benchmark,
          capabilities: discovery?.capabilities ?? null,
          listing: discovery,
        };
      }),
    );
  }

  async register(value: unknown, options: { createOnly?: boolean } = {}): Promise<Benchmark> {
    const input = BenchmarkInput.parse(value);
    const checkName = () => {
      if (options.createOnly && this.registry.get(input.name))
        throw new UserError(`benchmark already registered: ${input.name}`);
    };
    checkName();
    const checked = await this.validate(input);
    checkName();
    return this.put(checked);
  }

  unregister(name: string): boolean {
    const removed = this.registry.remove(name);
    if (removed) this.listings.delete(name);
    return removed;
  }

  async checkRegistration(value: unknown): Promise<BenchRegistrationCheck> {
    const checked = await this.validate(value);
    return { ...checked, existing: Boolean(this.registry.get(checked.definition.name)) };
  }

  /** Set discovery labels and taxonomy defaults without changing execution. */
  label(name: string, labels: BenchLabels): Benchmark {
    const b = this.benchmark(name);
    return this.registry.put({ ...b, labels: BenchLabels.parse(labels) });
  }

  benchmark(name: string): Benchmark {
    const b = this.registry.get(name);
    if (!b) throw new NotFoundError(`benchmark not found: ${name}`);
    return b;
  }

  adapter(b: Benchmark): AdapterClient {
    return new AdapterClient(b, this.self, undefined, this.paths);
  }

  /** Listing tasks can be done offline. Check the local runner only for a new submission. */
  checkRuntime(b: Benchmark): void {
    if (b.adapter !== "harbor" || b.config.runtime !== "official") return;
    const python = b.config.harborPython;
    if (!python?.startsWith("/") || !executable(python))
      throw new UserError(
        `${b.name}: harborPython must be an executable file on the daemon host. Check its permissions or register the benchmark again with -c harborPython=/absolute/path/to/python.`,
      );
  }

  /** Tasks and metrics as the adapter lists them; adapter failures are the user's to fix. */
  async infoOf(b: Benchmark, { pinInputs = true } = {}): Promise<ReviewedListing> {
    if (!existsSync(b.path)) throw new UserError(`benchmark path not found: ${b.path}`);
    try {
      const listing = await this.adapter(b).tasks();
      return pinInputs ? await reviewContent(listing) : listing;
    } catch (e) {
      throw new UserError((e as Error).message);
    }
  }

  async tasks(name: string): Promise<BenchTask[]> {
    return (await this.infoOf(this.benchmark(name))).tasks;
  }

  /** Share concurrent task and compatibility reads only. Planning and refreshes use infoOf directly. */
  previewInfo(b: Benchmark): Promise<ReviewedListing> {
    const key = contentDigest(b);
    const pending = this.previews.get(key);
    if (pending) return pending;
    const result = this.infoOf(b).finally(() => this.previews.delete(key));
    this.previews.set(key, result);
    return result;
  }

  async taskList(name: string): Promise<BenchTaskList> {
    const registration = this.benchmark(name);
    const info = await this.previewInfo(registration);
    const { benchmarkContent: _pins, ...publicInfo } = info;
    const listing = { ...publicInfo, ...contentReview(info), registration };
    const ids = info.tasks.map((task) => task.id);
    try {
      const overrides = registration.resources
        ? resolveResources(loadResources(registration.resources), ids, ids)
        : null;
      return {
        ...listing,
        ...(overrides ? { resourceOverrides: overrides } : {}),
        benchmarkDigest: benchmarkReviewDigest(registration, overrides),
      };
    } catch (e) {
      if (!(e instanceof UserError)) throw e;
      return { ...listing, resourceError: e.message };
    }
  }

  /** List the tasks now and cache them; null when the registration changed meanwhile. */
  async currentInfo(b: Benchmark): Promise<ReviewedListing | null> {
    const listing = this.listing(b);
    const info = await this.infoOf(b);
    if (!this.registrationMatches(b)) return null;
    this.remember(b, info, listing);
    return info;
  }

  /** The cached task listing of a registration (empty until listed). */
  listing(b: Benchmark): Listing {
    const registrationKey = listingKey(b);
    let listing = this.listings.get(b.name);
    if (listing?.registrationKey !== registrationKey) {
      listing = { registrationKey, at: null, data: null, error: null, refreshing: false };
      this.listings.set(b.name, listing);
    }
    return listing;
  }

  /** List a benchmark's tasks again in the background when the cached listing is old or forced. */
  refreshListing(b: Benchmark, force: boolean): void {
    const l = this.listing(b) as CachedListing;
    const attemptedAt = l.attemptedAt ?? l.at;
    const age = attemptedAt ? Date.now() - Date.parse(attemptedAt) : Number.POSITIVE_INFINITY;
    if (l.refreshing || (!force && age < LISTING_TTL_MS && (l.data || l.error))) return;
    const pending = { ...l, refreshing: true };
    this.listings.set(b.name, pending);
    // One listing at a time: adapters may start containers to list tasks.
    this.listingQueue = this.listingQueue.then(async () => {
      try {
        if (!this.listingCurrent(b, pending)) return;
        this.remember(b, await this.infoOf(b), pending);
      } catch (e) {
        if (this.listings.get(b.name) !== pending) return;
        this.listings.set(b.name, {
          ...pending,
          attemptedAt: nowIso(),
          error: (e as Error).message,
          refreshing: false,
        });
      }
    });
  }

  private put(checked: Omit<BenchRegistrationCheck, "existing">): Benchmark {
    const b = this.registry.put(checked.definition);
    this.listings.set(b.name, {
      registrationKey: listingKey(b),
      at: null,
      data: null,
      error: null,
      refreshing: false,
      discovery: { capabilities: checked.capabilities, coverage: checked.coverage },
    });
    return b;
  }

  private async validate(value: unknown): Promise<Omit<BenchRegistrationCheck, "existing">> {
    const input = BenchmarkInput.parse(value);
    if (input.adapter === "harbor") {
      input.config.runtime ??= "official";
      if (input.config.runtime !== "official")
        throw new UserError(
          "The Orbit Harbor runtime has been retired. Use runtime=official and harborPython.",
        );
      if (!input.config.harborPython?.startsWith("/"))
        throw new UserError(
          "Supply -c harborPython=/absolute/path/to/python for an official Harbor Trial.",
        );
    }
    if (!existsSync(input.path)) throw new UserError(`benchmark path not found: ${input.path}`);
    if (input.adapter.startsWith("/") && !executable(input.adapter))
      throw new UserError(`adapter is not an executable file: ${input.adapter}`);
    const currentResources = input.resources ? checkResources(input.resources) : null;
    const info = await this.infoOf(
      { ...input, createdAt: "", updatedAt: "" },
      { pinInputs: false },
    );
    const { tasks } = info;
    if (input.adapter === "harbor" && !tasks.length)
      throw new UserError(
        `No Harbor tasks found in ${input.path}. Choose a directory containing task.toml or a collection of tasks. When tasks/ exists, only that subtree is searched, up to four levels deep.`,
      );
    const resourceFile = currentResources?.() ?? null;
    if (resourceFile) {
      const ids = tasks.map((t) => t.id);
      resolveResources(resourceFile, ids, ids);
    }
    const labels = input.labels ?? this.registry.get(input.name)?.labels;
    return {
      definition: { ...input, ...(labels ? { labels } : {}) },
      resourceFile,
      coverage: benchCoverage(tasks),
      metrics: info.metrics ?? [],
      ...(info.capabilities ? { capabilities: info.capabilities } : {}),
    };
  }

  private registrationMatches(b: Benchmark): boolean {
    const current = this.registry.get(b.name);
    return current !== null && listingKey(current) === listingKey(b);
  }

  private listingCurrent(b: Benchmark, listing: Listing): boolean {
    return this.listings.get(b.name) === listing && this.registrationMatches(b);
  }

  private remember(b: Benchmark, data: AdapterTasksResponse, listing: Listing): void {
    if (!this.listingCurrent(b, listing)) return;
    this.listings.set(b.name, {
      registrationKey: listingKey(b),
      at: nowIso(),
      discovery: { capabilities: data.capabilities, coverage: benchCoverage(data.tasks) },
      data,
      error: null,
      refreshing: false,
    });
  }
}
