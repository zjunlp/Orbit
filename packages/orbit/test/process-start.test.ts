// Real local shells, Run persistence and cleanup. Only Docker and usage probes are doubles.
import { once } from "node:events";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ensureHome, orbitPaths } from "../src/config/paths.ts";
import { Lease, Run } from "../src/contracts/index.ts";
import type * as docker from "../src/executor/docker.ts";
import { launchProcess, recoverProcess } from "../src/executor/process/backend.ts";
import * as group from "../src/executor/process/group.ts";
import type { RunContext } from "../src/runs/context.ts";
import { RunService } from "../src/runs/service.ts";
import { Store } from "../src/store/index.ts";

vi.mock("../src/executor/docker.ts", async (original) => ({
  ...(await original<typeof docker>()),
  gpuModeProbe: () => () => "gpus",
  snapshotImages: async (ids: string[]) => new Map(ids.map((id) => [id, []])),
}));
vi.mock("../src/executor/container/services.ts", () => ({
  cleanupServices: async () => true,
}));
vi.mock("../src/executor/sampling.ts", () => ({
  startUsage: vi.fn(),
  stopUsage: vi.fn(),
}));

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
  vi.restoreAllMocks();
});

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "orbit-start-"));
  const paths = orbitPaths({ ORBIT_HOME: home });
  ensureHome(paths);
  const store = new Store(paths.db);
  const runs = new RunService({ paths, store, shim: ["unused"], probe: vi.fn() });
  const ctx = (runs as unknown as { context: RunContext }).context;
  ctx.tick = async () => {};
  cleanup.push(async () => {
    await runs.stop();
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  const id = "fixture";
  const dirs = runs.dirs(id);
  mkdirSync(dirs.output, { recursive: true });
  const at = new Date().toISOString();
  const lease = Lease.parse({
    id: "lease",
    runId: id,
    node: "fixture",
    gpuIds: [],
    cpus: 1,
    memGB: 1,
    state: "active",
    createdAt: at,
    releasedAt: null,
  });
  const command = ["/bin/sh", "-c", "printf started > marker; read -r x && exit 1; exit 0"];
  const run = Run.parse({
    id,
    spec: { command, backend: "process" },
    state: "starting",
    reason: null,
    exitCode: null,
    node: "fixture",
    image: null,
    containerId: null,
    lease,
    code: null,
    cleanup: "pending",
    note: "",
    createdAt: at,
    startedAt: null,
    endedAt: null,
  });
  store.putRun(run);
  store.putLease(lease);
  const current = () => ctx.mustGet(id);
  const launch = () => launchProcess(ctx, current(), dirs, ctx.control(id));
  return {
    ctx,
    store,
    runs,
    dirs,
    current,
    launch,
    marker: join(dirs.root, "marker"),
    child: {
      command,
      cwd: dirs.root,
      env: { ORBIT_EXIT_FILE: join(dirs.root, "exit-code") },
      log: dirs.log,
    },
  };
}

describe.runIf(process.platform === "linux")("native process handoff", () => {
  it("saves the shell identity before authorizing the command and preserves EOF on stdin", async () => {
    const { current, marker, launch, ctx } = fixture();
    let atStart: Run | undefined;
    ctx.armTimeout = () => {
      atStart = current();
      expect(existsSync(marker)).toBe(false);
    };
    await launch();
    expect(atStart).toMatchObject({
      state: "running",
      proc: { pid: expect.any(Number), start: expect.any(String) },
    });
    expect(readFileSync(marker, "utf8")).toBe("started");
    expect(current()).toMatchObject({
      state: "succeeded",
      cleanup: "done",
      lease: { state: "released" },
    });
  });

  it("exits without running the command when its parent closes the start pipe", async () => {
    const { child, marker } = fixture();
    const wrapper = group.spawnProcess({ ...child, waitForStart: true });
    wrapper.ref();
    const exited = once(wrapper, "exit");
    wrapper.stdin?.destroy();
    expect(await exited).toEqual([125, null]);
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(child.env.ORBIT_EXIT_FILE)).toBe(false);
  });

  it("honors a cancellation received during the started notification", async () => {
    const { runs, current, marker, launch } = fixture();
    runs.on("change", ({ run, event }) => {
      if (event?.kind === "started") void runs.cancel(run.id);
    });
    await launch();
    expect(existsSync(marker)).toBe(false);
    expect(current()).toMatchObject({
      state: "cancelled",
      cleanup: "done",
      lease: { state: "released" },
    });
  });

  it("runs once after a change listener fails with the identity already committed", async () => {
    const { runs, current, marker, launch, store } = fixture();
    const warning = vi.spyOn(console, "error").mockImplementation(() => {});
    runs.on("change", ({ event }) => {
      if (event?.kind === "started") throw new Error("private listener details");
    });
    await launch();
    expect(readFileSync(marker, "utf8")).toBe("started");
    expect(current()).toMatchObject({ state: "succeeded", cleanup: "done" });
    expect(store.events("fixture").filter((e) => e.kind === "started")).toHaveLength(1);
    expect(warning).toHaveBeenCalledWith(expect.stringMatching(/listener failed/));
    expect(JSON.stringify(warning.mock.calls)).not.toContain("private listener details");
  });

  it("does not run after SQLite rejects the started event for lack of space", async () => {
    const { ctx, store, current, marker, launch } = fixture();
    const save = vi.spyOn(ctx, "save");
    const { db } = store;
    db.exec(`CREATE TABLE fill_page(data BLOB);
      CREATE TRIGGER no_room BEFORE INSERT ON events WHEN NEW.kind = 'started'
      BEGIN INSERT INTO fill_page VALUES (zeroblob(1000000)); END;`);
    db.exec(`PRAGMA max_page_count = ${db.prepare("PRAGMA page_count").get()?.page_count}`);
    await launch();
    const proc = save.mock.calls.find(([, kind]) => kind === "started")?.[0].proc;
    expect(proc && group.groupAlive(proc)).toBe(false);
    expect(existsSync(marker)).toBe(false);
    expect(current()).toMatchObject({
      state: "failed",
      reason: expect.stringMatching(/database or disk is full/),
      proc: null,
      cleanup: "done",
      lease: { state: "released" },
    });
    expect(store.events("fixture").some((e) => e.kind === "started")).toBe(false);
  });

  it("holds the lease through a persistent write failure and safely recovers a never-started Run", async () => {
    const { ctx, store, current, marker, launch } = fixture();
    const spawn = vi.spyOn(group, "spawnProcess");
    store.db.exec("PRAGMA query_only = ON");
    await expect(launch()).rejects.toThrow(/readonly/);
    expect(spawn.mock.results[0]?.value.exitCode).toBe(125);
    expect(current()).toMatchObject({ state: "starting", proc: null, lease: { state: "active" } });
    store.db.exec("PRAGMA query_only = OFF");
    await recoverProcess(ctx, current());
    expect(current()).toMatchObject({
      state: "lost",
      cleanup: "done",
      lease: { state: "released" },
    });
    expect(existsSync(marker)).toBe(false);
  });

  it("does not execute a command when its wrapper cannot be identified", async () => {
    const { marker, launch, current } = fixture();
    vi.spyOn(group, "procStart").mockReturnValueOnce(null);
    await launch();
    expect(existsSync(marker)).toBe(false);
    expect(current()).toMatchObject({
      state: "failed",
      reason: "cannot identify process before start",
      cleanup: "done",
    });
  });

  it("handles a wrapper spawn error without recording an invented PID", async () => {
    const { marker, dirs, launch, current, store } = fixture();
    const run = current();
    run.spec.cwd = join(dirs.root, "missing");
    store.putRun(run);
    await launch();
    expect(existsSync(marker)).toBe(false);
    expect(current()).toMatchObject({
      state: "failed",
      reason: expect.stringMatching(/ENOENT/),
      proc: null,
      cleanup: "done",
    });
  });

  it.each(["hard link", "symbolic link"])("refuses a redirected process log (%s)", async (kind) => {
    const { current, marker, launch, child } = fixture();
    const other = join(child.cwd, "other");
    writeFileSync(other, "untouched");
    const link = kind === "hard link" ? linkSync : symlinkSync;
    link(other, child.log);
    expect(() => group.spawnProcess(child)).toThrow();
    await launch();
    expect(readFileSync(other, "utf8")).toBe("untouched");
    expect(existsSync(marker)).toBe(false);
    expect(current()).toMatchObject({
      state: "failed",
      reason: "cannot write process log",
      cleanup: "done",
    });
  });
});
