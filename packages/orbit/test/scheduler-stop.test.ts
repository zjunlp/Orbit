// Real scheduler, stop and SQLite; resource/blocker waits and execution are explicit test doubles.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { ensureHome, orbitPaths } from "../src/config/paths.ts";
import { type NodeResources, Run, type RunSpec } from "../src/contracts/index.ts";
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
});
const resources: NodeResources = {
  node: "fixture",
  devices: [],
  gpus: [],
  gpuError: null,
  probedAt: "2026-12-01T00:00:00.000Z",
  cpu: { count: 8, load1: 0, busy: 0 },
  memory: { totalGB: 64, availableGB: 60 },
  disk: { path: "/", totalGB: 100, freeGB: 50 },
};
function fixture(probe = vi.fn(async () => resources)) {
  const home = mkdtempSync(join(tmpdir(), "orbit-scheduler-stop-"));
  const paths = orbitPaths({ ORBIT_HOME: home, ORBIT_NODE: "fixture" });
  ensureHome(paths);
  const store = new Store(paths.db);
  const runs = new RunService({ store, paths, probe });
  const internal = runs as unknown as {
    launch(id: string): Promise<void>;
    localBlocker(spec: RunSpec): Promise<string | null>;
  };
  const launch = vi.spyOn(internal, "launch").mockResolvedValue();
  const result = { home, store, runs, internal, launch, probe };
  fixtures.push(result);
  return result;
}
function queue(f: ReturnType<typeof fixture>) {
  const run = Run.parse({
    id: "queued",
    spec: { image: "fixture", command: ["true"], resources: { cpus: 1, memGB: 1 } },
    state: "queued",
    reason: null,
    exitCode: null,
    node: "fixture",
    image: "fixture",
    containerId: null,
    lease: null,
    code: null,
    cleanup: "pending",
    note: "",
    createdAt: "2026-12-01T00:00:00.000Z",
    startedAt: null,
    endedAt: null,
  });
  f.store.putRun(run);
  return run.id;
}
function unchanged(f: ReturnType<typeof fixture>, id: string) {
  expect(f.runs.get(id)).toMatchObject({ state: "queued", lease: null, containerId: null });
  expect(f.store.activeLeases()).toEqual([]);
  expect(f.launch).not.toHaveBeenCalled();
}

it("keeps submissions queued after stop instead of granting a lease", async () => {
  const f = fixture();
  await f.runs.stop();
  const run = await f.runs.submit({
    image: "fixture",
    command: ["true"],
    resources: { cpus: 1, memGB: 1 },
  });
  await f.runs.tick();
  unchanged(f, run.id);
});

it("does not lease after stop while a resource probe is in flight", async () => {
  const gate = Promise.withResolvers<NodeResources>();
  const f = fixture(vi.fn(() => gate.promise));
  const id = queue(f);
  const tick = f.runs.tick();
  expect(f.probe).toHaveBeenCalledOnce();
  const stopped = f.runs.stop();
  gate.resolve(resources);
  await Promise.all([tick, stopped]);
  unchanged(f, id);
});

it("does not lease after stop while the local placement check is in flight", async () => {
  const f = fixture();
  const id = queue(f);
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<string | null>();
  vi.spyOn(f.internal, "localBlocker").mockImplementation(() => {
    entered.resolve();
    return gate.promise;
  });
  const tick = f.runs.tick();
  await entered.promise;
  const stopped = f.runs.stop();
  gate.resolve(null);
  await Promise.all([tick, stopped]);
  unchanged(f, id);
});
