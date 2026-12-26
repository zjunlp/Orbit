// Real SQLite, Run service, Docker launch sequence, watchers and cleanup. No Docker CLI is invoked.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { classify } from "../src/bench/classify.ts";
import { ensureHome, orbitPaths } from "../src/config/paths.ts";
import { type RoleAllocation, Run, ScoreResult } from "../src/contracts/index.ts";
import { runAfter, WatchStopped } from "../src/executor/container/phases.ts";
import { DOCKER_RETRY_MS } from "../src/executor/control.ts";
import * as docker from "../src/executor/docker.ts";
import * as commands from "../src/lib/exec.ts";
import { cleanup as cleanupRun, retryCleanup } from "../src/runs/cleanup.ts";
import type { RunContext } from "../src/runs/context.ts";
import { RunService } from "../src/runs/service.ts";
import { initializeRun } from "../src/runs/submission.ts";
import { Store } from "../src/store/index.ts";

vi.mock("../src/executor/sampling.ts", () => ({ startUsage: vi.fn(), stopUsage: vi.fn() }));
vi.mock("../src/executor/docker.ts", async (original) => ({
  ...(await original<typeof docker>()),
  gpuModeProbe: () => () => "gpus",
  imageId: vi.fn(async (image: string) => `${image}-id`),
  pullImage: vi.fn(async () => 0),
  createVolume: vi.fn(async () => null),
  createNetwork: vi.fn(async () => null),
  startContainer: vi.fn(async (spec: docker.ContainerSpec, beforeStart: (id: string) => void) => {
    const id = `${spec.name}-id`;
    beforeStart(id);
    return id;
  }),
  inspectContainer: vi.fn(async () => null),
  stopContainer: vi.fn(async () => {}),
  waitContainer: vi.fn(async () => 0),
  removeContainer: vi.fn(async () => true),
  followLogs: () => ({ stop: vi.fn(), done: Promise.resolve(true) }),
  containersWithLabel: vi.fn(async () => []),
  networksWithLabel: vi.fn(async () => []),
  volumesWithLabel: vi.fn(async () => []),
  execRead: async () => ({ code: 0, stdout: "absent", stderr: "" }),
  execWait: vi.fn(async () => 0),
  execDetached: vi.fn(async () => null),
}));

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

const id = "fixture";
const services = [{ name: "db", image: "support" }];
const status = {
  id: "orbit-fixture-id",
  running: true,
  exitCode: 0,
  oomKilled: false,
  gpuIds: [],
  pid: 0,
  health: null,
};

function fixture(options: object = {}) {
  const home = mkdtempSync(join(tmpdir(), "orbit-launch-"));
  const paths = orbitPaths({ ORBIT_HOME: home });
  ensureHome(paths);
  function open() {
    const store = new Store(paths.db);
    const runs = new RunService({ paths, store, probe: vi.fn() });
    const owner = runs as unknown as {
      context: RunContext;
      leaseLocal(run: Run, roles: RoleAllocation[]): void;
      recover(): Promise<void>;
    };
    const ctx = owner.context;
    ctx.tick = async () => {};
    const close = async () => {
      await runs.stop();
      if (store.db.isOpen) store.close();
    };
    cleanup.unshift(close);
    return { runs, store, ctx, owner, close, current: () => ctx.mustGet(id) };
  }
  cleanup.push(async () => rmSync(home, { recursive: true, force: true }));
  const f = open();
  mkdirSync(f.runs.dirs(id).root, { recursive: true });
  initializeRun(f.runs.dirs(id));
  const run = Run.parse({
    id,
    spec: { image: "main", command: ["true"], ...options },
    state: "queued",
    reason: null,
    exitCode: null,
    node: "fixture",
    image: null,
    containerId: null,
    lease: null,
    code: null,
    cleanup: "pending",
    note: "",
    createdAt: new Date().toISOString(),
    startedAt: null,
    endedAt: null,
  });
  f.store.putRun(run);
  const start = () =>
    f.owner.leaseLocal(run, [{ role: "main", devices: [], gpuIds: [], cpus: 1, memGB: 1 }]);
  return { ...f, open, start };
}

function pending<T>(result: T) {
  const began = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<void>();
  return {
    began: began.promise,
    finish: ready.resolve,
    request: async () => {
      began.resolve();
      await ready.promise;
      return result;
    },
  };
}

