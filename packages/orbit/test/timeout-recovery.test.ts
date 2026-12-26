// Recovery fixtures use an explicit fake executor; real execution is covered by e2e.docker.test.ts.
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { ensureHome, orbitPaths } from "../src/config/paths.ts";
import { DEFAULT_SAMPLING } from "../src/config/sampling.ts";
import { NodeResources, Run } from "../src/contracts/index.ts";
import { AGENT_SETUP_BUDGET, AGENT_SETUP_TIMEOUT } from "../src/executor/container/agent-setup.ts";
import { DOCKER_RETRY_MS } from "../src/executor/control.ts";
import * as docker from "../src/executor/docker.ts";
import * as group from "../src/executor/process/group.ts";
import { UsageSampler } from "../src/executor/usage.ts";
import { Redactor } from "../src/lib/redact.ts";
import { RunService } from "../src/runs/service.ts";
import { Store } from "../src/store/index.ts";

vi.mock("../src/executor/docker.ts", async (original) => ({
  ...(await original<typeof docker>()),
  inspectContainer: vi.fn(),
  waitContainer: vi.fn(),
  followLogs: () => ({ stop: vi.fn(), done: Promise.resolve(true) }),
  removeContainer: vi.fn(async () => true),
  stopContainer: vi.fn(async () => true),
  containersWithLabel: vi.fn(async () => []),
  networksWithLabel: vi.fn(async () => []),
  volumesWithLabel: vi.fn(async () => []),
  snapshotImages: vi.fn(async (parents: string[]) => new Map(parents.map((id) => [id, []]))),
}));
vi.mock("../src/executor/process/group.ts", async (original) => ({
  ...(await original<typeof import("../src/executor/process/group.ts")>()),
  procAlive: vi.fn(() => false),
  killGroup: vi.fn(),
  spawnProcess: vi.fn(() => {
    throw new Error("unexpected process launch");
  }),
  groupAlive: () => false,
}));

const sampling = { ...DEFAULT_SAMPLING, historySec: 0 };
const owner = (home: string, run: string) => ({
  home: createHash("sha256").update(realpathSync(home)).digest("hex").slice(0, 12),
  run,
});

function restartFixture() {
  const home = mkdtempSync(join(tmpdir(), "orbit-restart-"));
  const paths = orbitPaths({ ORBIT_HOME: home });
  ensureHome(paths);
  const store = new Store(paths.db);
  const runs = new RunService({ store, paths, probe: vi.fn(), sampling, reconcileMs: 0 });
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.mocked(docker.waitContainer)
    .mockClear()
    .mockReturnValue(new Promise(() => {}));
  vi.mocked(docker.stopContainer).mockClear();
  const old = new Date(Date.now() - 300_000).toISOString();
  const status = {
    id: "fixture-container",
    owner: owner(home, ""),
    createdAt: old,
    startedAt: old,
    running: true,
    exitCode: 0,
    oomKilled: false,
    health: null,
    gpuIds: [],
    pid: 0,
  };
  function seed(id: string, startedAt: string | null = null, process = false) {
    status.owner.run = id;
    const run = Run.parse({
      id,
      spec: {
        ...(process ? { backend: "process" } : { image: "fixture" }),
        command: ["true"],
        timeoutMin: 1,
      },
      state: startedAt ? "running" : "starting",
      reason: null,
      exitCode: null,
      node: paths.node,
      image: "fixture",
      containerId: startedAt && !process ? status.id : null,
      proc: process ? { pid: 123456, start: "0" } : null,
      lease: {
        id: `lease-${id}`,
        runId: id,
        node: paths.node,
        gpuIds: [],
        cpus: 1,
        memGB: 1,
        state: "active",
        createdAt: old,
        releasedAt: null,
      },
      code: null,
      cleanup: "pending",
      note: "",
      createdAt: old,
      startedAt,
      endedAt: null,
    });
    const dirs = runs.dirs(id);
    mkdirSync(dirs.output, { recursive: true });
    writeFileSync(dirs.log, "");
    if (process) writeFileSync(join(dirs.root, "exit-code"), "0");
    store.putRun(run);
  }
  async function close() {
    await runs.stop();
    vi.useRealTimers();
    store.close();
    rmSync(home, { recursive: true, force: true });
  }
  return { runs, status, seed, store, close };
}

