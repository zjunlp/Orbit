// Real filesystem, SQLite and Run lifecycle with synthetic variables and Docker command doubles.
import {
  existsSync,
  linkSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { ensureHome, type OrbitPaths, orbitPaths } from "../src/config/paths.ts";
import { NodeResources, Run } from "../src/contracts/index.ts";
import { runAfter } from "../src/executor/container/phases.ts";
import * as docker from "../src/executor/docker.ts";
import { RunService } from "../src/runs/service.ts";
import { Store } from "../src/store/index.ts";

vi.mock("../src/executor/docker.ts", async (original) => ({
  ...(await original<typeof docker>()),
  gpuModeProbe: () => () => "gpus",
  imageExists: async () => true,
  imageId: async () => "fixture",
  startContainer: vi.fn(),
  inspectContainer: vi.fn(async () => null),
  removeContainer: vi.fn(async () => true),
  execDetached: vi.fn(),
  execWait: async () => 0,
  execRead: vi.fn(),
  copyFromContainer: async () => null,
}));

const close: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const finish of close.splice(0)) await finish();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

const key = "ORBIT_TEST_CONTAINER_INPUT";
const spec = { image: "fixture", command: ["true"], passEnv: [key] };
function fixture() {
  vi.stubEnv(key, "fixture");
  const home = mkdtempSync(join(tmpdir(), "orbit-container-env-"));
  const paths = orbitPaths({ ORBIT_HOME: home, ORBIT_NODE: "fixture" });
  ensureHome(paths);
  const store = new Store(paths.db);
  const probe = async () =>
    NodeResources.parse({
      node: paths.node,
      probedAt: new Date().toISOString(),
      gpus: [],
      gpuError: null,
      cpu: { count: 8, load1: 0, busy: 0 },
      memory: { totalGB: 64, availableGB: 60 },
      disk: { path: paths.data, totalGB: 100, freeGB: 50 },
    });
  const runs = new RunService({ store, paths, probe, reconcileMs: 0 });
  close.push(async () => {
    await runs.stop();
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  const run = Run.parse({
    id: "fixture",
    spec: { ...spec, after: { command: ["true"], timeoutMin: 1, passEnv: [key] } },
    state: "starting",
    reason: null,
    exitCode: null,
    node: paths.node,
    image: "fixture",
    containerId: null,
    lease: null,
    code: null,
    cleanup: "pending",
    note: "",
    createdAt: new Date().toISOString(),
    startedAt: null,
    endedAt: null,
  });
  return { paths, store, runs, run };
}

it("does not leave an environment behind if recording startup fails", async () => {
  const { paths, store, runs } = fixture();
  const record = store.addEvent.bind(store);
  vi.spyOn(store, "addEvent").mockImplementation((id, kind, ...rest) => {
    if (kind === "container_start") throw new Error("synthetic write failure");
    return record(id, kind, ...rest);
  });
  const { id } = await runs.submit(spec);
  expect(await runs.waitDone(id)).toMatchObject({
    state: "failed",
    reason: "synthetic write failure",
    cleanup: "done",
  });
  expect(docker.startContainer).not.toHaveBeenCalled();
  expect(existsSync(paths.tmp)).toBe(false);
});

it("exposes private values only in the Docker input and removes it on command failure", async () => {
  const { runs } = fixture();
  let file = "";
  vi.mocked(docker.startContainer).mockImplementationOnce(async (input) => {
    file = input.envFile ?? "";
    expect(input.env).not.toHaveProperty(key);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(file, "utf8")).toContain(`\n${key}=fixture\n`);
    throw new Error("synthetic launch failure");
  });
  const { id } = await runs.submit(spec);
  expect(await runs.waitDone(id)).toMatchObject({ reason: "synthetic launch failure" });
  expect(file).not.toBe("");
  expect(existsSync(file)).toBe(false);
});

it.each(["absent", "pending"])(
  "keeps no grader input while waiting for an after command initially reported %s",
  async (initial) => {
    const { paths, store, runs, run } = fixture();
    store.putRun(run);
    const ctx = {
      paths,
      dirs: (id: string) => runs.dirs(id),
      mustGet: () => store.getRun(run.id),
      save: (updated: Run) => store.putRun(updated),
    } as unknown as Parameters<typeof runAfter>[0];
    vi.mocked(docker.inspectContainer).mockResolvedValueOnce({
      id: "fixture",
      running: true,
      exitCode: 0,
      oomKilled: false,
      health: null,
      gpuIds: [],
      pid: 0,
    });
    let file = "";
    vi.mocked(docker.execDetached).mockImplementation(async (_id, _args, env, input) => {
      file = input ?? "";
      expect(env).not.toHaveProperty(key);
      expect(readFileSync(file, "utf8")).toContain(`\n${key}=fixture\n`);
      return null;
    });
    vi.mocked(docker.execRead)
      .mockResolvedValueOnce({ code: 0, stdout: initial, stderr: "" })
      .mockImplementationOnce(async () => {
        expect(existsSync(file || paths.tmp)).toBe(false);
        return { code: 0, stdout: "0", stderr: "" };
      });
    await runAfter(ctx, run.id, "fixture", {});
    expect(store.getRun(run.id)?.after?.state).toBe("succeeded");
    expect(docker.execDetached).toHaveBeenCalledTimes(initial === "absent" ? 1 : 0);
  },
);

/** Recreate the exact private input left by an interrupted command. */
async function interrupted(paths: OrbitPaths, id: string, phase: "main" | "after") {
  const saved = await docker.withContainerEnv(
    paths,
    id,
    phase,
    { [key]: "fixture" },
    async (file) => {
      if (!file) throw new Error("missing synthetic environment");
      return { file, bytes: readFileSync(file) };
    },
  );
  writeFileSync(saved.file, saved.bytes, { mode: 0o600, flag: "wx" });
  return saved.file;
}

it.each(["starting", "failed"] as const)(
  "recovers only marked inputs for the %s Run, preserving unrelated and legacy files",
  async (state) => {
    const { paths, store, runs, run } = fixture();
    const main = await interrupted(paths, run.id, "main");
    const after = await interrupted(paths, run.id, "after");
    const other = await interrupted(paths, "other", "main");
    const legacy = join(paths.tmp, `${run.id}.env`);
    writeFileSync(legacy, "unmarked", { mode: 0o600 });
    store.putRun({ ...run, state });
    if (state === "starting")
      vi.mocked(docker.inspectContainer).mockImplementationOnce(async () => {
        expect(existsSync(main) || existsSync(after)).toBe(false);
        return null;
      });
    await runs.start();
    await expect.poll(() => runs.get(run.id)?.cleanup).toBe("done");
    expect(existsSync(main) || existsSync(after)).toBe(false);
    expect(existsSync(other)).toBe(true);
    expect(readFileSync(legacy, "utf8")).toBe("unmarked");
  },
);

it("preserves replacements, unmarked files and links, including a replaced temp directory", async () => {
  const { paths, run } = fixture();
  const file = await docker.withContainerEnv(
    paths,
    run.id,
    "main",
    { [key]: "fixture" },
    async (path) => {
      if (!path) throw new Error("missing synthetic environment");
      renameSync(path, join(paths.tmp, "original"));
      writeFileSync(path, "unrelated", { mode: 0o600 });
      return path;
    },
  );
  const after = await interrupted(paths, run.id, "after");
  const link = join(paths.tmp, "linked");
  linkSync(after, link);
  docker.clearContainerEnv(paths, run);
  expect(readFileSync(file, "utf8")).toBe("unrelated");
  expect(existsSync(after)).toBe(true);
  await expect(
    docker.withContainerEnv(paths, run.id, "main", { [key]: "fixture" }, vi.fn()),
  ).rejects.toMatchObject({ code: "EEXIST" });
  rmSync(link);
  const moved = join(paths.home, "moved");
  renameSync(paths.tmp, moved);
  symlinkSync(moved, paths.tmp);
  docker.clearContainerEnv(paths, run);
  expect(existsSync(after)).toBe(true);
  expect(readFileSync(file, "utf8")).toBe("unrelated");
});
