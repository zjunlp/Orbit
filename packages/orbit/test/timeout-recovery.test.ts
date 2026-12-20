// Recovery fixtures use an explicit fake executor; real execution is covered by e2e.docker.test.ts.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { ensureHome, orbitPaths } from "../src/config/paths.ts";
import { Run } from "../src/contracts/index.ts";
import { AGENT_SETUP_TIMEOUT } from "../src/executor/container/agent-setup.ts";
import * as docker from "../src/executor/docker.ts";
import { UsageSampler } from "../src/executor/usage.ts";
import { RunService } from "../src/runs/service.ts";
import { Store } from "../src/store/index.ts";

vi.mock("../src/executor/docker.ts", async (original) => ({
  ...(await original<typeof docker>()),
  inspectContainer: vi.fn(),
  waitContainer: vi.fn(),
  followLogs: () => ({ proc: { kill: vi.fn() }, done: Promise.resolve() }),
  removeContainer: vi.fn(async () => true),
  stopContainer: vi.fn(async () => true),
  containersWithLabel: vi.fn(async () => []),
  networksWithLabel: vi.fn(async () => []),
  volumesWithLabel: vi.fn(async () => []),
  imagesWithLabel: vi.fn(async () => []),
}));
vi.mock("../src/executor/process/group.ts", async (original) => ({
  ...(await original<typeof import("../src/executor/process/group.ts")>()),
  procAlive: () => false,
  groupAlive: () => false,
}));

it.each([
  ["docker", 0, false],
  ["docker", 7, false],
  ["process", 0, false],
  ["process", 7, false],
  ["docker", 0, true],
] as const)(
  "recovers an exited %s run (%i) with its persisted setup timeout (present=%s)",
  async (backend, code, setupTimedOut) => {
    const home = mkdtempSync(join(tmpdir(), "orbit-timeout-recovery-"));
    const paths = orbitPaths({ ORBIT_HOME: home });
    ensureHome(paths);
    const store = new Store(paths.db);
    const runs = new RunService({ store, paths, probe: vi.fn() });
    const run = Run.parse({
      id: "recovered",
      spec: {
        backend,
        ...(backend === "docker" ? { image: "fixture" } : {}),
        command: ["true"],
        timeoutMin: 1,
      },
      state: "running",
      reason: null,
      exitCode: null,
      node: paths.node,
      image: "fixture",
      containerId: backend === "docker" ? "fixture-container" : null,
      proc: backend === "process" ? { pid: 123456, start: "0" } : null,
      lease: null,
      code: null,
      cleanup: "pending",
      note: "",
      createdAt: "2020-01-01T00:00:00Z",
      startedAt: "2020-01-01T00:00:00Z",
      endedAt: null,
    });
    const dirs = runs.dirs(run.id);
    mkdirSync(dirs.output, { recursive: true });
    writeFileSync(dirs.log, "");
    writeFileSync(join(dirs.root, "exit-code"), String(code));
    const setupFailure = "Agent install failed (timed out after 2s); see orbit/agent/setup.log";
    if (setupTimedOut) writeFileSync(join(dirs.root, AGENT_SETUP_TIMEOUT), setupFailure);
    store.putRun(run);
    if (backend === "docker")
      store.addEvent(run.id, "container_created", "already recorded", run.createdAt);
    vi.mocked(docker.inspectContainer).mockResolvedValue({
      id: "fixture-container",
      createdAt: "2020-01-01T00:00:00.000123456Z",
      startedAt: "2020-01-01T00:00:00.001234567Z",
      running: false,
      exitCode: code,
      oomKilled: false,
      health: null,
      gpuIds: [],
      pid: 0,
    });
    vi.mocked(docker.waitContainer).mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 20));
      return code;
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
      expect(runs.get(run.id)).toMatchObject({
        state: code === 0 && !setupTimedOut ? "succeeded" : "failed",
        exitCode: code,
        reason: setupTimedOut ? setupFailure : code === 0 ? null : "exit code 7",
        cleanup: "done",
      });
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
