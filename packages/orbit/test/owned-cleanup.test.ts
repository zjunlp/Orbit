import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  bindDataDirectory,
  ensureDataTree,
  ensureHome,
  type OrbitPaths,
  orbitPaths,
  recordRemoval,
} from "../src/config/paths.ts";
import { RunService } from "../src/runs/service.ts";
import { prepareRunOutput } from "../src/runs/submission.ts";
import { Store } from "../src/store/index.ts";

// Real directories and SQLite. Only mount metadata and specific failures are injected.
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    readFileSync: vi.fn(fs.readFileSync),
    fchmodSync: vi.fn(fs.fchmodSync),
    unlinkSync: vi.fn(fs.unlinkSync),
  };
});

let root: string;
let paths: OrbitPaths;
const mode = (dir: string) => fs.statSync(dir).mode & 0o777;
beforeEach(() => {
  root = fs.mkdtempSync(join(tmpdir(), "orbit-owned-cleanup-"));
  const config = orbitPaths({ ORBIT_HOME: join(root, "home"), ORBIT_DATA: join(root, "volume") });
  ensureHome(config);
  paths = bindDataDirectory(config);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(fs.readFileSync).mockReset();
  vi.mocked(fs.fchmodSync).mockReset();
  vi.mocked(fs.unlinkSync).mockReset();
  fs.rmSync(root, { recursive: true, force: true });
});

it("deletes the selected Run's read-only directories without changing linked files across restart", async () => {
  const store = new Store(paths.db);
  const runs = new RunService({ paths, store, probe: vi.fn(), reconcileMs: 0 });
  // Admission and dispatch are disabled. No process or Docker command is launched.
  vi.spyOn(runs, "tick").mockResolvedValue();
  vi.spyOn(runs as unknown as { preflight(): Promise<[]> }, "preflight").mockResolvedValue([]);
  const keep = join(root, "retained");
  fs.writeFileSync(keep, "keep", { mode: 0o444 });
  fs.chmodSync(keep, 0o444);
  try {
    await runs.start();
    const run = await runs.submit(
      { backend: "process", command: ["true"], manual: true },
      { folder: "test" },
    );
    const dirs = runs.dirs(run.id);
    prepareRunOutput(dirs);
    const saved = join(dirs.output, "saved");
    fs.mkdirSync(saved);
    fs.linkSync(keep, join(saved, "hard"));
    fs.symlinkSync(root, join(saved, "link"));
    fs.chmodSync(saved, 0o500);
    await runs.cancel(run.id);
    await vi.waitFor(() => expect(store.folders()[0]?.sizeBytes).toBeGreaterThan(0));
    expect(await runs.delete([run.id])).toEqual({ deleted: [run.id], leftovers: [] });
  } finally {
    await runs.stop();
    store.close();
  }
  const reopened = new Store(paths.db);
  try {
    expect(reopened.folders()).toEqual([]);
    expect(fs.readdirSync(paths.runs)).toEqual([]);
    expect(mode(keep)).toBe(0o444);
    expect(fs.readFileSync(keep, "utf8")).toBe("keep");
  } finally {
    reopened.close();
  }
});

it("allows the data volume itself to be mounted separately", async () => {
  const dir = join(ensureDataTree(paths, "bench"), "job");
  fs.mkdirSync(dir);
  fs.writeFileSync(join(dir, "artifact"), "data");
  fs.chmodSync(dir, 0o444);
  const dataMode = mode(paths.data);
  using scope = new DisposableStack();
  const target = recordRemoval(scope, paths, "bench", "job");
  // Both the managed parent and its child are on the data volume.
  vi.mocked(fs.readFileSync).mockImplementation((path) => {
    const opened = fs.readlinkSync(String(path).replace("/fdinfo/", "/fd/"));
    return opened.startsWith(`${paths.data}/`) ? "mnt_id:\t42\n" : "mnt_id:\t13\n";
  });
  try {
    await target.remove();
    expect(fs.existsSync(dir)).toBe(false);
    expect(mode(paths.data)).toBe(dataMode);
    expect(fs.readdirSync(paths.bench)).toEqual([]);
  } finally {
    if (fs.existsSync(dir)) fs.chmodSync(dir, 0o700);
  }
});

it("restores the original Job directory after a mid-batch exchange, leaving the replacement alone", async () => {
  const job = join(ensureDataTree(paths, "bench"), "job");
  const dir = join(job, "outputs");
  const moved = join(root, "moved");
  fs.mkdirSync(dir, { recursive: true });
  for (let i = 0; i < 130; i++) fs.writeFileSync(join(dir, String(i)), "evidence");
  fs.chmodSync(dir, 0o555);
  using scope = new DisposableStack();
  const pending = recordRemoval(scope, paths, "bench", "job").remove();
  await setImmediate();
  fs.renameSync(dir, moved);
  fs.mkdirSync(dir);
  fs.writeFileSync(join(dir, "other"), "preserve");
  try {
    await expect(pending).rejects.toThrow(/changed during removal/);
    expect(mode(moved)).toBe(0o555);
    expect(fs.readFileSync(join(dir, "other"), "utf8")).toBe("preserve");
  } finally {
    fs.chmodSync(moved, 0o700);
  }
});

it.each(["root", "child", "unknown"])("stops before an unverified %s mount", async (kind) => {
  const record = join(ensureDataTree(paths, "runs"), "run");
  const dir = join(record, "mounted");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(join(dir, "keep"), "mounted");
  fs.chmodSync(dir, 0o555);
  using scope = new DisposableStack();
  const target = recordRemoval(scope, paths, "runs", "run");
  const same = "mnt_id:\t42\n";
  const different = "mnt_id:\t43\n";
  vi.mocked(fs.readFileSync)
    .mockReturnValueOnce(same)
    .mockReturnValueOnce(kind === "root" ? different : same)
    .mockReturnValueOnce(kind === "unknown" ? "" : different);
  try {
    await expect(target.remove()).rejects.toThrow(/mount/i);
    expect(fs.fchmodSync).not.toHaveBeenCalled();
    expect(fs.existsSync(join(dir, "keep"))).toBe(true);
  } finally {
    fs.chmodSync(dir, 0o700);
  }
});

it.each([true, false])("restores only our own permissions on failure (owned %s)", async (owned) => {
  const dir = join(ensureDataTree(paths, "bench"), "job");
  fs.mkdirSync(dir);
  fs.writeFileSync(join(dir, "keep"), "retained");
  fs.chmodSync(dir, 0o555);
  if (!owned) vi.spyOn(process, "geteuid").mockReturnValue(fs.statSync(dir).uid + 1);
  vi.mocked(fs.unlinkSync).mockImplementationOnce(() => {
    throw new Error("interrupted");
  });
  using scope = new DisposableStack();
  try {
    await expect(recordRemoval(scope, paths, "bench", "job").remove()).rejects.toThrow(
      "interrupted",
    );
    expect(fs.fchmodSync).toHaveBeenCalledTimes(owned ? 2 : 0);
    expect(mode(dir)).toBe(0o555);
    expect(fs.readFileSync(join(dir, "keep"), "utf8")).toBe("retained");
  } finally {
    fs.chmodSync(dir, 0o700);
  }
});