function interruptedService(state: "paused" | "restarting", dependency = true) {
  const paused = state === "paused";
  const options = paused ? { healthcheck: { command: ["probe"] } } : { restart: "on-failure" };
  const f = fixture({
    services: [{ ...services[0], ...options }],
    dependsOn: dependency ? ["db"] : [],
  });
  const db = { ...status, id: "orbit-fixture-db-id", health: paused ? "healthy" : null };
  let ready = false;
  vi.mocked(docker.inspectContainer).mockImplementation(async (container) => {
    if (container !== db.id) return { ...status, running: false };
    if (f.current().services[0]?.stopState) return { ...db, status: "exited", running: false };
    if (ready) return { ...db, status: "running", pid: 7 };
    return { ...db, status: state, pid: paused ? 7 : 0, exitCode: paused ? 0 : 23 };
  });
  return {
    ...f,
    resume: () => {
      ready = true;
    },
  };
}

it.each(["paused", "restarting"] as const)(
  "waits for a %s service to recover before launch",
  async (state) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const f = interruptedService(state);
    f.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(docker.startContainer).toHaveBeenCalledTimes(1);
    expect(f.current().state).toBe("starting");
    f.resume();
    await vi.advanceTimersByTimeAsync(1000);
    await expect(f.runs.waitDone(id)).resolves.toMatchObject({
      state: "succeeded",
      services: [{ failure: null, stopState: "done" }],
    });
    expect(docker.startContainer).toHaveBeenCalledTimes(2);
  },
);

it("times out a restarting dependency without launching the main container", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const f = interruptedService("restarting");
  f.start();
  await vi.advanceTimersByTimeAsync(60_000);
  await expect(f.runs.waitDone(id)).resolves.toMatchObject({
    state: "failed",
    reason: expect.stringContaining("service db is still restarting"),
    cleanup: "done",
    lease: { state: "released" },
  });
  expect(docker.startContainer).toHaveBeenCalledTimes(1);
});

it.each(["paused", "restarting"] as const)(
  "invalidates the score if the service is %s at shutdown",
  async (state) => {
    const f = interruptedService(state, false);
    f.start();
    const solve = await f.runs.waitDone(id);
    expect(solve).toMatchObject({
      state: "succeeded",
      services: [{ failure: state, stopState: "done" }],
      cleanup: "done",
    });
    expect(docker.stopContainer).toHaveBeenCalledWith("orbit-fixture-db-id");
    const verify = { ...solve, id: "verify", services: [] };
    expect(classify(solve, verify, ScoreResult.parse({ score: 1 }))).toMatchObject({
      evaluation: "invalid",
      failure: "infra",
      score: 1,
    });
  },
);

async function pendingServiceStop(stage: "inspect" | "confirmed" | "failed") {
  const f = fixture({ services });
  const serviceId = "orbit-fixture-db-id";
  const service = { ...status, id: serviceId };
  const reply = pending({ ...service, running: stage !== "confirmed" });
  vi.mocked(docker.inspectContainer).mockImplementation(async (container) => {
    if (container !== serviceId) return { ...status, running: false };
    const run = f.current();
    if (run.exitCode === null) return service;
    const confirming = run.services[0]?.stopState === "running";
    if (stage === "inspect" ? !confirming : confirming) return reply.request();
    return { ...service, running: !confirming };
  });
  f.start();
  await reply.began;
  return { ...f, serviceId, finish: reply.finish };
}

it("keeps edits and the durable cancellation when service inspection finishes late", async () => {
  const f = await pendingServiceStop("inspect");
  f.runs.setNote(id, "keep this");
  f.runs.setFolder([id], "reviewed");
  await f.runs.cancel(id);
  f.finish();
  await vi.waitFor(() => expect(f.current().cleanup).toBe("done"));
  expect(f.current()).toMatchObject({
    note: "keep this",
    folder: "reviewed",
    stopRequested: "cancel",
    state: "cancelled",
    services: [{ containerId: f.serviceId, stopState: "done" }],
    lease: { state: "released" },
  });
});

it("leaves a pending service stop to recovery after shutdown", async () => {
  const f = await pendingServiceStop("inspect");
  await f.runs.stop();
  const before = f.current();
  f.finish();
  await setImmediate();
  expect(docker.stopContainer).not.toHaveBeenCalledWith(f.serviceId);
  expect(docker.removeContainer).not.toHaveBeenCalled();
  expect(f.current()).toEqual(before);
  expect(before.lease?.state).toBe("active");
});

