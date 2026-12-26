// Real Run admission paths, worker plans and private SQLite. Scheduling and Hub transfers are doubles.
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { DatasetPulls } from "../src/bench/library/dataset-pull.ts";
import { PullPlan, pullDataset } from "../src/bench/library/dataset-pull-worker.ts";
import { hfDownload } from "../src/bench/library/huggingface.ts";
import { BenchmarkPreparation } from "../src/bench/library/preparation.ts";
import { PreparationPlan, prepareResources } from "../src/bench/library/preparation-worker.ts";
import { bindDataDirectory, bindStateHome, ensureHome, orbitPaths } from "../src/config/paths.ts";
import type { DoctorCheck, Run } from "../src/contracts/index.ts";
import { RunService } from "../src/runs/service.ts";
import { prepareRunOutput } from "../src/runs/submission.ts";
import { Store } from "../src/store/index.ts";
import { DatasetRegistry } from "../src/workspace/datasets.ts";

vi.mock("../src/bench/library/huggingface.ts", async (original) => ({
  ...(await original<typeof import("../src/bench/library/huggingface.ts")>()),
  hfCheck: vi.fn(async () => "a".repeat(40)),
  hfDownload: vi.fn(async (_url: string, _revision: string, partial: string) => {
    mkdirSync(partial, { recursive: true });
    writeFileSync(join(partial, "new"), "ok");
    return { resolved: "a".repeat(40), files: 1, bytes: 2 };
  }),
}));

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

