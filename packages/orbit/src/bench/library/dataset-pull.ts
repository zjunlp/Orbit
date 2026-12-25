// `orbit pull`: download a catalog dataset (or a direct source) as an ordinary process Run, then
// register it as a named dataset with its version and sources. Preparation reuses pulled sources.
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { OrbitPaths } from "../../config/paths.ts";
import {
  type Dataset,
  type DatasetCatalog,
  DatasetPullInput,
  type DatasetPullPreview,
  type DatasetPullStatus,
  fitRunName,
  type PreparationResource,
  type Run,
  TERMINAL_STATES,
} from "../../contracts/index.ts";
import { NotFoundError, UserError } from "../../lib/errors.ts";
import { newId, nowIso } from "../../lib/ids.ts";
import { writePrivateJson } from "../../lib/private-json.ts";
import { ensurePrivateDir } from "../../lib/safe-fs.ts";
import type { RunService } from "../../runs/service.ts";
import type { Store } from "../../store/index.ts";
import type { DatasetRegistry } from "../../workspace/datasets.ts";
import { terminalBench21Hub } from "./benchmarks/terminal-bench-2-1.ts";
import { terminalBenchHub } from "./benchmarks/terminal-bench-4.ts";
import { PullPlan, PullResult, pulledResources } from "./dataset-pull-worker.ts";
import {
  type DatasetTarget,
  datasetCatalog,
  renderUsage,
  resolveDatasetTarget,
  resourcePaths,
} from "./datasets.ts";
import { hfEndpoint } from "./huggingface.ts";
import { assertOutsideBundle } from "./preparation-recipes.ts";

const GROUP = "dataset-pull";
const EVENT = "dataset_pull";

interface Deps {
  paths: OrbitPaths;
  runs: RunService;
  store: Store;
  datasets: DatasetRegistry;
  self: string[];
  env?: NodeJS.ProcessEnv;
}

/** Same upstream bytes: kind, URL and pin (a moving revision matches its recorded commit). */
export function sameSource(
  resource: PreparationResource,
  pulled: {
    kind: string;
    url: string;
    revision?: string;
    resolved?: string;
    sha256?: string;
    includes?: string[];
  },
): boolean {
  if (resource.kind !== pulled.kind || resource.url !== pulled.url) return false;
  if (resource.sha256 && resource.sha256 !== pulled.sha256) return false;
  if (resource.revision && ![pulled.revision, pulled.resolved].includes(resource.revision))
    return false;
  // A partial Hugging Face download cannot stand in for a wider selection.
  return isDeepStrictEqual(resource.includes ?? null, pulled.includes ?? null);
}

export class DatasetPulls {
  private readonly deps: Deps;
  private readonly finishing = new Map<string, Promise<void>>();
  private stopped = false;

  constructor(deps: Deps) {
    this.deps = deps;
    deps.runs.on("change", ({ run }) => {
      if (
        !this.stopped &&
        run.spec.group === GROUP &&
        run.state === "succeeded" &&
        run.cleanup === "done"
      )
        void this.finish(run);
    });
  }

  private get root() {
    return this.deps.paths.downloads;
  }

  catalog(): DatasetCatalog {
    return { directory: this.root, entries: datasetCatalog() };
  }

  recover(): void {
    this.stopped = false;
    for (const run of this.deps.store.listRuns({ group: GROUP, limit: 10000 }))
      if (run.state === "succeeded" && run.cleanup === "done") void this.finish(run);
  }

  stop(): void {
    this.stopped = true;
  }

  /** A pulled copy of `resource` on this node, for preparation to reuse instead of downloading. */
  reusable(resource: PreparationResource): { dataset: string; path: string } | undefined {
    for (const dataset of this.deps.datasets.list())
      for (const pulled of Object.values(dataset.source?.resources ?? {}))
        if (sameSource(resource, pulled) && existsSync(pulled.path))
          return { dataset: dataset.name, path: pulled.path };
    return undefined;
  }