it("collects service logs after an observer fails on a committed stop", async () => {
  const f = await pendingServiceStop("confirmed");
  f.runs.on("change", ({ event }) => {
    if (event?.message === "db: stopped") throw new Error("observer failed");
  });
  f.finish();
  await vi.waitFor(() => expect(f.current().cleanup).toBe("done"));
  expect(f.current().services[0]?.stopState).toBe("done");
  const messages = f.store
    .events(id)
    .filter((event) => event.kind === "service")
    .map((event) => event.message);
  expect(messages).toContain("db: stopped");
  expect(messages).toContain("db: 0/0 collected");
});

it.each(["inspect", "confirmed", "failed"] as const)(
  "ignores a late %s result for a replaced service container",
  async (stage) => {
    const f = await pendingServiceStop(stage);
    const replacement = { name: "db", containerId: "replacement", failure: null };
    f.store.putRun({ ...f.current(), services: [replacement] });
    const before = f.current();
    f.finish();
    await vi.waitFor(() => expect(f.ctx.active.has(id)).toBe(false));
    expect(f.current()).toEqual(before);
    expect(before.lease?.state).toBe("active");
    expect(docker.stopContainer).not.toHaveBeenCalledWith("replacement");
    if (stage === "inspect") expect(docker.stopContainer).not.toHaveBeenCalledWith(f.serviceId);
    expect(docker.removeContainer).not.toHaveBeenCalled();
  },
);

it("starts the main and service images by their first resolved IDs, even after retagging", async () => {
  const f = fixture({ services });
  const refs = new Map([
    ["main", "main-v1"],
    ["support", "db-v1"],
  ]);
  vi.mocked(docker.imageId).mockImplementation(async (image) => refs.get(image) ?? null);
  vi.mocked(docker.createNetwork).mockImplementation(async () => {
    refs.set("main", "main-v2");
    refs.set("support", "db-v2");
    return null;
  });
  f.start();
  await vi.waitFor(() => expect(f.current().cleanup).toBe("done"));
  expect(f.current()).toMatchObject({ image: "main", imageId: "main-v1", state: "succeeded" });
  expect(vi.mocked(docker.startContainer).mock.calls.map(([spec]) => spec.image)).toEqual([
    "db-v1",
    "main-v1",
  ]);
  expect(vi.mocked(docker.startContainer).mock.calls.map(([spec]) => spec.labels)).toMatchObject([
    { "orbit.run": "", "orbit.parent": id },
    { "orbit.run": id, "orbit.parent": "" },
  ]);
  expect(docker.volumesWithLabel).not.toHaveBeenCalled();
  expect(vi.mocked(docker.imageId).mock.calls).toEqual([["main"], ["support"]]);
  expect(docker.pullImage).not.toHaveBeenCalled();
});

it("refuses an existing volume from another attempt before launching any containers", async () => {
  const f = fixture({ services, volumes: ["cache"] });
  vi.mocked(docker.createVolume).mockResolvedValueOnce("volume ownership mismatch");
  f.start();
  await vi.waitFor(() => expect(f.current().cleanup).toBe("done"));
  const event = f.store.eventsPage(id, { kind: "network_start", limit: 1 })[0];
  const labels = {
    "orbit.home": f.ctx.homeLabel,
    "orbit.parent": id,
    "orbit.attempt": String(event?.seq),
  };
  expect(docker.createVolume).toHaveBeenCalledWith("orbit-fixture-cache", labels);
  expect(docker.createNetwork).not.toHaveBeenCalled();
  expect(docker.startContainer).not.toHaveBeenCalled();
  expect(f.current()).toMatchObject({
    state: "failed",
    reason: expect.stringContaining("ownership"),
    lease: { state: "released" },
  });
  expect(docker.volumesWithLabel).toHaveBeenCalledWith(
    "orbit.parent",
    id,
    f.ctx.homeLabel,
    String(event?.seq),
  );
});

