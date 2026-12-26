import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import {
  bindDataDirectory,
  ensureDataTree,
  ensureHome,
  orbitPaths,
  privateStateCheck,
  recordRemoval,
  runDirs,
  tightenPrivateState,
} from "../src/config/paths.ts";
import { runDoctor } from "../src/daemon/doctor.ts";
import { writeProcessEnv } from "../src/executor/docker.ts";
import { createWithId } from "../src/lib/creation.ts";
import { ensurePrivateDir } from "../src/lib/safe-fs.ts";
import { initializeRun } from "../src/runs/submission.ts";
import { Store } from "../src/store/index.ts";

vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, lstatSync: vi.fn(fs.lstatSync), fchmodSync: vi.fn(fs.fchmodSync) };
});

// Doctor tool probes are explicit doubles; permission checks use real temporary files.
vi.mock("../src/lib/exec.ts", () => ({
  exec: vi.fn(async () => ({ code: 0, stdout: "fixture", stderr: "" })),
}));
vi.mock("../src/harness/index.ts", () => ({ hostCli: vi.fn(async () => null) }));

const root = fs.mkdtempSync(join(tmpdir(), "orbit-private-state-"));
const fixture = (name: string) =>
  orbitPaths({ ORBIT_HOME: join(root, name, "home"), ORBIT_DATA: join(root, name, "data") });
const mode = (path: string) => fs.statSync(path).mode & 0o777;
afterEach(() => {
  vi.mocked(fs.lstatSync).mockReset();
  vi.mocked(fs.fchmodSync).mockReset();
  vi.restoreAllMocks();
});
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

it("keeps a same-name replacement when a staging operation fails", async () => {
  const paths = fixture("recreated-staging");
  ensureHome(paths);
  const base = ensureDataTree(paths, "runs");
  const dir = join(base, "fixture");
  await expect(
    createWithId(
      base,
      async () => {
        await Promise.resolve();
        fs.rmdirSync(dir);
        fs.mkdirSync(dir);
        fs.writeFileSync(join(dir, "keep"), "unrelated");
        throw new Error("failed preparation");
      },
      "fixture",
    ),
  ).rejects.toThrow("failed preparation");
  expect(fs.readFileSync(join(dir, "keep"), "utf8")).toBe("unrelated");
});

it("holds the next subdirectory across the cleanup yield", async () => {
  const paths = fixture("changed-child");
  ensureHome(paths);
  const dir = join(ensureDataTree(paths, "runs"), "fixture");
  fs.mkdirSync(dir);
  for (let i = 0; i < 128; i++) fs.mkdirSync(join(dir, String(i)));
  using scope = new DisposableStack();
  const target = recordRemoval(scope, paths, "runs", "fixture");
  const pending = target.remove();
  await new Promise<void>((resolve) => setImmediate(resolve));
  const remaining = fs.readdirSync(dir);
  expect(remaining).toHaveLength(1);
  const child = join(dir, remaining[0] as string);
  fs.renameSync(child, join(paths.data, "retained"));
  fs.mkdirSync(child);
  fs.writeFileSync(join(child, "keep"), "unrelated");
  await expect(pending).rejects.toThrow(/directory changed/i);
  expect(fs.readFileSync(join(child, "keep"), "utf8")).toBe("unrelated");
});

it("creates private directories and SQLite files regardless of the usual umask", async () => {
  const paths = fixture("new");
  ensureHome(paths);
  expect(fs.readdirSync(paths.home)).toEqual([]);
  expect(fs.readdirSync(paths.data)).toEqual([]);
  await createWithId(ensureDataTree(paths, "runs"), (id, keep) => {
    initializeRun(runDirs(paths, id));
    expect(mode(runDirs(paths, id).log)).toBe(0o600);
    keep();
  });
  expect(fs.readdirSync(paths.data)).toEqual(["runs"]);
  const env = join(paths.tmp, "fixture.env");
  expect(writeProcessEnv(paths, "fixture", { KEY: "fixture" })).toBe(env);
  expect(mode(env)).toBe(0o600);
  expect(fs.readFileSync(env, "utf8")).toMatch(
    /^# Orbit process environment v1 fixture \d+:\d+\nKEY=fixture\n$/,
  );
  ensurePrivateDir(paths.bench);
  ensurePrivateDir(paths.bundles);
  ensurePrivateDir(paths.manifestTasks);
  for (const path of [
    paths.home,
    paths.data,
    paths.runs,
    paths.tmp,
    paths.bench,
    dirname(paths.bundles),
    paths.bundles,
    paths.manifestTasks,
  ])
    expect(mode(path), path).toBe(0o700);
  const store = new Store(paths.db);
  try {
    store.db.exec("CREATE TABLE fixture (id INTEGER)");
    for (const path of [paths.db, `${paths.db}-wal`, `${paths.db}-shm`])
      expect(mode(path), path).toBe(0o600);
    expect(privateStateCheck(paths).warn).toBe(false);
  } finally {
    store.close();
  }
});