  private resolve(ref: string, value: unknown) {
    const input = DatasetPullInput.parse(value ?? {});
    const target: DatasetTarget = resolveDatasetTarget(ref, input);
    const version = target.version;
    const directory = resolve(input.directory ?? join(this.root, target.id, version.version));
    const name =
      input.name ??
      (version.default || !target.catalog ? target.id : `${target.id}-${version.version}`);
    const paths = resourcePaths(version, directory);
    const pending: string[] = [];
    const notes: string[] = [];
    if (version.resources.some((r) => r.kind === "harbor")) {
      input.harborPython ??= (this.deps.env ?? process.env).ORBIT_HARBOR_PYTHON;
      if (!input.harborPython?.startsWith("/") || !existsSync(input.harborPython))
        pending.push(
          "Provide --harbor-python or set ORBIT_HARBOR_PYTHON to the absolute path of a Harbor Python on the daemon.",
        );
    }
    if (version.size) notes.push(`Download size: ${version.size}`);
    if (version.notes) notes.push(version.notes);
    if (!target.catalog && target.version.resources.some((r) => !r.revision && !r.sha256))
      notes.push("Unpinned source: Orbit records what was downloaded, not a published checksum.");
    if (!target.catalog && ["main", "HEAD"].includes(version.resources[0]?.revision ?? ""))
      notes.push("Moving revision: the pulled commit is recorded with the dataset.");
    for (const r of version.resources.filter((r) => r.access === "authorization")) {
      if (!input.acceptTerms)
        pending.push(
          `${r.label}: accept the terms at ${r.authorizationUrl ?? r.url}, then pull again with --accept-terms.`,
        );
      else if (!input.tokenEnv)
        pending.push(
          `${r.label}: pass --token-env naming a daemon variable that holds your access token.`,
        );
    }
    const existing = this.deps.datasets.get(name);
    const registered = Boolean(
      existing?.source &&
        existing.path === directory &&
        version.resources.every((r) => {
          const pulled = existing.source?.resources[r.id];
          return pulled && sameSource(r, pulled);
        }),
    );
    if (existing && !registered && existing.path !== directory)
      pending.push(
        `Dataset name ${name} already points to ${existing.path}. Choose another --name or remove it with orbit data rm ${name}.`,
      );
    const endpoint = hfEndpoint(input.hfEndpoint, this.deps.env);
    if (
      endpoint !== hfEndpoint(undefined, {}) &&
      version.resources.some((r) => r.kind === "huggingface")
    )
      notes.push(`Hugging Face endpoint: ${endpoint}`);
    const preview: DatasetPullPreview = {
      ref: target.ref,
      id: target.id,
      version: version.version,
      catalog: target.catalog,
      name,
      directory,
      resources: version.resources.map((r) => ({
        id: r.id,
        kind: r.kind,
        url: r.url,
        ...(r.revision ? { revision: r.revision } : {}),
        path: paths[r.id] as string,
        access: r.access,
      })),
      registered,
      pending,
      notes,
      usage: renderUsage(version.usage, directory, paths),
    };
    return { input, target, preview, paths, endpoint };
  }

  preview(ref: string, value: unknown): DatasetPullPreview {
    return this.resolve(ref, value).preview;
  }

  async submit(ref: string, value: unknown): Promise<Run> {
    const { input, target, preview, paths, endpoint } = this.resolve(ref, value);
    if (preview.pending.length) throw new UserError(preview.pending.join("\n"));
    if (!this.deps.self.length)
      throw new UserError(
        "This daemon cannot launch dataset pulls; restart it with the installed Orbit CLI.",
      );
    const { directory } = preview;
    assertOutsideBundle(directory);
    // Earlier attempts normally leave only resource paths and their `.partial` downloads.
    const own = Object.values(paths).map((p) => p.slice(directory.length + 1).split("/")[0]);
    const foreign = existsSync(directory)
      ? readdirSync(directory).filter(
          (entry) => !own.some((o) => o && (entry === o || entry === `${o}.partial`)),
        )
      : [];
    const pulledHere =
      preview.registered ||
      this.deps.datasets.list().some((d) => d.path === directory && d.source?.ref === target.ref);
    // A crash after rename can leave a complete Hub export awaiting registration.
    // The worker verifies every file in place before accepting an existing export.
    const [resource] = target.version.resources;
    const hubExport =
      target.catalog &&
      target.version.resources.length === 1 &&
      resource &&
      (sameSource(terminalBenchHub, resource) || sameSource(terminalBench21Hub, resource)) &&
      paths[resource.id] === directory;
    if (foreign.length && !pulledHere && !hubExport)
      throw new UserError(
        `${directory} already contains other files (${foreign.slice(0, 3).join(", ")}). Choose an empty or new directory; existing files are never modified.`,
      );
    const parent = dirname(directory);
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    const canonical = join(realpathSync(parent), directory.slice(parent.length + 1));
    if (
      this.deps.store
        .listRuns({ group: GROUP, limit: 10000 })
        .some(
          (r) =>
            (!TERMINAL_STATES.includes(r.state) || r.cleanup === "pending") &&
            r.spec.tags.datasetDirectory === canonical,
        )
    )
      throw new UserError(
        "A pull into this directory is already running; follow or cancel that run first.",
      );
    const plan: PullPlan = {
      ref: target.ref,
      id: target.id,
      name: preview.name,
      catalog: target.catalog,
      version: target.version,
      directory: canonical,
      paths: Object.fromEntries(
        Object.entries(paths).map(([id, path]) => [id, canonical + path.slice(directory.length)]),
      ),
      hfEndpoint: endpoint,
      harborPython: input.harborPython,
      ...(input.tokenEnv ? { tokenEnv: input.tokenEnv } : {}),
    };
    ensurePrivateDir(this.deps.paths.bench);
    const file = join(this.deps.paths.bench, `pull-${newId()}.json`);
    writePrivateJson(file, plan);
    return await this.deps.runs.submit({
      backend: "process",
      command: [...this.deps.self, "__pull", file],
      snapshot: false,
      cwd: realpathSync(parent),
      name: fitRunName(`Pull ${target.id}@${target.version.version}`),
      group: GROUP,
      resources: { cpus: 1, memGB: 2, gpus: 0, node: this.deps.runs.nodeName },
      timeoutMin: 1440,
      tags: {
        datasetRef: target.ref,
        datasetVersion: target.version.version,
        datasetName: preview.name,
        datasetDirectory: canonical,
      },
      env: input.proxy
        ? { http_proxy: input.proxy, https_proxy: input.proxy, no_proxy: "localhost,127.0.0.1" }
        : {},
      passEnv: input.tokenEnv ? [input.tokenEnv] : [],
    });
  }