it("does not pull or launch when Docker could not inspect an image", async () => {
  const f = fixture();
  vi.mocked(docker.imageId).mockRejectedValueOnce(
    new Error("cannot inspect Docker image (timed out)"),
  );
  f.start();
  await vi.waitFor(() => expect(f.current().cleanup).toBe("done"));
  expect(f.current()).toMatchObject({
    state: "failed",
    reason: expect.stringContaining("timed out"),
    lease: { state: "released" },
  });
  expect(docker.pullImage).not.toHaveBeenCalled();
  expect(docker.startContainer).not.toHaveBeenCalled();
  expect(docker.inspectContainer).not.toHaveBeenCalled();
  expect(docker.removeContainer).not.toHaveBeenCalled();
});

it("persists the created container before Docker starts and cleans it by ID if start fails", async () => {
  const f = fixture();
  const saved = vi.fn();
  vi.mocked(docker.startContainer).mockImplementationOnce(async (spec, beforeStart) => {
    const event = f.store.eventsPage(id, { kind: "container_start", limit: 1 })[0];
    expect(spec.labels["orbit.attempt"]).toBe(String(event?.seq));
    beforeStart(status.id);
    saved(f.current());
    throw new Error("docker start failed");
  });
  f.start();
  await vi.waitFor(() => expect(f.current().cleanup).toBe("done"));
  expect(saved).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      state: "starting",
      startedAt: null,
      containerId: status.id,
      imageId: "main-id",
    }),
  );
  expect(f.current()).toMatchObject({ state: "failed", exitCode: null, startedAt: null });
  expect(docker.removeContainer).toHaveBeenCalledExactlyOnceWith(status.id);
});

it("does not start or signal the container after cancellation during creation", async () => {
  const f = fixture();
  const start = vi.fn();
  vi.mocked(docker.startContainer).mockImplementationOnce(async (_spec, beforeStart) => {
    await f.runs.cancel(id);
    beforeStart(status.id);
    start();
    return status.id;
  });
  f.start();
  await vi.waitFor(() => expect(f.current().cleanup).toBe("done"));
  expect(f.current()).toMatchObject({
    state: "cancelled",
    startedAt: null,
    exitCode: null,
    lease: { state: "released" },
  });
  expect(start).not.toHaveBeenCalled();
  expect(docker.stopContainer).not.toHaveBeenCalled();
  expect(docker.removeContainer).toHaveBeenCalledExactlyOnceWith(status.id);
});

it.each(["create", "start"] as const)(
  "keeps the cancellation requested before docker %s rejects",
  async (phase) => {
    const f = fixture();
    const hold = pending(null);
    vi.mocked(docker.startContainer).mockImplementationOnce(async (_spec, beforeStart) => {
      if (phase === "start") beforeStart(status.id);
      await hold.request();
      throw new Error(`docker ${phase} failed`);
    });
    f.start();
    await hold.began;
    await f.runs.cancel(id);
    expect(f.current()).toMatchObject({ state: "starting", lease: { state: "active" } });
    hold.finish();
    await vi.waitFor(() => expect(f.current().cleanup).toBe("done"));
    expect(f.current()).toMatchObject({
      state: "cancelled",
      stopRequested: "cancel",
      startedAt: null,
      exitCode: null,
      lease: { state: "released" },
    });
    if (phase === "start")
      expect(docker.removeContainer).toHaveBeenCalledExactlyOnceWith(status.id);
    else expect(docker.removeContainer).not.toHaveBeenCalled();
  },
);

it.each(["unconfirmed", "known", "legacy"] as const)(
  "uses cancellation on recovery only when there was no possible start (%s)",
  async (mode) => {
    const f = fixture();
    f.store.putRun({
      ...f.current(),
      state: "starting",
      containerId: mode === "known" ? status.id : null,
      stopRequested: "cancel",
    });
    if (mode !== "legacy") f.store.addEvent(id, "docker_prepare", "fixture");
    f.store.addEvent(id, "container_start", "fixture");
    await f.owner.recover();
    expect(f.current()).toMatchObject({
      state: mode === "unconfirmed" ? "cancelled" : "lost",
      startedAt: null,
      exitCode: null,
      cleanup: "done",
    });
    expect(docker.startContainer).not.toHaveBeenCalled();
  },
);