it("does not claim an unrelated cache in a user-provided data root", () => {
  const paths = fixture("ordinary-cache");
  ensureHome(paths);
  const cache = dirname(paths.bundles);
  fs.mkdirSync(cache);
  fs.chmodSync(cache, 0o755);
  fs.writeFileSync(join(cache, "other"), "fixture");
  tightenPrivateState(paths);
  expect(mode(cache)).toBe(0o755);
  expect(privateStateCheck(paths).warn).toBe(false);
  expect(fs.readdirSync(cache)).toEqual(["other"]);
});

it.each([0o700, 0o775])("diagnoses a shared manifest cache without changing mode %i", (child) => {
  const paths = fixture(`external-listings-${child}`);
  ensureHome(paths);
  const cache = dirname(paths.manifestTasks);
  fs.mkdirSync(paths.manifestTasks, { recursive: true });
  fs.chmodSync(cache, 0o775);
  fs.chmodSync(paths.manifestTasks, child);
  fs.writeFileSync(join(paths.manifestTasks, "unrelated"), "fixture");
  tightenPrivateState(paths, vi.fn());
  expect(mode(cache)).toBe(0o775);
  expect(mode(paths.manifestTasks)).toBe(child);
  expect(fs.readdirSync(paths.manifestTasks)).toEqual(["unrelated"]);
  expect(privateStateCheck(paths)).toMatchObject({
    warn: true,
    detail: expect.stringContaining(cache),
  });
});

function linkedData(name: string, underHome = false) {
  const { home, data } = fixture(name);
  const alias = join(underHome ? home : dirname(home), "linked-data");
  fs.mkdirSync(dirname(alias), { recursive: true, mode: 0o700 });
  fs.mkdirSync(join(data, "runs"), { recursive: true });
  for (const dir of [data, join(data, "runs")]) fs.chmodSync(dir, 0o775);
  fs.symlinkSync(data, alias);
  const paths = orbitPaths({ ORBIT_HOME: home, ORBIT_DATA: alias });
  ensureHome(paths);
  return { paths: bindDataDirectory(paths), data, alias };
}

it.each(["external", "under-home"])(
  "repairs only managed directories through an owned %s data alias",
  async (kind) => {
    const { paths, data } = linkedData(kind, kind === "under-home");
    const log = vi.fn();
    tightenPrivateState(paths, log);
    expect(mode(paths.runs)).toBe(0o700);
    expect(mode(data)).toBe(0o775);
    expect(fs.readdirSync(data)).toEqual(["runs"]);
    expect(log).toHaveBeenCalledTimes(1);
    const check = (await runDoctor(paths)).checks.find((c) => c.name === "private state");
    expect(check).toMatchObject({ ok: true, warn: false });
  },
);

it.each(["link", "directory"])("rejects a data alias replaced by another %s", (kind) => {
  const { paths, alias } = linkedData(`changed-${kind}`);
  fs.renameSync(alias, `${alias}.old`);
  if (kind === "link") {
    fs.mkdirSync(`${alias}.next`);
    fs.symlinkSync(`${alias}.next`, alias);
  }
  fs.mkdirSync(paths.runs, { recursive: true });
  fs.chmodSync(paths.runs, 0o775);
  tightenPrivateState(paths, vi.fn());
  expect(mode(paths.runs)).toBe(0o775);
  expect(privateStateCheck(paths)).toMatchObject({
    warn: true,
    detail: expect.stringContaining("changed or is unavailable"),
  });
});