  private plan(run: Run): PullPlan | undefined {
    const file = run.spec.command.at(-1);
    if (!file?.startsWith(`${this.deps.paths.bench}/pull-`) || !existsSync(file)) return undefined;
    return PullPlan.parse(JSON.parse(readFileSync(file, "utf8")));
  }

  private outcome(id: string) {
    const event = this.deps.store.events(id).findLast((e) => e.kind === EVENT);
    return event
      ? (JSON.parse(event.message) as Pick<DatasetPullStatus, "state" | "pending"> & {
          dataset?: string;
        })
      : undefined;
  }

  async status(id: string): Promise<DatasetPullStatus> {
    const run = this.deps.store.getRun(id);
    if (!run || run.spec.group !== GROUP) throw new NotFoundError(`Dataset pull not found: ${id}`);
    if (run.state === "succeeded" && run.cleanup === "done") await this.finish(run);
    const plan = this.plan(run);
    const outcome = this.outcome(id);
    let error = run.reason;
    const errorFile = join(this.deps.runs.dirs(run.id).output, "pull-error.json");
    if (run.state === "failed" && existsSync(errorFile))
      try {
        error = JSON.parse(readFileSync(errorFile, "utf8")).message ?? error;
      } catch {}
    const dataset: Dataset | null = outcome?.dataset
      ? this.deps.datasets.get(outcome.dataset)
      : null;
    return {
      run,
      ref: run.spec.tags.datasetRef ?? "",
      state:
        outcome?.state ??
        (run.state === "cancelled"
          ? "cancelled"
          : TERMINAL_STATES.includes(run.state) && run.cleanup !== "pending"
            ? "failed"
            : "running"),
      ...(dataset
        ? {
            dataset: {
              name: dataset.name,
              path: dataset.path,
              ...(dataset.version ? { version: dataset.version } : {}),
              ...(dataset.source ? { source: dataset.source } : {}),
            },
          }
        : {}),
      pending: outcome?.pending ?? (error && run.state !== "succeeded" ? [error] : []),
      usage: plan ? renderUsage(plan.version.usage, plan.directory, plan.paths) : [],
    };
  }

  private finish(run: Run): Promise<void> {
    const current = this.finishing.get(run.id);
    if (current) return current;
    if (this.outcome(run.id)) return Promise.resolve();
    const promise = this.register(run).finally(() => this.finishing.delete(run.id));
    this.finishing.set(run.id, promise);
    return promise;
  }

  private async register(run: Run): Promise<void> {
    const outcome: { state: DatasetPullStatus["state"]; pending: string[]; dataset?: string } = {
      state: "failed",
      pending: [],
    };
    try {
      const plan = this.plan(run);
      if (!plan) throw new Error("The pull plan is missing; pull again.");
      const file = join(this.deps.runs.dirs(run.id).output, "pull.json");
      if (!existsSync(file))
        throw new Error("The pull ended without a result; inspect its run log.");
      const result = PullResult.parse(JSON.parse(readFileSync(file, "utf8")));
      const existing = this.deps.datasets.get(plan.name);
      if (existing && existing.path !== plan.directory)
        throw new Error(`Dataset ${plan.name} now points to ${existing.path}; it was kept.`);
      // A direct source without a revision is known by the commit it resolved to.
      const resolved = Object.values(result.resources)[0]?.resolved;
      const version =
        !plan.catalog && plan.version.version === "latest" && resolved
          ? resolved.slice(0, 12)
          : plan.version.version;
      this.deps.datasets.record({ name: plan.name, path: plan.directory }, version, {
        ref: plan.ref,
        catalog: plan.catalog,
        version,
        resources: pulledResources(plan, result),
        pulledAt: nowIso(),
        run: run.id,
        files: result.files,
        bytes: result.bytes,
      });
      outcome.state = "pulled";
      outcome.dataset = plan.name;
    } catch (e) {
      outcome.pending.push((e as Error).message);
    }
    if (!this.stopped) this.deps.store.addEvent(run.id, EVENT, JSON.stringify(outcome));
  }
}