it.each(["created", "cancelled", "foreign", "unlabelled", "previous", "legacy"] as const)(
  "recovers a same-name container without assuming it was started or belongs to us (%s)",
  async (mode) => {
    const f = fixture();
    const record = f.current();
    f.store.putRun({
      ...record,
      state: "starting",
      stopRequested: mode === "cancelled" ? "cancel" : null,
    });
    if (mode !== "legacy") f.store.addEvent(id, "docker_prepare", "fixture");
    const start = f.store.addEvent(id, "container_start", "fixture");
    const owned = ["created", "cancelled", "legacy"].includes(mode);
    vi.mocked(docker.inspectContainer).mockResolvedValue({
      ...status,
      status: owned ? "created" : "running",
      running: !owned,
      startedAt: "0001-01-01T00:00:00Z",
      createdAt: record.createdAt,
      owner:
        mode === "unlabelled"
          ? {}
          : {
              home: mode === "foreign" ? "another" : f.ctx.homeLabel,
              run: id,
              attempt:
                mode === "legacy" ? undefined : String(start.seq - (mode === "previous" ? 1 : 0)),
            },
    });
    await f.owner.recover();
    await vi.waitFor(() => expect(f.current().cleanup).toBe("done"));
    expect(f.current()).toMatchObject({
      state: mode === "cancelled" ? "cancelled" : "lost",
      startedAt: null,
      exitCode: null,
    });
    expect(docker.waitContainer).not.toHaveBeenCalled();
    expect(docker.stopContainer).not.toHaveBeenCalled();
    if (owned) expect(docker.removeContainer).toHaveBeenCalledExactlyOnceWith(status.id);
    else expect(docker.removeContainer).not.toHaveBeenCalled();
  },
);

it("fails before launch if Docker reports a successful pull but no local image", async () => {
  const f = fixture();
  vi.mocked(docker.imageId).mockResolvedValue(null);
  f.start();
  await vi.waitFor(() => expect(f.current().cleanup).toBe("done"));
  expect(f.current()).toMatchObject({
    state: "failed",
    reason: expect.stringContaining("image ID"),
    lease: { state: "released" },
  });
  expect(docker.pullImage).toHaveBeenCalledOnce();
  expect(docker.startContainer).not.toHaveBeenCalled();
});

it("prevents an old image lookup from launching a service after restart and lease release", async () => {
  const f = fixture({ services, volumes: ["cache"] });
  const image = pending("support-id");
  vi.mocked(docker.imageId).mockImplementation(async (name) =>
    name === "support" ? image.request() : "main-id",
  );
  f.start();
  await image.began;
  await f.close();
  const next = f.open();
  await next.owner.recover();
  expect(next.current()).toMatchObject({
    state: "lost",
    cleanup: "done",
    lease: { state: "released" },
  });
  image.finish();
  await setImmediate();
  expect(docker.createVolume).not.toHaveBeenCalled();
  expect(docker.createNetwork).not.toHaveBeenCalled();
  expect(docker.startContainer).not.toHaveBeenCalled();
});

it("interrupts a pull and waits for its CLI to close before completing shutdown", async () => {
  const f = fixture();
  const pull = pending(0);
  vi.mocked(docker.imageId).mockResolvedValueOnce(null);
  vi.mocked(docker.pullImage).mockImplementationOnce(pull.request);
  f.start();
  await pull.began;
  let closed = false;
  const closing = f.close().then(() => {
    closed = true;
  });
  await setImmediate();
  expect(vi.mocked(docker.pullImage).mock.calls[0]?.[3]?.aborted).toBe(true);
  expect(closed).toBe(false);
  pull.finish();
  await closing;
  await setImmediate();
  expect(docker.startContainer).not.toHaveBeenCalled();
});

it("does not start preparation when cancelled by the lease notification", async () => {
  const f = fixture({ services });
  f.runs.on("change", ({ event }) => {
    if (event?.kind === "leased") void f.runs.cancel(id);
  });
  f.start();
  await vi.waitFor(() => expect(f.current().cleanup).toBe("done"));
  expect(f.current()).toMatchObject({
    state: "cancelled",
    containerId: null,
    lease: { state: "released" },
  });
  expect(docker.imageId).not.toHaveBeenCalled();
  expect(docker.createNetwork).not.toHaveBeenCalled();
  expect(docker.startContainer).not.toHaveBeenCalled();
});

it.each(["main", "support"])(
  "skips a pending %s pull after cancellation during image lookup",
  async (name) => {
    const f = fixture({ services });
    const lookup = pending(null);
    vi.mocked(docker.imageId).mockImplementation(async (image) =>
      image === name ? lookup.request() : "other-id",
    );
    f.start();
    await lookup.began;
    await f.runs.cancel(id);
    lookup.finish();
    await vi.waitFor(() => expect(f.current().cleanup).toBe("done"));
    expect(f.current()).toMatchObject({
      state: "cancelled",
      stopRequested: "cancel",
      lease: { state: "released" },
    });
    expect(docker.pullImage).not.toHaveBeenCalled();
    expect(docker.createNetwork).not.toHaveBeenCalled();
    expect(docker.startContainer).not.toHaveBeenCalled();
  },
);