it("keeps long Run deadlines beyond Node's single timer limit", async () => {
  const { runs, status, store, seed, close } = restartFixture();
  try {
    const id = "long";
    const startedAt = new Date().toISOString();
    seed(id, startedAt);
    const run = runs.get(id) as Run;
    const minutes = 30 * 24 * 60;
    store.putRun({ ...run, spec: { ...run.spec, timeoutMin: minutes } });
    vi.mocked(docker.inspectContainer).mockResolvedValue({ ...status, startedAt });
    await runs.start();
    await vi.advanceTimersByTimeAsync(minutes * 60_000 - 1);
    expect(docker.stopContainer).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(runs.get(id)?.stopRequested).toBe("timeout");
    expect(docker.stopContainer).toHaveBeenCalledExactlyOnceWith(status.id);
  } finally {
    await close();
  }
});

it("retries a rejected timeout transaction and records its reason before stopping", async () => {
  const { runs, status, store, seed, close } = restartFixture();
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const id = "retry-deadline";
    seed(id);
    vi.mocked(docker.inspectContainer).mockResolvedValue(status);
    store.db.exec(`CREATE TRIGGER block_timeout BEFORE INSERT ON events WHEN NEW.kind = 'timeout'
      BEGIN SELECT RAISE(ABORT, 'event write unavailable'); END`);
    await runs.start();
    await vi.advanceTimersByTimeAsync(2 * DOCKER_RETRY_MS + 1);
    expect(runs.get(id)?.stopRequested).toBeNull();
    expect(docker.stopContainer).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledTimes(1);
    store.db.exec("DROP TRIGGER block_timeout");
    await vi.advanceTimersByTimeAsync(DOCKER_RETRY_MS);
    expect(runs.get(id)?.stopRequested).toBe("timeout");
    expect(runs.events(id).filter((event) => event.kind === "timeout")).toHaveLength(1);
    expect(docker.stopContainer).toHaveBeenCalledExactlyOnceWith(status.id);
  } finally {
    log.mockRestore();
    await close();
  }
});

it("retries an installation deadline and disarms the later command timeout", async () => {
  const { runs, status, store, seed, close } = restartFixture();
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const id = "setup-deadline";
    const startedAt = new Date().toISOString();
    seed(id, startedAt);
    vi.mocked(docker.inspectContainer).mockResolvedValue({ ...status, startedAt });
    writeFileSync(join(runs.dirs(id).root, AGENT_SETUP_BUDGET), "2");
    store.db.exec(`CREATE TRIGGER block_install BEFORE INSERT ON events WHEN NEW.kind = 'harness'
      BEGIN SELECT RAISE(ABORT, 'event write unavailable'); END`);
    await runs.start();
    await vi.advanceTimersByTimeAsync(2000);
    expect(log).toHaveBeenCalledTimes(1);
    store.db.exec("DROP TRIGGER block_install");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(runs.events(id).filter((event) => event.kind === "harness")).toHaveLength(1);
    expect(runs.events(id).filter((event) => event.kind === "timeout")).toHaveLength(0);
    expect(docker.stopContainer).toHaveBeenCalledExactlyOnceWith(status.id);
  } finally {
    log.mockRestore();
    await close();
  }
});

it("does not signal a container or retain an intent after rolling back cancellation", async () => {
  const { runs, store, status, seed, close } = restartFixture();
  try {
    const id = "rollback-stop";
    const startedAt = new Date().toISOString();
    seed(id, startedAt);
    vi.mocked(docker.inspectContainer).mockResolvedValue({ ...status, startedAt });
    expect(() =>
      store.tx(() => {
        void runs.cancel(id);
        throw new Error("rollback");
      }),
    ).toThrow("rollback");
    expect(runs.get(id)?.stopRequested).toBeNull();
    expect(docker.stopContainer).not.toHaveBeenCalled();
    await runs.start();
    expect(docker.stopContainer).not.toHaveBeenCalled();
  } finally {
    await close();
  }
});