it("rejects a linked cache below the selected data alias", () => {
  const { paths } = linkedData("linked-cache");
  const other = join(root, "other-cache");
  fs.mkdirSync(join(other, "bundles"), { recursive: true });
  fs.chmodSync(join(other, "bundles"), 0o775);
  fs.symlinkSync(other, dirname(paths.bundles));
  tightenPrivateState(paths, vi.fn());
  expect(mode(paths.bundles)).toBe(0o775);
  expect(privateStateCheck(paths)).toMatchObject({
    warn: true,
    detail: expect.stringContaining("symlink below"),
  });
});

it.each(["alias", "target"])("rejects a data link with a foreign %s", async (key) => {
  const { alias, data, paths } = linkedData(`foreign-data-${key}`);
  const foreign = key === "alias" ? alias : data;
  const { lstatSync: lstat } = await vi.importActual<typeof fs>("node:fs");
  vi.mocked(fs.lstatSync).mockImplementation(((path: fs.PathLike) => {
    const st = lstat(path);
    if (path === foreign) st.uid = (process.getuid?.() ?? 0) + 1;
    return st;
  }) as typeof fs.lstatSync);
  tightenPrivateState(paths, vi.fn());
  expect(mode(paths.runs)).toBe(0o775);
  expect(privateStateCheck(paths).warn).toBe(true);
});

it("does not traverse a link between the home and a nested data root", () => {
  const { home, data } = fixture("nested-root");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(join(data, "nested", "runs"), { recursive: true });
  fs.symlinkSync(data, join(home, "redirect"));
  const paths = orbitPaths({ ORBIT_HOME: home, ORBIT_DATA: join(home, "redirect", "nested") });
  fs.chmodSync(paths.runs, 0o775);
  const opened = bindDataDirectory(paths);
  tightenPrivateState(opened, vi.fn());
  expect(mode(paths.runs)).toBe(0o775);
  expect(privateStateCheck(opened).warn).toBe(true);
});

it.each(["file", "link", "foreign"])(
  "preserves a shared cache when bundles is a %s entry",
  async (kind) => {
    const paths = fixture(`unmanaged-${kind}`);
    ensureHome(paths);
    const cache = dirname(paths.bundles);
    fs.mkdirSync(cache);
    fs.chmodSync(cache, 0o775);
    if (kind === "file") fs.writeFileSync(paths.bundles, "user file");
    else if (kind === "link") fs.symlinkSync(paths.home, paths.bundles);
    else {
      fs.mkdirSync(paths.bundles);
      const { lstatSync: lstat } = await vi.importActual<typeof fs>("node:fs");
      vi.mocked(fs.lstatSync).mockImplementation(((path: fs.PathLike) => {
        const st = lstat(path);
        if (path === paths.bundles) st.uid = (process.getuid?.() ?? 0) + 1;
        return st;
      }) as typeof fs.lstatSync);
    }
    tightenPrivateState(paths, vi.fn());
    expect(mode(cache)).toBe(0o775);
    expect(privateStateCheck(paths)).toMatchObject({
      warn: true,
      detail: expect.stringContaining(paths.bundles),
    });
    if (kind === "file") expect(fs.readFileSync(paths.bundles, "utf8")).toBe("user file");
  },
);