it("honors a cancellation committed by an image preparation observer", async () => {
  const f = fixture();
  vi.mocked(docker.imageId).mockResolvedValueOnce(null);
  f.runs.on("change", ({ event }) => {
    if (event?.kind === "pull") void f.runs.cancel(id);
  });
  f.start();
  await vi.waitFor(() => expect(f.current().cleanup).toBe("done"));
  expect(f.current()).toMatchObject({ state: "cancelled", stopRequested: "cancel" });
  expect(docker.pullImage).not.toHaveBeenCalled();
  expect(docker.startContainer).not.toHaveBeenCalled();
});

it("keeps the lease and its launch together if a notification listener throws", async () => {
  const f = fixture();
  f.runs.on("change", ({ event }) => {
    if (event?.kind === "leased") throw new Error("observer failed");
  });
  expect(f.start).toThrow("after-commit callback failed");
  await vi.waitFor(() => expect(f.current().cleanup).toBe("done"));
  expect(f.current()).toMatchObject({ state: "succeeded", lease: { state: "released" } });
  expect(docker.startContainer).toHaveBeenCalledOnce();
});

it("does not launch when a transaction containing the lease rolls back", async () => {
  const f = fixture();
  expect(() =>
    f.store.tx(() => {
      f.start();
      throw new Error("rollback");
    }),
  ).toThrow("rollback");
  await setImmediate();
  expect(f.current()).toMatchObject({ state: "queued", lease: null });
  expect(docker.imageId).not.toHaveBeenCalled();
  expect(docker.startContainer).not.toHaveBeenCalled();
});

it("preserves a committed container after a listener failure and stops without waiting for exit", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const f = fixture();
  f.runs.on("change", ({ event }) => {
    if (event?.kind === "started") throw new Error("private listener details");
  });
  const exit = pending(0);
  vi.mocked(docker.inspectContainer).mockResolvedValue(status);
  vi.mocked(docker.waitContainer).mockImplementation(exit.request);
  f.start();
  await exit.began;
  await f.runs.stop();
  expect(f.current()).toMatchObject({
    state: "running",
    containerId: status.id,
    lease: { state: "active" },
  });
  expect(JSON.stringify(log.mock.calls)).not.toContain("private listener details");
  expect(docker.stopContainer).not.toHaveBeenCalled();
  exit.finish();
  await setImmediate();
  expect(docker.removeContainer).not.toHaveBeenCalled();
});

it.each(["volume", "network", "service", "main"])(
  "waits for an outstanding %s creation on stop",
  async (stage) => {
    const f = fixture(stage === "main" ? {} : { services, volumes: ["cache"] });
    const resource = pending(null);
    const container = pending("created");
    if (stage === "volume") vi.mocked(docker.createVolume).mockImplementationOnce(resource.request);
    else if (stage === "network")
      vi.mocked(docker.createNetwork).mockImplementationOnce(resource.request);
    else vi.mocked(docker.startContainer).mockImplementationOnce(container.request);
    const request = stage === "volume" || stage === "network" ? resource : container;
    f.start();
    await request.began;
    let stopped = false;
    const stopping = f.runs.stop().then(() => {
      stopped = true;
    });
    await setImmediate();
    expect(stopped).toBe(false);
    request.finish();
    await stopping;
    await setImmediate();
    expect(f.current()).toMatchObject({
      state: "starting",
      cleanup: "pending",
      lease: { state: "active" },
    });
    expect(docker.startContainer).toHaveBeenCalledTimes(request === resource ? 0 : 1);
    expect(docker.removeContainer).not.toHaveBeenCalled();
  },
);

it("does not dispatch an after command if shutdown interrupts its admission check", async () => {
  const f = fixture({ after: { command: ["true"], timeoutMin: 1 } });
  vi.mocked(docker.inspectContainer).mockResolvedValue(status);
  const writable = pending(0);
  vi.mocked(docker.execWait).mockImplementation(writable.request);
  const after = runAfter(f.ctx, id, status.id, {});
  await writable.began;
  await f.close();
  writable.finish();
  await expect(after).rejects.toBeInstanceOf(WatchStopped);
  expect(docker.execDetached).not.toHaveBeenCalled();
});

