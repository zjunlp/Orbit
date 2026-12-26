// Real RunService, SQLite and image watchdog. Docker is a test executable in a temporary home.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { ensureHome, orbitPaths, runDirs } from "../src/config/paths.ts";
import { DEFAULT_SAMPLING } from "../src/config/sampling.ts";
import { NodeResources } from "../src/contracts/index.ts";
import * as docker from "../src/executor/docker.ts";
import { RunService } from "../src/runs/service.ts";
import { Store } from "../src/store/index.ts";

const fixtures: { home: string; store: Store; runs: RunService }[] = [];
const resourcesPerRun = { cpus: 1, memGB: 1 };
afterEach(async () => {
  for (const f of fixtures.splice(0)) {
    await f.runs.stop();
    f.store.close();
    rmSync(f.home, { recursive: true, force: true });
  }
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "orbit-service-image-"));
  const paths = orbitPaths({ ORBIT_HOME: home, ORBIT_NODE: "fixture" });
  ensureHome(paths);
  const store = new Store(paths.db);
  const resources = NodeResources.parse({
    node: paths.node,
    probedAt: new Date().toISOString(),
    gpuError: null,
    gpus: [],
    cpu: { count: 8, busy: 0, load1: 0 },
    memory: { totalGB: 32, availableGB: 30 },
    disk: { path: "/", totalGB: 100, freeGB: 50 },
  });
  const runs = new RunService({
    store,
    paths,
    probe: async () => resources,
    sampling: { ...DEFAULT_SAMPLING, historySec: 0 },
  });
  fixtures.push({ home, store, runs });
  writeFileSync(
    join(home, "docker"),
    `#!/bin/sh
case "$1" in
  pull) exec /bin/sleep 2 ;;
  build) trap 'exit 0' TERM; /bin/sleep 0.4 ;;
esac
`,
    { mode: 0o755 },
  );
  vi.stubEnv("PATH", home);
  vi.stubEnv("ORBIT_IMAGE_DEADLINE_MIN", "0.002");
  vi.spyOn(docker, "imageExists").mockImplementation(async (image) => image === "main");
  vi.spyOn(docker, "imageId").mockImplementation(async (image) =>
    image === "main" ? "main-id" : null,
  );
  vi.spyOn(docker, "removeContainer").mockResolvedValue(true);
  vi.spyOn(docker, "containersWithLabel").mockResolvedValue([]);
  vi.spyOn(docker, "networksWithLabel").mockResolvedValue([]);
  vi.spyOn(docker, "volumesWithLabel").mockResolvedValue([]);
  vi.spyOn(docker, "createVolume").mockResolvedValue(null);
  vi.spyOn(docker, "createNetwork").mockResolvedValue(null);
  vi.spyOn(docker, "startContainer").mockRejectedValue(new Error("unexpected start"));
  mkdirSync(join(home, "context"));
  const dockerfile = join(home, "context", "Dockerfile");
  writeFileSync(dockerfile, "FROM scratch\n");
  const submit = (op: "pull" | "build") =>
    runs.submit({
      image: "main",
      command: ["true"],
      resources: resourcesPerRun,
      volumes: ["data"],
      services: [{ name: "db", ...(op === "pull" ? { image: "db:1" } : { dockerfile }) }],
    });
  return { runs, paths, store, submit, dockerfile, home };
}

function expectNoStart() {
  expect(docker.createVolume).not.toHaveBeenCalled();
  expect(docker.createNetwork).not.toHaveBeenCalled();
  expect(docker.startContainer).not.toHaveBeenCalled();
}

it.each(["pull", "build"] as const)(
  "stops a stalled service image %s and releases its lease after cleanup",
  async (op) => {
    const { runs, paths, store, submit } = fixture();
    const { id } = await submit(op);
    const done = await runs.waitDone(id);
    expect(done).toMatchObject({
      state: "failed",
      reason: expect.stringMatching(
        new RegExp(`service db: docker ${op}.*0.002 min.*ORBIT_IMAGE_DEADLINE_MIN`),
      ),
      exitCode: null,
      cleanup: "done",
      lease: { state: "released" },
    });
    expect(readFileSync(runDirs(paths, id).log, "utf8")).toContain(
      `docker ${op} stopped after 0.002 min`,
    );
    expectNoStart();
    expect(docker.volumesWithLabel).toHaveBeenCalledWith(
      expect.any(String),
      id,
      expect.any(String),
      expect.stringMatching(/^\d+$/),
    );
    expect(store.activeLeases()).toEqual([]);
  },
);

it("preserves a normal build failure and keeps the lease until cleanup is confirmed", async () => {
  const { runs, store, submit } = fixture();
  vi.spyOn(docker, "buildImage").mockResolvedValue(9);
  vi.mocked(docker.containersWithLabel).mockResolvedValue(null);
  const { id } = await submit("build");
  expect(await runs.waitDone(id)).toMatchObject({
    state: "failed",
    reason: "service db: docker build failed with exit code 9",
    cleanup: "failed",
    lease: { state: "active" },
  });
  expectNoStart();
  vi.mocked(docker.containersWithLabel).mockResolvedValue([]);
  await expect
    .poll(async () => {
      await runs.tick();
      return runs.get(id)?.cleanup;
    })
    .toBe("done");
  expect(store.activeLeases()).toEqual([]);
});