it("signals a committed cancellation even if a subscriber throws", async () => {
  const { runs, status, seed, close } = restartFixture();
  try {
    const id = "observer-stop";
    seed(id, new Date().toISOString());
    runs.on("change", ({ event }) => {
      if (event?.kind === "cancel") throw new Error("listener failed");
    });
    await expect(runs.cancel(id)).rejects.toThrow("after-commit callback failed");
    expect(runs.get(id)?.stopRequested).toBe("cancel");
    expect(docker.stopContainer).toHaveBeenCalledExactlyOnceWith(status.id);
  } finally {
    await close();
  }
});

it("keeps cancellation and its event atomic, including during deadline retries", async () => {
  const { runs, status, store, seed, close } = restartFixture();
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const id = "repair-cancel";
    seed(id);
    vi.mocked(docker.inspectContainer).mockResolvedValue(status);
    store.db.exec(`CREATE TRIGGER block_stop BEFORE INSERT ON events WHEN NEW.kind IN ('cancel', 'timeout')
      BEGIN SELECT RAISE(ABORT, 'event write unavailable'); END`);
    await runs.start();
    await vi.advanceTimersByTimeAsync(1);
    await expect(runs.cancel(id)).rejects.toThrow("event write unavailable");
    expect(runs.get(id)?.stopRequested).toBeNull();
    expect(docker.stopContainer).not.toHaveBeenCalled();
    store.db.exec("DROP TRIGGER block_stop");
    await runs.cancel(id);
    await vi.advanceTimersByTimeAsync(2 * DOCKER_RETRY_MS);
    expect(runs.get(id)?.stopRequested).toBe("cancel");
    expect(log).toHaveBeenCalledTimes(1);
    expect(runs.events(id).filter((event) => event.kind === "cancel")).toHaveLength(1);
    expect(docker.stopContainer).toHaveBeenCalledExactlyOnceWith(status.id);
  } finally {
    log.mockRestore();
    await close();
  }
});

it("retries failed inspections together without starving other runs or losing a cancellation", async () => {
  const { runs, status, seed, close } = restartFixture();
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    // Recovery scans newest first, then descending ID.
    seed("d-broken");
    seed("c-delayed");
    seed("b-expired");
    seed("a-process", status.startedAt, true);
    vi.mocked(group.procAlive).mockReturnValue(false);
    let ready = false;
    const inspect = vi
      .mocked(docker.inspectContainer)
      .mockClear()
      .mockImplementation(async (id) => {
        if (id === "orbit-d-broken" || (id === "orbit-c-delayed" && !ready))
          throw new Error("offline");
        return { ...status, id, owner: { ...status.owner, run: id.replace(/^orbit-/, "") } };
      });
    await runs.start();
    await vi.advanceTimersByTimeAsync(1);
    expect(runs.get("b-expired")?.stopRequested).toBe("timeout");
    expect(await runs.waitDone("a-process")).toMatchObject({ state: "succeeded", cleanup: "done" });
    expect(runs.get("d-broken")).toMatchObject({
      state: "starting",
      cleanup: "pending",
      lease: { state: "active" },
    });
    await runs.cancel("c-delayed");
    ready = true;
    await vi.advanceTimersByTimeAsync(DOCKER_RETRY_MS * 12);
    expect(runs.get("c-delayed")).toMatchObject({ state: "running", stopRequested: "cancel" });
    expect(docker.stopContainer).toHaveBeenCalledWith("orbit-c-delayed");
    expect(docker.waitContainer).toHaveBeenCalledTimes(2);
    expect(inspect.mock.calls.filter(([id]) => id === "orbit-d-broken")).toHaveLength(3);
    expect(log).toHaveBeenCalledTimes(4);
    await runs.stop();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    log.mockRestore();
    await close();
  }
});