function failStarts(store: Store) {
  const { db } = store;
  db.exec(`CREATE TABLE fill_page(data BLOB);
    CREATE TRIGGER no_room BEFORE UPDATE ON runs WHEN NEW.state IN ('running', 'failed', 'lost')
      OR json_array_length(NEW.doc, '$.services') > 0
    BEGIN INSERT INTO fill_page VALUES (zeroblob(1000000)); END;`);
  db.exec(`PRAGMA max_page_count = ${db.prepare("PRAGMA page_count").get()?.page_count}`);
  return () => db.exec("PRAGMA max_page_count = 10000; DROP TRIGGER no_room");
}

it("reattaches after repeated SQLite failures, honors cancellation and holds a lease until removal", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const f = fixture();
  const repair = failStarts(f.store);
  const done = pending(137);
  vi.mocked(docker.waitContainer).mockImplementation(done.request);
  vi.mocked(docker.inspectContainer).mockResolvedValue(status);
  f.start();
  await vi.advanceTimersByTimeAsync(0);
  expect(log).toHaveBeenCalledWith(expect.any(String), "database or disk is full");
  expect(docker.stopContainer).not.toHaveBeenCalled();
  expect(f.current()).toMatchObject({
    state: "starting",
    containerId: status.id,
    lease: { state: "active" },
  });
  await vi.advanceTimersByTimeAsync(DOCKER_RETRY_MS);
  expect(docker.inspectContainer).toHaveBeenCalledWith(status.id);
  expect(docker.waitContainer).not.toHaveBeenCalled();
  repair();
  await f.runs.cancel(id);
  await vi.advanceTimersByTimeAsync(DOCKER_RETRY_MS * 6);
  await done.began;
  expect(docker.startContainer).toHaveBeenCalledTimes(1);
  expect(docker.stopContainer).toHaveBeenCalledExactlyOnceWith(status.id);
  expect(f.current()).toMatchObject({
    state: "running",
    containerId: status.id,
    stopRequested: "cancel",
  });
  vi.mocked(docker.inspectContainer).mockResolvedValue({ ...status, running: false });
  vi.mocked(docker.removeContainer).mockResolvedValueOnce(false);
  done.finish();
  await expect(f.runs.waitDone(id)).resolves.toMatchObject({
    state: "cancelled",
    cleanup: "failed",
    lease: { state: "active" },
  });
  await setImmediate();
  await retryCleanup(f.ctx);
  expect(f.current()).toMatchObject({ cleanup: "done", lease: { state: "released" } });
});

it.each([true, false])(
  "keeps another main with an inherited parent label (saved ID: %s)",
  async (saved) => {
    const f = fixture({ services });
    const sidecar = "a".repeat(64);
    const main = "b".repeat(64);
    const at = f.current().createdAt;
    const done = Run.parse({
      ...f.current(),
      state: "succeeded",
      exitCode: 0,
      startedAt: at,
      endedAt: at,
      containerId: "c".repeat(64),
      lease: {
        id: "lease",
        runId: id,
        node: "fixture",
        gpuIds: [],
        cpus: 1,
        memGB: 1,
        state: "active",
        createdAt: at,
        releasedAt: null,
      },
      services: [{ name: "db", containerId: sidecar, failure: null }],
    });
    if (!done.lease) throw new Error("missing lease");
    f.store.putRun(done);
    f.store.putLease(done.lease);
    const otherLease = { ...done.lease, id: "other-lease", runId: "other" };
    f.store.putLease(otherLease);
    f.store.putRun({
      ...f.current(),
      id: "other",
      state: saved ? "running" : "starting",
      services: [],
      containerId: saved ? main : null,
      lease: otherLease,
      startedAt: saved ? at : null,
      endedAt: null,
      exitCode: null,
    });
    const cli = await vi.importActual<typeof docker>("../src/executor/docker.ts");
    vi.mocked(docker.containersWithLabel).mockImplementation(cli.containersWithLabel);
    vi.spyOn(commands, "exec").mockImplementation(async (_, args) => ({
      code: 0,
      stderr: "",
      stdout: [sidecar, main]
        .map((cid) => (args.includes("--format") ? `${cid}:"other"` : cid))
        .join("\n"),
    }));
    vi.mocked(docker.inspectContainer).mockRejectedValueOnce(new Error("Docker unavailable"));
    await cleanupRun(f.ctx, done);
    if (!saved) {
      expect(f.current()).toMatchObject({ cleanup: "failed", lease: { state: "active" } });
      expect(docker.removeContainer).not.toHaveBeenCalledWith(sidecar);
      vi.mocked(docker.inspectContainer).mockResolvedValue({
        ...status,
        id: main,
        owner: { home: f.ctx.homeLabel, run: "other" },
        createdAt: at,
      });
      await cleanupRun(f.ctx, f.current());
      expect(docker.inspectContainer).toHaveBeenCalledWith("orbit-other");
    } else expect(docker.inspectContainer).not.toHaveBeenCalled();
    expect(docker.removeContainer).toHaveBeenCalledWith(sidecar);
    expect(docker.removeContainer).not.toHaveBeenCalledWith(main);
    expect(f.store.activeLeases()).toEqual([otherLease]);
    expect(f.current()).toMatchObject({ cleanup: "done", lease: { state: "released" } });
  },
);

