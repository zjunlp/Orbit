import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { formatRun } from "../src/cli/format.ts";
import { ensureHome, orbitPaths } from "../src/config/paths.ts";
import { NodeResources, type RunSpecInput } from "../src/contracts/index.ts";
import * as docker from "../src/executor/docker.ts";
import { RunService } from "../src/runs/service.ts";
import { Store } from "../src/store/index.ts";
import { snapshotDockerfile } from "../src/workspace/snapshot.ts";

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "orbit-preflight-paths-"));
  const paths = orbitPaths({ ORBIT_HOME: join(root, "home"), ORBIT_NODE: "fixture" });
  ensureHome(paths);
  const store = new Store(paths.db);
  const resources = NodeResources.parse({
    node: paths.node,
    probedAt: new Date().toISOString(),
    gpus: [],
    gpuError: null,
    cpu: { count: 8, busy: 0, load1: 0 },
    memory: { totalGB: 32, availableGB: 30 },
    disk: { path: root, totalGB: 100, freeGB: 50 },
  });
  const runs = new RunService({ store, paths, shim: ["fixture"], probe: async () => resources });
  onTestFinished(() => {
    vi.restoreAllMocks();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  await runs.stop();
  vi.spyOn(docker, "dockerHostInfo").mockRejectedValue(new Error("unexpected Docker probe"));
  vi.spyOn(docker, "imageExists").mockRejectedValue(new Error("unexpected image probe"));
  const project = join(root, "project");
  mkdirSync(project);
  const file = join(project, "Dockerfile");
  const link = join(project, "Dockerfile.link");
  const dir = join(project, "context");
  writeFileSync(file, "FROM scratch\n");
  symlinkSync("Dockerfile", link);
  symlinkSync(".", dir);
  return { root, paths, store, runs, project, file, link, dir };
}

const base = { command: ["true"], manual: true, resources: { cpus: 1, memGB: 1, gpus: 0 } };

it("keeps the captured Dockerfile and context when the submitted project link changes", async () => {
  const { root, runs, project } = await fixture();
  execFileSync("git", ["init", "-q", project]);
  const folder = join(project, "..image");
  mkdirSync(folder);
  writeFileSync(join(folder, "recipe"), "FROM scratch\n");
  symlinkSync(join(folder, "recipe"), join(project, "absolute"));
  const alias = join(root, "link");
  symlinkSync(project, alias);
  const { id } = await runs.submit({ ...base, project: alias, dockerfile: "absolute" });
  const run = runs.get(id);
  if (!run?.code) throw new Error("snapshot missing");
  const { workspace } = runs.dirs(id);
  expect(run.spec.dockerfile).toBe(join(alias, "absolute"));
  expect(run.code.dockerfile).toBe("..image/recipe");
  expect(formatRun(run)).toContain("..image/recipe (snapshot)");
  renameSync(project, join(root, "archived"));
  mkdirSync(project);
  writeFileSync(join(project, "absolute"), "different");
  expect(snapshotDockerfile(run, workspace)).toBe("..image/recipe");
  const copy = join(workspace, "..image/recipe");
  expect(readFileSync(copy, "utf8")).toBe("FROM scratch\n");
  renameSync(copy, `${copy}.old`);
  expect(() => snapshotDockerfile(run, workspace)).toThrow(/snapshot Dockerfile/);
  symlinkSync(join(project, "absolute"), copy);
  expect(() => snapshotDockerfile(run, workspace)).toThrow(/snapshot Dockerfile/);
});

it("uses the workspace for legacy project aliases without requiring the original checkout", async () => {
  const { root, runs, project } = await fixture();
  execFileSync("git", ["init", "-q", project]);
  const alias = join(root, "link");
  symlinkSync(project, alias);
  const run = await runs.submit({ ...base, project: alias, dockerfile: "Dockerfile.link" });
  if (!run.code) throw new Error("snapshot missing");
  delete run.code.dockerfile;
  renameSync(project, join(root, "moved"));
  expect(snapshotDockerfile(run, runs.dirs(run.id).workspace)).toBe("Dockerfile");
});

it("resolves legacy absolute links and parent references within the captured repository", async () => {
  const { root, project, runs } = await fixture();
  execFileSync("git", ["init", "-q", project]);
  const alias = join(root, "link");
  const recipes = join(project, "recipes");
  symlinkSync(project, alias);
  mkdirSync(recipes);
  mkdirSync(join(project, "app"));
  writeFileSync(join(recipes, "main"), "FROM scratch\n");
  symlinkSync(recipes, join(project, "build"));
  symlinkSync(join(project, "build", "main"), join(project, "recipe"));
  const run = await runs.submit({
    ...base,
    project: join(alias, "app"),
    dockerfile: "../recipe",
  });
  if (!run.code) throw new Error("snapshot missing");
  delete run.code.dockerfile;
  renameSync(project, join(root, "old"));
  const { workspace } = runs.dirs(run.id);
  expect(snapshotDockerfile(run, workspace)).toBe("recipes/main");
  renameSync(join(workspace, "build"), join(workspace, "moved"));
  symlinkSync("recipe", join(workspace, "build"));
  expect(() => snapshotDockerfile(run, workspace)).toThrow(/Dockerfile/);
});

it("keeps an independent legacy build directory when only its project child is linked", async () => {
  const { root, runs, project } = await fixture();
  execFileSync("git", ["init", "-q", project]);
  mkdirSync(join(project, "app"));
  const build = join(root, "build");
  mkdirSync(build);
  symlinkSync(join(project, "app"), join(build, "app"));
  writeFileSync(join(build, "Dockerfile"), "FROM scratch\nLABEL source=external\n");
  const run = await runs.submit({
    ...base,
    project: join(build, "app"),
    dockerfile: "../Dockerfile",
  });
  if (!run.code) throw new Error("snapshot missing");
  expect(run.code.dockerfile).toBeNull();
  delete run.code.dockerfile;
  const { workspace } = runs.dirs(run.id);
  expect(snapshotDockerfile(run, workspace)).toBeNull();
  renameSync(project, join(root, "moved"));
  expect(snapshotDockerfile(run, workspace)).toBeNull();
});

it("refuses incomplete Git contexts at review and submission but allows explicit external builds", async () => {
  const { root, project, runs, store } = await fixture();
  execFileSync("git", ["init", "-q", project]);
  writeFileSync(join(project, ".gitignore"), "Dockerfile\n");
  const outside = join(root, "external");
  mkdirSync(outside);
  const recipe = join(outside, "Dockerfile");
  writeFileSync(recipe, "FROM scratch\n");
  symlinkSync(recipe, join(project, "external.recipe"));
  for (const dockerfile of ["Dockerfile", "Dockerfile.link", "external.recipe"]) {
    const input = { ...base, project, dockerfile };
    const check = await runs.check(input);
    expect(check.ok).toBe(false);
    expect(check.checks.find((c) => !c.ok)?.detail).toMatch(/outside the Git snapshot/);
    await expect(runs.submit(input)).rejects.toThrow(/outside the Git snapshot/);
  }
  expect(store.listRuns()).toHaveLength(0);
  const run = await runs.submit({ ...base, project, dockerfile: recipe });
  expect(run.code?.dockerfile).toBeNull();
  expect(snapshotDockerfile(run, runs.dirs(run.id).workspace)).toBeNull();
  expect(formatRun(run)).toContain(`${recipe} (external)`);
});

it("does not send the live checkout for an outside recipe behind nested directory links", async () => {
  const { root, project, runs, store } = await fixture();
  execFileSync("git", ["init", "-q", project]);
  const alias = join(root, "alias");
  const external = join(root, "outside");
  mkdirSync(join(project, "app"));
  mkdirSync(external);
  writeFileSync(join(external, "recipe"), "FROM scratch\n");
  symlinkSync(project, alias);
  symlinkSync(external, join(project, "tools"));
  symlinkSync(join(external, "recipe"), join(project, "outside.recipe"));
  for (const [dir, dockerfile] of [
    [project, join(alias, "outside.recipe")],
    [join(alias, "app"), "../outside.recipe"],
    [join(alias, "app"), "../tools/recipe"],
  ] as const) {
    const input = { ...base, project: dir, dockerfile };
    const check = await runs.check(input);
    expect(check.checks.find((c) => !c.ok)?.detail).toMatch(/outside the Git snapshot/);
    await expect(runs.submit(input)).rejects.toThrow(/outside the Git snapshot/);
  }
  expect(store.listRuns()).toHaveLength(0);
});

it("rejects wrong path kinds and missing inputs at check and submission before creating a Run", async () => {
  const { paths, store, runs, project, file, link, dir } = await fixture();
  const broken = join(project, "missing");
  symlinkSync("absent", broken);
  const reject = async (input: Partial<RunSpecInput>, detail: string) => {
    const spec = { ...base, ...input };
    expect(await runs.check(spec)).toEqual({
      ok: false,
      checks: [{ name: "spec", ok: false, warn: false, detail }],
    });
    await expect(runs.submit(spec)).rejects.toThrow(detail);
  };
  const service = (dockerfile: string, context?: string) => ({
    image: "fixture",
    services: [{ name: "db", dockerfile, context }],
  });
  await reject({ backend: "process", cwd: file }, `cwd must be a directory: ${file}`);
  await reject({ backend: "process", cwd: link }, `cwd must be a directory: ${link}`);
  await reject({ backend: "process", cwd: "" }, "cwd not found: (empty path)");
  await reject({ backend: "process", cwd: "." }, "cwd not found: .");
  await reject({ project, dockerfile: "context" }, `dockerfile must be a regular file: ${dir}`);
  await reject({ project, dockerfile: "missing" }, `dockerfile not found: ${broken}`);
  await reject(
    { dockerfile: join(file, "nested") },
    `dockerfile not found: ${join(file, "nested")}`,
  );
  await reject(service(project), `service db: dockerfile must be a regular file: ${project}`);
  await reject(service(file, link), `service db: context must be a directory: ${link}`);
  await reject(service("Dockerfile"), "service db: Dockerfile not found (absolute paths only)");
  await reject(service(file, "."), "service db: . not found (absolute paths only)");
  expect(store.listRuns()).toEqual([]);
  expect(existsSync(paths.runs)).toBe(false);
});

it("resolves project Dockerfiles without rewriting links or checking unused image contexts", async () => {
  const { runs, project, file, link, dir } = await fixture();
  const host = await runs.submit({ ...base, backend: "process", cwd: dir });
  expect(host.spec.cwd).toBe(dir);
  const run = await runs.submit({
    ...base,
    project,
    snapshot: false,
    dockerfile: "Dockerfile.link",
    mounts: [{ source: file, target: "/input/file" }],
    services: [
      { name: "db", dockerfile: link, context: dir },
      { name: "cache", image: "fixture", context: file },
    ],
  });
  expect(run.spec.dockerfile).toBe(link);
  expect(run.spec.services[0]).toMatchObject({ dockerfile: link, context: dir });
});