function fixture(layout = "default") {
  const root = mkdtempSync(join(tmpdir(), "orbit-download-"));
  const home = join(root, "state");
  const env: NodeJS.ProcessEnv = { ORBIT_HOME: home };
  if (layout === "legacy") mkdirSync(join(home, "runs"), { recursive: true });
  if (layout === "nested") env.ORBIT_DATA = join(home, "datasets");
  if (layout === "external") {
    mkdirSync(join(root, "disk"));
    env.ORBIT_DATA = join(root, "storage");
    symlinkSync(join(root, "disk"), env.ORBIT_DATA);
  }
  const initial = orbitPaths(env);
  ensureHome(initial);
  const paths = bindDataDirectory(bindStateHome(initial));
  const store = new Store(paths.db);
  const runs = new RunService({ paths, store, probe: vi.fn() });
  vi.spyOn(runs, "tick").mockResolvedValue();
  vi.spyOn(
    runs as unknown as { preflight(): Promise<DoctorCheck[]> },
    "preflight",
  ).mockResolvedValue([]);
  const datasets = new DatasetRegistry(paths.datasets);
  const deps = { runs, store, paths, datasets, self: ["fixture"] };
  const pulls = new DatasetPulls(deps);
  const validate = vi.fn();
  const commit = vi.fn();
  const preparations = new BenchmarkPreparation({
    ...deps,
    registrations: () => [],
    validate,
    commit,
  });
  cleanup.push(async () => {
    preparations.stop();
    pulls.stop();
    await runs.stop();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const pull = (directory?: string) => pulls.submit("hf:org/demo", { directory });
  const prepare = (directory?: string) =>
    preparations.submit("textarena", {
      directory,
      registrationFile: join(root, "registration.json"),
    });
  const plan = (run: Run) => JSON.parse(readFileSync(runs.dirs(run.id).processPlan, "utf8"));
  return { ...deps, root, pull, prepare, plan, pulls, preparations, validate, commit };
}

it.each(["default", "legacy", "external", "nested"])(
  "keeps ordinary downloads under the %s layout",
  async (layout) => {
    const f = fixture(layout);
    const plan = PullPlan.parse(f.plan(await f.pull()));
    const directory = join(realpathSync(f.paths.data), "datasets", "demo", "latest");
    expect(plan.directory).toBe(directory);
    expect(existsSync(directory)).toBe(false);
    expect((await pullDataset(plan)).files).toBe(1);
    const prep = PreparationPlan.parse(f.plan(await f.prepare()));
    expect(prep.directory).toBe(join(realpathSync(f.paths.data), "bench-resources", "textarena"));
    expect(readdirSync(prep.directory)).toEqual([".orbit-preparation.json"]);
  },
);

it.each(["pull", "prepare"] as const)(
  "protects Orbit-owned paths and their aliases before %s creates files",
  async (kind) => {
    const f = fixture("external");
    const alias = join(f.root, "alias");
    symlinkSync(f.paths.home, alias);
    const configured = join(f.root, "configured-disk");
    writeFileSync(f.paths.config, JSON.stringify({ dataDir: configured }));
    for (const target of [
      f.paths.home,
      f.paths.data,
      join(alias, "tmp", "test"),
      join(alias, "orbit.db.backups", "test"),
      join(alias, "auth.json", "test"),
      join(f.root, "disk", "runs", "id", "test"),
      join(configured, "runs", "id", "test"),
      join(f.paths.bench, "id", "test"),
      join(f.paths.agentVersions, "agent", "release"),
      join(f.paths.bundles, "test"),
      f.paths.downloads,
      f.paths.preparations,
      join(kind === "pull" ? f.paths.preparations : f.paths.downloads, "test"),
    ])
      await expect(f[kind](target)).rejects.toThrow(/reserved/);
    expect(readdirSync(f.paths.data)).toEqual([]);
    expect(existsSync(configured)).toBe(false);
    expect(existsSync(f.paths.tmp)).toBe(false);
    const external = join(f.paths.data, "my-downloads", "dataset");
    expect((await f[kind](external)).state).toBe("queued");
  },
);

it("does not follow an external parent replaced while the pull was queued", async () => {
  const f = fixture();
  const parent = join(f.root, "target");
  const plan = PullPlan.parse(f.plan(await f.pull(join(parent, "dataset"))));
  renameSync(parent, join(f.root, "original"));
  const other = join(f.root, "other");
  mkdirSync(other);
  symlinkSync(other, parent);
  await expect(pullDataset(plan)).rejects.toThrow(/download directory changed/);
  expect(readdirSync(other)).toEqual([]);
  expect(hfDownload).not.toHaveBeenCalled();
});

it.each(["default", "legacy"])(
  "does not create a second %s data layout via download options",
  async (layout) => {
    const f = fixture(layout);
    const alternate = layout === "default" ? f.paths.home : join(f.paths.home, "data");
    await expect(f.pull(join(alternate, "datasets", "other"))).rejects.toThrow(/reserved/);
    await expect(f.prepare(join(alternate, "bench-resources", "other"))).rejects.toThrow(
      /reserved/,
    );
    await expect(f.pull(join(alternate, "cache", "bundles", "other"))).rejects.toThrow(/reserved/);
    await expect(f.prepare(join(alternate, "cache", "manifest-tasks"))).rejects.toThrow(/reserved/);
    await expect(f.pull(join(f.paths.manifestTasks, "other"))).rejects.toThrow(/reserved/);
    expect(existsSync(f.paths.manifestTasks)).toBe(false);
    expect(orbitPaths({ ORBIT_HOME: f.paths.home }).dataSource).toBe(layout);
  },
);

it("keeps preparation from creating a marker in a destination reserved by a queued pull", async () => {
  const f = fixture();
  const alias = join(f.root, "alias");
  symlinkSync(f.root, alias);
  const directory = join(f.root, "new");
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const submit = f.runs.submit.bind(f.runs);
  vi.spyOn(f.runs, "submit").mockImplementationOnce(async (...args) => {
    entered.resolve();
    await resume.promise;
    return submit(...args);
  });
  const pull = f.pull(directory);
  try {
    await entered.promise;
    await expect(f.prepare(join(alias, "new"))).rejects.toThrow(/already running/);
  } finally {
    resume.resolve();
    await pull;
  }
  await expect(f.prepare(directory)).rejects.toThrow(/already running/);
  expect(existsSync(directory)).toBe(false);
  await expect(f.prepare(join(f.root, "another"))).resolves.toMatchObject({ state: "queued" });
});

it.each(["pull", "prepare"] as const)(
  "refuses a replacement directory before %s worker writes",
  async (kind) => {
    const f = fixture();
    const directory = join(f.root, "work");
    mkdirSync(directory);
    const plan = f.plan(await f[kind](directory));
    renameSync(directory, join(f.root, "old"));
    mkdirSync(directory);
    const action =
      kind === "pull"
        ? pullDataset(PullPlan.parse(plan))
        : prepareResources(PreparationPlan.parse(plan));
    await expect(action).rejects.toThrow(/download directory changed/);
    expect(readdirSync(directory)).toEqual([]);
    expect(hfDownload).not.toHaveBeenCalled();
  },
);

it("resumes a partial export through an alias and rechecks publication before registration", async () => {
  const f = fixture();
  const parent = join(f.root, "target");
  const directory = join(parent, "dataset");
  const alias = join(f.root, "alias");
  mkdirSync(directory, { recursive: true });
  symlinkSync(parent, alias);
  mkdirSync(`${directory}.partial`);
  writeFileSync(join(`${directory}.partial`, "cached"), "kept");
  const run = await f.pull(join(alias, "dataset"));
  const plan = PullPlan.parse(f.plan(run));
  expect(plan.directory).toBe(directory);
  const result = await pullDataset(plan);
  expect(readFileSync(join(directory, "cached"), "utf8")).toBe("kept");
  prepareRunOutput(f.runs.dirs(run.id));
  writeFileSync(join(f.runs.dirs(run.id).output, "pull.json"), JSON.stringify(result));
  f.store.putRun({ ...run, state: "succeeded", cleanup: "done" });
  const original = join(parent, "original");
  renameSync(directory, original);
  mkdirSync(directory);
  await expect(f.pulls.status(run.id)).rejects.toThrow(/download directory changed/);
  expect(f.datasets.list()).toEqual([]);
  renameSync(directory, join(parent, "replacement"));
  renameSync(original, directory);
  await expect(f.pulls.status(run.id)).resolves.toMatchObject({ state: "pulled" });
});

it("rechecks preparation after asynchronous validation and before a retry", async () => {
  const f = fixture();
  const directory = join(f.root, "work");
  const run = await f.prepare(directory);
  const result = {
    resources: {},
    definitions: [{ name: "fixture", adapter: "manifest", path: directory }],
    datasets: [],
    pending: [],
  };
  prepareRunOutput(f.runs.dirs(run.id));
  writeFileSync(join(f.runs.dirs(run.id).output, "preparation.json"), JSON.stringify(result));
  f.store.putRun({ ...run, state: "succeeded", cleanup: "done" });
  f.validate.mockImplementationOnce(async () => {
    renameSync(directory, join(f.root, "original"));
    mkdirSync(directory);
    return {};
  });
  await expect(f.preparations.status(run.id)).rejects.toThrow(/download directory changed/);
  await expect(f.preparations.status(run.id)).rejects.toThrow(/download directory changed/);
  expect(f.validate).toHaveBeenCalledTimes(1);
  expect(f.commit).not.toHaveBeenCalled();
});

it("can still run a saved pull plan created before directory identities were added", async () => {
  const f = fixture();
  const saved = f.plan(await f.pull());
  delete saved.destinationGuard;
  await expect(pullDataset(PullPlan.parse(saved))).resolves.toMatchObject({ files: 1 });
});

const firstUrl = "https://first.invalid/archive.dat";
const secondUrl = "https://second.invalid/archive.dat";
const contents = "a known set of bytes";
const checksum = createHash("sha256").update(contents).digest("hex");

function existingFile(registered = true) {
  const f = fixture();
  const { directory } = f.pulls.preview(firstUrl, {});
  mkdirSync(directory, { recursive: true });
  const file = join(directory, "archive.dat");
  writeFileSync(file, contents);
  if (registered)
    f.datasets.record({ name: "archive", path: directory }, "latest", {
      ref: firstUrl,
      catalog: false,
      version: "latest",
      pulledAt: "2026-01-01T00:00:00Z",
      resources: { file: { kind: "file", url: firstUrl, path: file } },
      files: 1,
      bytes: contents.length,
    });
  return { ...f, directory, file };
}

it.each([false, true])(
  "does not relabel an unpinned file by basename (registered %s)",
  async (registered) => {
    const f = existingFile(registered);
    const before = f.datasets.list();
    expect(f.pulls.preview(secondUrl, {}).pending.join(" ")).toContain("--sha256");
    await expect(f.pulls.submit(secondUrl, {})).rejects.toThrow("--sha256");
    expect(f.datasets.list()).toEqual(before);
    expect([...f.store.queuedRuns()]).toHaveLength(0);
    expect(readFileSync(f.file, "utf8")).toBe(contents);
  },
);

it("accepts a verified mirror and preserves the original registration on mismatch", async () => {
  const f = existingFile();
  const run = await f.pulls.submit(secondUrl, { sha256: checksum });
  const plan = PullPlan.parse(f.plan(run));
  await expect(pullDataset(plan)).resolves.toMatchObject({ files: 1, bytes: contents.length });
  writeFileSync(f.file, "changed");
  await expect(pullDataset(plan)).rejects.toThrow("SHA-256 mismatch");
  expect(f.datasets.get("archive")?.source?.ref).toBe(firstUrl);
});

it("recognizes a repeated pull through an alias and checks the source again after queueing", async () => {
  const f = existingFile();
  const alias = join(f.root, "alias");
  symlinkSync(f.paths.downloads, alias);
  const opts = { directory: join(alias, "archive", "latest") };
  expect(f.pulls.preview(firstUrl, opts)).toMatchObject({ registered: true, pending: [] });
  const run = await f.pulls.submit(firstUrl, opts);
  const plan = PullPlan.parse(f.plan(run));
  const result = await pullDataset(plan);
  expect(result.resources.file).toMatchObject({ sha256: checksum });
  prepareRunOutput(f.runs.dirs(run.id));
  writeFileSync(join(f.runs.dirs(run.id).output, "pull.json"), JSON.stringify(result));
  f.store.putRun({ ...run, state: "succeeded", cleanup: "done" });
  renameSync(f.file, `${f.file}.old`);
  writeFileSync(f.file, "other bytes");
  await expect(pullDataset(plan)).rejects.toThrow(/file changed/i);
  await expect(f.pulls.status(run.id)).rejects.toThrow(/file changed/i);
  expect(f.datasets.get("archive")?.source?.run).toBeUndefined();
});