it("recovers an unrecorded service by label without relaunching the workload", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.spyOn(console, "error").mockImplementation(() => {});
  const f = fixture({ services });
  const repair = failStarts(f.store);
  f.start();
  await vi.advanceTimersByTimeAsync(0);
  expect(docker.stopContainer).toHaveBeenCalledWith("orbit-fixture-db-id");
  expect(f.current().services).toEqual([]);
  repair();
  vi.mocked(docker.containersWithLabel).mockResolvedValue(["orbit-fixture-db-id"]);
  await vi.advanceTimersByTimeAsync(DOCKER_RETRY_MS);
  await f.runs.waitDone(id);
  expect(docker.containersWithLabel).toHaveBeenCalledWith(
    "orbit.parent",
    id,
    f.ctx.homeLabel,
    expect.any(Function),
  );
  expect(docker.removeContainer).toHaveBeenCalledWith("orbit-fixture-db-id");
  expect(docker.startContainer).toHaveBeenCalledTimes(1);
  expect(f.current()).toMatchObject({
    state: "lost",
    cleanup: "done",
    lease: { state: "released" },
  });
});

it("records failure before removing the main container if only the started write failed", async () => {
  const f = fixture();
  f.store.db.exec(`CREATE TRIGGER reject_start BEFORE UPDATE ON runs WHEN NEW.state = 'running'
    BEGIN SELECT RAISE(ABORT, 'cannot record start'); END;`);
  const removed = vi.fn();
  vi.mocked(docker.removeContainer).mockImplementationOnce(async () => {
    removed(f.current().state);
    return true;
  });
  f.start();
  await expect(f.runs.waitDone(id)).resolves.toMatchObject({
    state: "failed",
    reason: "cannot record start",
    cleanup: "done",
    lease: { state: "released" },
  });
  expect(removed).toHaveBeenCalledExactlyOnceWith("failed");
  expect(docker.stopContainer).not.toHaveBeenCalled();
});

it("uses the original Docker deadline after the database recovers", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.spyOn(console, "error").mockImplementation(() => {});
  const f = fixture({ timeoutMin: 1 });
  const repair = failStarts(f.store);
  const startedAt = new Date(Date.now() - 65000).toISOString();
  const exit = pending(0);
  vi.mocked(docker.inspectContainer).mockResolvedValue({ ...status, startedAt });
  vi.mocked(docker.waitContainer).mockImplementation(exit.request);
  f.start();
  await vi.advanceTimersByTimeAsync(0);
  expect(docker.stopContainer).not.toHaveBeenCalled();
  repair();
  await vi.advanceTimersByTimeAsync(DOCKER_RETRY_MS + 1);
  await exit.began;
  expect(docker.stopContainer).toHaveBeenCalledExactlyOnceWith(status.id);
  expect(f.current()).toMatchObject({ startedAt, stopRequested: "timeout" });
  vi.mocked(docker.inspectContainer).mockResolvedValue({ ...status, running: false });
  exit.finish();
  await expect(f.runs.waitDone(id)).resolves.toMatchObject({
    state: "failed",
    reason: "timeout after 1 min",
    cleanup: "done",
    lease: { state: "released" },
  });
});
