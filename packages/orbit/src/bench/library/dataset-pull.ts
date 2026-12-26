// `orbit pull`: download a catalog dataset (or a direct source) as an ordinary process Run, then
// register it as a named dataset with its version and sources. Preparation reuses pulled sources.
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { checkDownloadDirectory, type OrbitPaths, physicalPath } from "../../config/paths.ts";
import {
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
import { DATASET_PULL_GROUP as GROUP, nowIso } from "../../lib/ids.ts";
import type { RunService } from "../../runs/service.ts";
import type { Store } from "../../store/index.ts";
import type { DatasetRegistry } from "../../workspace/datasets.ts";
import { terminalBench21Hub } from "./benchmarks/terminal-bench-2-1.ts";
import { terminalBenchHub } from "./benchmarks/terminal-bench-4.ts";
import {
  checkDownloadedFile,
  downloadFileStamp,
  PullPlan,
  PullResult,
  pulledResources,
} from "./dataset-pull-worker.ts";
import {
  type DatasetTarget,
  datasetCatalog,
  renderUsage,
  resolveDatasetTarget,
  resourcePaths,
} from "./datasets.ts";
import { checkDestination, destinationGuard, partialPath } from "./download-path.ts";
import { hfEndpoint } from "./huggingface.ts";
import { savedPlanFile } from "./preparation-plan.ts";
import { assertOutsideBundle } from "./preparation-recipes.ts";
import { RunRegistration, registrationError } from "./registration.ts";

const EVENT = "dataset_pull";
type Outcome = Pick<DatasetPullStatus, "state" | "pending"> & { dataset?: string };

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
  private readonly registration: RunRegistration<Outcome>;

  constructor(deps: Deps) {
    this.deps = deps;
    this.registration = new RunRegistration(deps, {
      group: GROUP,
      event: EVENT,
      register: (run) => this.register(run),
    });
  }

  private get root() {
    return this.deps.paths.downloads;
  }

  catalog(): DatasetCatalog {
    return { directory: this.root, entries: datasetCatalog() };
  }

  recover(): void {
    this.registration.recover();
  }

  stop(): void {
    this.registration.stop();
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
    const sameDirectory = existing && physicalPath(existing.path) === physicalPath(directory);
    const registered = Boolean(
      existing?.source &&
        sameDirectory &&
        version.resources.every((r) => {
          const pulled = existing.source?.resources[r.id];
          return pulled && sameSource(r, pulled);
        }),
    );
    if (existing && !sameDirectory)
      pending.push(
        `Dataset name ${name} already points to ${existing.path}. Choose another --name or remove it with orbit data rm ${name}.`,
      );
    let reuseFile: PullPlan["reuseFile"];
    const [file] = version.resources;
    if (!target.catalog && file?.kind === "file" && !file.sha256) {
      const path = paths[file.id] as string;
      const stamp = downloadFileStamp(path);
      if (stamp) {
        const previous = this.deps.datasets
          .list()
          .map((dataset) => dataset.source?.resources[file.id])
          .find(
            (source) =>
              source &&
              sameSource(file, source) &&
              physicalPath(source.path) === physicalPath(path),
          );
        if (previous) reuseFile = { stamp, sha256: previous.sha256 };
        else
          pending.push(
            `${path} already exists without a matching source. Provide --sha256 to verify it or choose a new destination with --to.`,
          );
      }
    }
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
    return { input, target, preview, paths, endpoint, reuseFile };
  }

  preview(ref: string, value: unknown): DatasetPullPreview {
    return this.resolve(ref, value).preview;
  }

  async submit(ref: string, value: unknown): Promise<Run> {
    const { input, target, preview, paths, endpoint, reuseFile } = this.resolve(ref, value);
    if (preview.pending.length) throw new UserError(preview.pending.join("\n"));
    if (!this.deps.self.length)
      throw new UserError(
        "This daemon cannot launch dataset pulls; restart it with the installed Orbit CLI.",
      );
    const { directory } = preview;
    await this.deps.runs.requireSubmissionStorage();
    assertOutsideBundle(directory);
    const canonical = checkDownloadDirectory(this.deps.paths, directory, "downloads");
    // Earlier attempts normally leave only resource paths and their `.partial` downloads.
    const own = new Set<string>();
    for (const resource of target.version.resources) {
      const path = paths[resource.id] as string;
      if (path === directory) continue;
      for (const allowed of [path, partialPath(resource, path)])
        own.add(allowed.slice(directory.length + 1).split("/")[0] as string);
    }
    const foreign = existsSync(directory)
      ? readdirSync(directory).filter((entry) => !own.has(entry))
      : [];
    const pulledHere =
      preview.registered ||
      this.deps.datasets
        .list()
        .some((d) => d.source?.ref === target.ref && physicalPath(d.path) === canonical);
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
    const destination = join(realpathSync(parent), basename(directory));
    const plan: PullPlan = {
      ref: target.ref,
      id: target.id,
      name: preview.name,
      catalog: target.catalog,
      version: target.version,
      directory: destination,
      destinationGuard: destinationGuard(destination),
      reuseFile,
      paths: Object.fromEntries(
        Object.entries(paths).map(([id, path]) => [id, destination + path.slice(directory.length)]),
      ),
      hfEndpoint: endpoint,
      harborPython: input.harborPython,
      ...(input.tokenEnv ? { tokenEnv: input.tokenEnv } : {}),
    };
    return this.registration.submit(canonical, () =>
      this.deps.runs.submit(
        {
          backend: "process",
          command: [...this.deps.self, "__pull"],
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
        },
        { processPlan: plan },
      ),
    );
  }

  private plan(run: Run): PullPlan | undefined {
    const file = savedPlanFile(this.deps.paths, run, "pull");
    if (!file) return undefined;
    return PullPlan.parse(JSON.parse(readFileSync(file, "utf8")));
  }

  async status(id: string): Promise<DatasetPullStatus> {
    const run = this.deps.store.getRun(id);
    if (!run || run.spec.group !== GROUP) throw new NotFoundError(`Dataset pull not found: ${id}`);
    const outcome = await this.registration.outcome(run);
    const plan = this.plan(run);
    let error = run.reason;
    const errorFile = join(this.deps.runs.recordDirs(run.id).output, "pull-error.json");
    if (run.state === "failed" && existsSync(errorFile))
      try {
        error = JSON.parse(readFileSync(errorFile, "utf8")).message ?? error;
      } catch {}
    const current = outcome?.dataset ? this.deps.datasets.get(outcome.dataset) : null;
    const dataset = current?.source?.run === id ? current : null;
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
      usage:
        outcome?.dataset && !dataset
          ? [`No current registration for ${outcome.dataset} from this Run. Check orbit data ls.`]
          : plan
            ? renderUsage(plan.version.usage, plan.directory, plan.paths)
            : [],
    };
  }

  private async register(run: Run): Promise<Outcome> {
    const outcome: Outcome = {
      state: "failed",
      pending: [],
    };
    try {
      const plan = this.plan(run);
      if (!plan) throw new Error("The pull plan is missing; pull again.");
      const file = join(this.deps.runs.recordDirs(run.id).output, "pull.json");
      if (!existsSync(file))
        throw new Error("The pull ended without a result; inspect its run log.");
      const result = PullResult.parse(JSON.parse(readFileSync(file, "utf8")));
      checkDestination(plan.directory, result.destinationGuard);
      for (const [id, entry] of Object.entries(result.resources))
        if (entry.stamp) checkDownloadedFile(plan.paths[id] as string, entry.stamp);
      const existing = this.deps.datasets.get(plan.name);
      if (existing && physicalPath(existing.path) !== physicalPath(plan.directory))
        throw new Error(`Dataset ${plan.name} now points to ${existing.path}; it was kept.`);
      const source = existing?.source;
      if (source) {
        if (source.run === run.id) return { state: "pulled", dataset: plan.name, pending: [] };
        const previous = source.run && this.deps.store.getRun(source.run);
        if ((previous ? previous.createdAt : source.pulledAt) > run.createdAt)
          throw new Error(`Dataset ${plan.name} was registered by a newer pull and was kept.`);
      }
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
      outcome.pending.push(registrationError(this.deps.paths, e));
    }
    return outcome;
  }
}
