// Real RunService, SQLite and image watchdog. Docker is a test executable in a temporary home.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  vi.spyOn(docker, "imageId").mockResolvedValue("main-id");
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
      volumes: ["data"],
      services: [{ name: "db", ...(op === "pull" ? { image: "db:1" } : { dockerfile }) }],
    });
  return { runs, paths, store, submit };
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
    expect(docker.volumesWithLabel).toHaveBeenCalledWith(expect.any(String), id);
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