it.each([0, docker.IMAGE_TIMEOUT])(
  "honors cancellation while a service pull settles with code %i",
  async (code) => {
    const { runs, store, submit } = fixture();
    const pull = Promise.withResolvers<number>();
    vi.spyOn(docker, "pullImage").mockReturnValue(pull.promise);
    const { id } = await submit("pull");
    await expect.poll(() => vi.mocked(docker.pullImage).mock.calls.length).toBe(1);
    await runs.cancel(id);
    expect(store.activeLeases()).toHaveLength(1);
    pull.resolve(code);
    expect(await runs.waitDone(id)).toMatchObject({
      state: "cancelled",
      cleanup: "done",
      lease: { state: "released" },
    });
    expectNoStart();
    expect(store.activeLeases()).toEqual([]);
  },
);

function controlledBuild() {
  const f = fixture();
  const done = Promise.withResolvers<number | string>();
  const build = vi.spyOn(docker, "buildImage").mockImplementation((_df, _dir, _tag, _log, opts) => {
    opts?.signal?.addEventListener("abort", () => done.reject(opts.signal?.reason));
    return done.promise;
  });
  const submit = (file = f.dockerfile) =>
    f.runs.submit({ dockerfile: file, command: ["true"], resources: resourcesPerRun });
  const started = () => expect.poll(() => build.mock.calls.length).toBe(1);
  const joined = (id: string, owner: string) =>
    expect
      .poll(() => f.runs.events(id).some((e) => e.message.includes(`build log in Run ${owner}`)))
      .toBe(true);
  return { ...f, done, build, submitMain: submit, started, joined };
}

it("keeps the build owner leased until the last interested Run cancels", async () => {
  const { runs, store, build, submit, started, joined } = controlledBuild();
  const first = await submit("build");
  await started();
  const second = await submit("build");
  await joined(second.id, first.id);
  const signal = build.mock.calls[0]?.[4]?.signal;
  await runs.cancel(first.id);
  expect(signal?.aborted).toBe(false);
  expect(store.activeLeases()).toHaveLength(2);
  await runs.cancel(second.id);
  expect(signal?.aborted).toBe(true);
  for (const { id } of [first, second]) {
    expect(await runs.waitDone(id)).toMatchObject({
      state: "cancelled",
      cleanup: "done",
      lease: { state: "released" },
    });
  }
  expect(build).toHaveBeenCalledOnce();
  expectNoStart();
});

it("detaches a cancelled waiter, propagates a shared error and permits a new attempt", async () => {
  const { done, runs, build, submitMain, started, joined } = controlledBuild();
  const first = await submitMain();
  await started();
  const second = await submitMain();
  await joined(second.id, first.id);
  await runs.cancel(second.id);
  expect(await runs.waitDone(second.id)).toMatchObject({ state: "cancelled", cleanup: "done" });
  expect(build.mock.calls[0]?.[4]?.signal?.aborted).toBe(false);
  const third = await submitMain();
  await joined(third.id, first.id);
  done.resolve(9);
  for (const { id } of [first, third])
    expect(await runs.waitDone(id)).toMatchObject({
      state: "failed",
      reason: "docker build failed with exit code 9",
      cleanup: "done",
    });
  expect(build).toHaveBeenCalledOnce();
  build.mockResolvedValueOnce(8);
  const retry = await submitMain();
  expect((await runs.waitDone(retry.id)).reason).toBe("docker build failed with exit code 8");
  expect(build).toHaveBeenCalledTimes(2);
  expectNoStart();
});

it("rechecks a waiting Run's own copy before accepting the owner's image", async () => {
  const { done, runs, build, submitMain, started, joined, home } = controlledBuild();
  const other = join(home, "other", "context");
  mkdirSync(other, { recursive: true });
  const file = join(other, "Dockerfile");
  writeFileSync(file, "FROM scratch\n");
  const first = await submitMain();
  await started();
  const second = await submitMain(file);
  await joined(second.id, first.id);
  await runs.cancel(first.id);
  writeFileSync(file, "FROM scratch\nLABEL changed=yes\n");
  done.resolve(`sha256:${"a".repeat(64)}`);
  expect((await runs.waitDone(first.id)).state).toBe("cancelled");
  expect(await runs.waitDone(second.id)).toMatchObject({
    state: "failed",
    reason: expect.stringContaining("context changed while waiting"),
    cleanup: "done",
  });
  expect(build).toHaveBeenCalledOnce();
  expectNoStart();
});

it("builds independently when ignore rules prevent a complete context fingerprint", async () => {
  const { done, runs, home, build, submitMain } = controlledBuild();
  writeFileSync(join(home, "context", ".dockerignore"), "cache\n");
  const both = await Promise.all([submitMain(), submitMain()]);
  await expect.poll(() => build.mock.calls.length).toBe(2);
  done.resolve(3);
  for (const { id } of both) expect((await runs.waitDone(id)).state).toBe("failed");
  expectNoStart();
});

it.each(["pull", "build"] as const)(
  "closes a running %s and disposes staging on shutdown",
  async (op) => {
    const { runs, paths, home, submit } = fixture();
    vi.stubEnv("ORBIT_IMAGE_DEADLINE_MIN", "1");
    writeFileSync(
      join(home, "docker"),
      `#!/bin/sh
case "$1" in
  pull|build)
    trap 'echo finished; exit 0' TERM
    echo preparing
    while true; do /bin/sleep 1; done ;;
esac
`,
    );
    const { id } = await submit(op);
    const dirs = runDirs(paths, id);
    const log = () => readFileSync(dirs.log, "utf8");
    await expect.poll(log).toContain("preparing");
    await runs.stop();
    expect(log()).toContain("finished");
    expect(readdirSync(dirs.root).some((name) => name.startsWith(".docker-build-"))).toBe(false);
    expect(runs.get(id)).toMatchObject({
      state: "starting",
      cleanup: "pending",
      lease: { state: "active" },
    });
    expectNoStart();
  },
);