it("tightens only named paths, logs changes once and exposes insecure modes in doctor", async () => {
  const paths = fixture("existing");
  ensureHome(paths);
  const dirs = [
    paths.home,
    paths.runs,
    paths.tmp,
    paths.bench,
    dirname(paths.bundles),
    paths.bundles,
  ];
  for (const path of dirs) fs.mkdirSync(path, { recursive: true });
  for (const path of [...dirs, paths.data]) fs.chmodSync(path, 0o775);
  const files = [paths.db, `${paths.db}-wal`, `${paths.db}-shm`];
  for (const path of files) {
    fs.writeFileSync(path, "fixture");
    fs.chmodSync(path, 0o644);
  }
  const runDir = join(paths.runs, "existing-run");
  fs.mkdirSync(runDir);
  fs.chmodSync(runDir, 0o775);
  const artifact = join(runDir, "artifact");
  fs.writeFileSync(artifact, "fixture");
  fs.chmodSync(artifact, 0o664);
  const before = (await runDoctor(paths)).checks.find((c) => c.name === "private state");
  expect(before).toMatchObject({ ok: true, warn: true });
  for (const path of [...dirs, ...files]) expect(before?.detail).toContain(path);
  const log = vi.fn();
  tightenPrivateState(paths, log);
  for (const path of dirs) expect(mode(path), path).toBe(0o700);
  for (const path of files) expect(mode(path), path).toBe(0o600);
  expect([mode(paths.data), mode(runDir), mode(artifact)]).toEqual([0o775, 0o775, 0o664]);
  expect(log).toHaveBeenCalledTimes(dirs.length + files.length);
  tightenPrivateState(paths, log);
  expect(log).toHaveBeenCalledTimes(dirs.length + files.length);
  expect(privateStateCheck(paths).warn).toBe(false);
});

it("does not follow symlinks or chmod another owner's paths", async () => {
  const paths = fixture("ownership");
  ensureHome(paths);
  const outside = join(root, "other-file");
  fs.writeFileSync(outside, "fixture");
  fs.chmodSync(outside, 0o644);
  fs.symlinkSync(outside, paths.db);
  fs.mkdirSync(paths.runs);
  fs.chmodSync(paths.runs, 0o775);
  const { lstatSync: lstat } = await vi.importActual<typeof fs>("node:fs");
  vi.mocked(fs.lstatSync).mockImplementation(((path: fs.PathLike) => {
    const st = lstat(path);
    if (path === paths.runs) st.uid = (process.getuid?.() ?? 0) + 1;
    return st;
  }) as typeof fs.lstatSync);
  const log = vi.fn();
  tightenPrivateState(paths, log);
  expect(mode(outside)).toBe(0o644);
  expect(mode(paths.runs)).toBe(0o775);
  expect(privateStateCheck(paths)).toMatchObject({
    warn: true,
    detail: expect.stringContaining("owned by another user"),
  });
  expect(log).toHaveBeenCalledWith(expect.stringContaining("skipped"));
});

it("continues after EPERM and leaves a doctor warning", () => {
  const paths = fixture("denied");
  ensureHome(paths);
  fs.chmodSync(paths.home, 0o775);
  vi.mocked(fs.fchmodSync).mockImplementationOnce(() => {
    throw Object.assign(new Error("fixture denial"), { code: "EPERM" });
  });
  const log = vi.fn();
  expect(() => tightenPrivateState(paths, log)).not.toThrow();
  expect(mode(paths.home)).toBe(0o775);
  expect(log).toHaveBeenCalledWith(expect.stringContaining("EPERM"));
  expect(privateStateCheck(paths)).toMatchObject({
    warn: true,
    detail: expect.stringContaining(paths.home),
  });
});

it("tightens every existing private JSON, log and lock file without creating absent files", () => {
  const paths = fixture("private-files");
  ensureHome(paths);
  const files = [
    paths.config,
    paths.agents,
    join(paths.home, "sampling.json"),
    paths.auth,
    paths.notify,
    paths.nodes,
    paths.cluster,
    paths.datasets,
    paths.benchmarks,
    paths.daemonFile,
    paths.daemonLog,
    join(paths.home, "daemon.lock"),
  ];
  expect(privateStateCheck(paths).warn).toBe(false);
  for (const file of files) expect(fs.existsSync(file)).toBe(false);
  for (const file of files) {
    fs.writeFileSync(file, "fixture");
    fs.chmodSync(file, 0o644);
  }
  for (const file of files) expect(privateStateCheck(paths).detail).toContain(file);
  tightenPrivateState(paths, vi.fn());
  for (const file of files) expect(mode(file)).toBe(0o600);
  expect(privateStateCheck(paths).warn).toBe(false);
});