it.each([
  ["expired", 300, null, 0],
  ["partial", 40, null, 20],
  ["missing", null, null, 60],
  ["Docker zero", null, null, 60],
  ["future", -500, null, 60],
  ["persisted", 300, 15, 45],
] as const)(
  "keeps the original container deadline on restart (%s)",
  async (name, elapsed, saved, left) => {
    const { runs, status, seed, close } = restartFixture();
    try {
      const ago = (seconds: number) => new Date(Date.now() - seconds * 1000).toISOString();
      seed("deadline", saved === null ? null : ago(saved));
      const startedAt =
        elapsed !== null ? ago(elapsed) : name === "missing" ? undefined : "0001-01-01T00:00:00Z";
      vi.mocked(docker.inspectContainer).mockResolvedValue({ ...status, startedAt });
      await runs.start();
      expect(runs.get("deadline")?.startedAt).toBe(ago(saved ?? Math.max(0, elapsed ?? 0)));
      if (left) await vi.advanceTimersByTimeAsync(left * 1000 - 1);
      expect(docker.stopContainer).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(runs.get("deadline")?.stopRequested).toBe("timeout");
      expect(docker.stopContainer).toHaveBeenCalledExactlyOnceWith(status.id);
    } finally {
      await close();
    }
  },
);

it.each(["queued", "leased"] as const)(
  "does not start a process cancelled while %s",
  async (when) => {
    const home = mkdtempSync(join(tmpdir(), "orbit-process-cancel-"));
    const paths = orbitPaths({ ORBIT_HOME: home });
    ensureHome(paths);
    const store = new Store(paths.db);
    const probe = async () =>
      NodeResources.parse({
        node: paths.node,
        probedAt: new Date().toISOString(),
        gpuError: null,
        gpus: [],
        cpu: { count: 8, busy: 0, load1: 0 },
        memory: { totalGB: 32, availableGB: 30 },
        disk: { path: "/", totalGB: 100, freeGB: 50 },
      });
    const runs = new RunService({ store, paths, probe, shim: ["fixture"], sampling });
    vi.mocked(group.spawnProcess).mockClear();
    // A non-empty redactor yields to scheduling while rewriting process logs.
    vi.spyOn(runs, "redactor").mockReturnValue(new Redactor(["fixture-value"]));
    try {
      const { id } = await runs.submit({
        backend: "process",
        command: ["true"],
        manual: true,
        resources: { cpus: 1, memGB: 1, gpus: 0 },
      });
      await runs.tick();
      runs.on("change", ({ event }) => {
        if (event?.kind === (when === "queued" ? "placement" : "leased")) void runs.cancel(id);
      });
      await runs.place(id, { mode: "auto" });
      await runs.tick();
      await expect.poll(() => runs.get(id)?.sizeBytes).not.toBeNull();
      expect(group.spawnProcess).not.toHaveBeenCalled();
      expect(runs.get(id)).toMatchObject({ state: "cancelled", cleanup: "done" });
      expect(runs.get(id)?.lease?.state ?? null).toBe(when === "queued" ? null : "released");
      expect(store.activeLeases()).toEqual([]);
    } finally {
      await runs.stop();
      store.close();
      rmSync(home, { recursive: true, force: true });
    }
  },
);