it("checks and tightens an owned home symlink's target, including default data paths", () => {
  const paths = orbitPaths({ ORBIT_HOME: join(root, "linked-home") });
  ensureHome(paths);
  const target = join(root, "home-target");
  fs.renameSync(paths.home, target);
  fs.symlinkSync(target, paths.home);
  fs.chmodSync(target, 0o775);
  fs.writeFileSync(paths.auth, "fixture");
  fs.chmodSync(paths.auth, 0o644);
  expect(privateStateCheck(paths).warn).toBe(true);
  tightenPrivateState(paths, vi.fn());
  expect(mode(target)).toBe(0o700);
  expect(mode(paths.auth)).toBe(0o600);
  expect(fs.lstatSync(paths.home).isSymbolicLink()).toBe(true);
  expect(privateStateCheck(paths).warn).toBe(false);
});

it("does not follow private file or intermediate directory symlinks beneath a linked home", () => {
  const paths = orbitPaths({ ORBIT_HOME: join(root, "nested-home") });
  ensureHome(paths);
  const target = join(root, "nested-target");
  fs.renameSync(paths.home, target);
  fs.symlinkSync(target, paths.home);
  const outside = join(root, "outside-cache");
  fs.mkdirSync(join(outside, "bundles"), { recursive: true });
  fs.chmodSync(join(outside, "bundles"), 0o775);
  fs.symlinkSync(outside, dirname(paths.bundles));
  const file = join(root, "outside-auth");
  fs.writeFileSync(file, "fixture");
  fs.chmodSync(file, 0o644);
  fs.symlinkSync(file, paths.auth);
  tightenPrivateState(paths, vi.fn());
  expect(mode(join(outside, "bundles"))).toBe(0o775);
  expect(mode(file)).toBe(0o644);
  expect(privateStateCheck(paths)).toMatchObject({
    warn: true,
    detail: expect.stringContaining("symlink"),
  });
});

it.each(["link", "target"])(
  "refuses a home symlink when its %s belongs to another user",
  async (foreign) => {
    const paths = orbitPaths({ ORBIT_HOME: join(root, `foreign-${foreign}`) });
    ensureHome(paths);
    const target = join(root, `foreign-${foreign}-target`);
    fs.renameSync(paths.home, target);
    fs.symlinkSync(target, paths.home);
    fs.chmodSync(target, 0o775);
    fs.writeFileSync(paths.auth, "fixture");
    fs.chmodSync(paths.auth, 0o644);
    const { lstatSync: lstat } = await vi.importActual<typeof fs>("node:fs");
    vi.mocked(fs.lstatSync).mockImplementation(((path: fs.PathLike) => {
      const st = lstat(path);
      if (path === (foreign === "link" ? paths.home : target))
        st.uid = (process.getuid?.() ?? 0) + 1;
      return st;
    }) as typeof fs.lstatSync);
    tightenPrivateState(paths, vi.fn());
    expect(mode(target)).toBe(0o775);
    expect(mode(paths.auth)).toBe(0o644);
    expect(privateStateCheck(paths).warn).toBe(true);
  },
);

it("never writes a private environment file through a linked temp directory", () => {
  const paths = fixture("linked-temp");
  ensureHome(paths);
  fs.symlinkSync(paths.data, paths.tmp);
  expect(() => writeProcessEnv(paths, "test", { KEY: "fixture" })).toThrow(/private directory/);
  expect(fs.readdirSync(paths.data)).toEqual([]);
});

it("leaves unrelated names and hard-linked files alone while checking state", () => {
  const paths = fixture("unrelated");
  ensureHome(paths);
  const shared = join(paths.home, "user-file");
  fs.writeFileSync(shared, "untouched");
  fs.chmodSync(shared, 0o644);
  fs.linkSync(shared, paths.agents);
  fs.mkdirSync(paths.notify, { mode: 0o700 });
  fs.writeFileSync(dirname(paths.bundles), "unrelated");
  fs.chmodSync(dirname(paths.bundles), 0o640);
  const log = vi.fn();
  tightenPrivateState(paths, log);
  expect(mode(shared)).toBe(0o644);
  expect(mode(paths.notify)).toBe(0o700);
  expect(mode(dirname(paths.bundles))).toBe(0o640);
  expect(privateStateCheck(paths)).toMatchObject({ warn: true });
  expect(log).toHaveBeenCalledWith(expect.stringContaining("skipped"));
});