it.each([
  ["docker", 0, false, null, false],
  ["docker", 7, false, null, false],
  ["process", 0, false, null, false],
  ["process", 7, false, null, false],
  ["docker", 0, true, null, false],
  ["docker", 0, false, "cancel", true],
  ["process", null, false, "cancel", false],
  ["process", 0, false, "cancel", false],
  ["process", 0, false, "timeout", false],
  ["process", 0, false, "cancel", true],
  ["process", 0, false, "timeout", true],
] as const)(
  "recovers %s (exit=%i, setup timeout=%s, stop=%s, alive=%s)",
  async (backend, code, setupTimedOut, stopRequested, alive) => {
    const home = mkdtempSync(join(tmpdir(), "orbit-timeout-recovery-"));
    const paths = orbitPaths({ ORBIT_HOME: home });
    ensureHome(paths);
    const store = new Store(paths.db);
    const runs = new RunService({ store, paths, probe: vi.fn(), sampling });
    vi.mocked(group.procAlive).mockReturnValue(alive);
    vi.mocked(group.killGroup)
      .mockClear()
      .mockImplementation(() => {
        vi.mocked(group.procAlive).mockReturnValue(false);
      });
    const cancelDuringInspect = backend === "docker" && alive && stopRequested === "cancel";
    const run = Run.parse({
      id: "recovered",
      spec: {
        backend,
        ...(backend === "docker" ? { image: "fixture" } : {}),
        command: ["true"],
        timeoutMin: 1,
      },
      state: code === null || cancelDuringInspect ? "starting" : "running",
      stopRequested: cancelDuringInspect ? null : stopRequested,
      reason: null,
      exitCode: null,
      node: paths.node,
      image: "fixture",
      containerId: backend === "docker" && !cancelDuringInspect ? "fixture-container" : null,
      proc: backend === "process" && code !== null ? { pid: 123456, start: "0" } : null,
      lease: null,
      code: null,
      cleanup: "pending",
      note: "",
      createdAt: "2020-01-01T00:00:00Z",
      startedAt:
        code === null || cancelDuringInspect
          ? null
          : alive
            ? new Date().toISOString()
            : "2020-01-01T00:00:00Z",
      endedAt: null,
    });
    const dirs = runs.dirs(run.id);
    mkdirSync(dirs.output, { recursive: true });
    writeFileSync(dirs.log, "");
    if (code !== null) writeFileSync(join(dirs.root, "exit-code"), String(code));
    const setupFailure = "Agent install failed (timed out after 2s); see orbit/agent/setup.log";
    if (setupTimedOut) writeFileSync(join(dirs.root, AGENT_SETUP_TIMEOUT), setupFailure);
    store.putRun(run);
    if (backend === "docker")
      store.addEvent(run.id, "container_created", "already recorded", run.createdAt);
    const fullHistory = vi.spyOn(store, "events");
    const status = {
      id: "fixture-container",
      owner: owner(home, run.id),
      createdAt: "2020-01-01T00:00:00.000123456Z",
      startedAt: "2020-01-01T00:00:00.001234567Z",
      running: false,
      exitCode: code ?? 0,
      oomKilled: false,
      health: null,
      gpuIds: [],
      pid: 0,
    };
    vi.mocked(docker.inspectContainer).mockResolvedValue(status);
    if (cancelDuringInspect) {
      vi.mocked(docker.stopContainer).mockClear();
      vi.mocked(docker.waitContainer).mockClear();
      vi.mocked(docker.inspectContainer).mockImplementationOnce(async () => {
        await runs.cancel(run.id);
        return { ...status, running: true };
      });
    }
    vi.mocked(docker.waitContainer).mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 20));
      return code ?? 0;
    });
    const stop = UsageSampler.prototype.stop;
    const delayed = vi.spyOn(UsageSampler.prototype, "stop").mockImplementation(async function (
      this: UsageSampler,
    ) {
      await new Promise((r) => setTimeout(r, 20));
      return stop.call(this);
    });
    try {
      await runs.start();
      await expect.poll(() => runs.get(run.id)?.sizeBytes).not.toBeNull();
      if (backend === "process" && alive)
        expect(group.killGroup).toHaveBeenCalledWith(123456, "SIGTERM");
      else expect(group.killGroup).not.toHaveBeenCalled();
      const result = runs.get(run.id);
      if (cancelDuringInspect) {
        expect(result?.stopRequested).toBe("cancel");
        expect(docker.stopContainer).toHaveBeenCalledBefore(vi.mocked(docker.waitContainer));
      }
      expect(result).toMatchObject({ exitCode: code, cleanup: "done" });
      if (stopRequested === "cancel")
        expect(result).toMatchObject({ state: "cancelled", reason: "cancelled" });
      else if (stopRequested === "timeout")
        expect(result).toMatchObject({ state: "failed", reason: "timeout after 1 min" });
      else
        expect(result).toMatchObject({
          state: code === 0 && !setupTimedOut ? "succeeded" : "failed",
          reason: setupTimedOut ? setupFailure : code === 0 ? null : "exit code 7",
        });
      expect(fullHistory).not.toHaveBeenCalled();
      const events = store.events(run.id);
      expect(events.some((e) => e.kind === "timeout")).toBe(false);
      if (backend === "docker") {
        expect(events.filter((e) => e.kind === "container_created")).toHaveLength(1);
        expect(events.find((e) => e.kind === "container_running")?.at).toBe(
          "2020-01-01T00:00:00.001Z",
        );
      } else expect(events.some((e) => e.kind === "command")).toBe(false);
    } finally {
      await runs.stop();
      delayed.mockRestore();
      store.close();
      rmSync(home, { recursive: true, force: true });
    }
  },
);
