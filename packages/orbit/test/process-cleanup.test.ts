// Docker calls are explicit doubles; real lifecycle validation is recorded separately.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { Run } from "../src/contracts/index.ts";
import * as services from "../src/executor/container/services.ts";
import * as docker from "../src/executor/docker.ts";
import { cleanupProcess } from "../src/executor/process/backend.ts";

vi.mock("../src/executor/container/services.ts", async (original) => ({
  ...(await original<typeof services>()),
  cleanupServices: vi.fn(async () => true),
}));
vi.mock("../src/executor/docker.ts", async (original) => ({
  ...(await original<typeof docker>()),
  snapshotImages: vi.fn(),
  removeImage: vi.fn(),
}));

const homes: string[] = [];
afterEach(() => {
  vi.resetAllMocks();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "orbit-process-cleanup-"));
  homes.push(home);
  const run = Run.parse({
    id: "native-run",
    spec: { backend: "process", command: ["true"] },
    state: "succeeded",
    reason: null,
    exitCode: 0,
    node: "fixture",
    image: null,
    containerId: null,
    lease: null,
    code: null,
    note: "",
    cleanup: "pending",
    createdAt: "2026-12-02T00:00:00Z",
    startedAt: null,
    endedAt: null,
  });
  const cleanupServices = vi.mocked(services.cleanupServices);
  cleanupServices.mockResolvedValue(true);
  const addEvent = vi.fn();
  const ctx = {
    paths: { tmp: home },
    homeLabel: "fixture",
    store: { addEvent },
  } as unknown as Parameters<typeof cleanupProcess>[0];
  return { run, ctx, cleanupServices, addEvent };
}

it("retains ownership when native child cleanup fails, without removing snapshots early", async () => {
  const f = fixture();
  f.cleanupServices.mockResolvedValue(false);
  expect(await cleanupProcess(f.ctx, f.run)).toBe(false);
  expect(docker.snapshotImages).not.toHaveBeenCalled();
  expect(docker.removeImage).not.toHaveBeenCalled();
});

it("requires confirmed snapshot removal before reporting native cleanup complete", async () => {
  const f = fixture();
  vi.mocked(docker.snapshotImages).mockResolvedValueOnce(null);
  expect(await cleanupProcess(f.ctx, f.run)).toBe(false);
  vi.mocked(docker.snapshotImages).mockResolvedValue(new Map([[f.run.id, ["snapshot"]]]));
  vi.mocked(docker.removeImage).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  expect(await cleanupProcess(f.ctx, f.run)).toBe(false);
  expect(f.addEvent).not.toHaveBeenCalled();
  expect(await cleanupProcess(f.ctx, f.run)).toBe(true);
  expect(docker.snapshotImages).toHaveBeenLastCalledWith(["native-run"], "fixture");
  expect(docker.removeImage).toHaveBeenLastCalledWith("snapshot");
  expect(f.addEvent).toHaveBeenCalledWith(
    "native-run",
    "cleanup",
    "removed 1 native snapshot image(s)",
  );
});

it("shares a scan only after child cleanup, with independent completion and events", async () => {
  const { ctx, run, cleanupServices, addEvent } = fixture();
  cleanupServices.mockImplementation(async (_ctx, run) => run.id !== "busy");
  vi.mocked(docker.snapshotImages).mockResolvedValue(
    new Map([
      ["a", ["one"]],
      ["b", ["two"]],
      ["other", ["not-ours"]],
    ]),
  );
  vi.mocked(docker.removeImage).mockImplementation(async (id) => id === "one");
  const results = await Promise.all(
    ["a", "b", "a", "busy"].map((id) => cleanupProcess(ctx, { ...run, id })),
  );
  expect(results).toEqual([true, false, true, false]);
  expect(docker.snapshotImages).toHaveBeenCalledExactlyOnceWith(["a", "b"], "fixture");
  expect(vi.mocked(docker.removeImage).mock.calls).toEqual([["one"], ["two"]]);
  expect(addEvent).toHaveBeenCalledExactlyOnceWith(
    "a",
    "cleanup",
    "removed 1 native snapshot image(s)",
  );
});

it("batches a grouped follow-up that finishes shortly after its predecessor", async () => {
  const { ctx, run } = fixture();
  run.spec.group = "bench-fixture";
  const snapshots = vi
    .mocked(docker.snapshotImages)
    .mockImplementation(async (ids) => new Map(ids.map((id) => [id, []])));
  const first = cleanupProcess(ctx, run);
  await new Promise((resolve) => setTimeout(resolve, 150));
  expect(snapshots).not.toHaveBeenCalled();
  const next = cleanupProcess(ctx, { ...run, id: "verify" });
  expect(await Promise.all([first, next])).toEqual([true, true]);
  expect(snapshots).toHaveBeenCalledExactlyOnceWith([run.id, "verify"], "fixture");
});

it("does not reuse a negative result for a Run ready after the scan started", async () => {
  const { ctx, run } = fixture();
  const started = Promise.withResolvers<void>();
  const hold = Promise.withResolvers<Map<string, string[]>>();
  vi.mocked(docker.snapshotImages)
    .mockImplementationOnce(() => {
      started.resolve();
      return hold.promise;
    })
    .mockResolvedValueOnce(new Map([["late", ["late-snapshot"]]]));
  vi.mocked(docker.removeImage).mockResolvedValue(true);
  const first = cleanupProcess(ctx, run);
  await started.promise;
  const late = cleanupProcess(ctx, { ...run, id: "late" });
  await Promise.resolve();
  expect(docker.snapshotImages).toHaveBeenCalledTimes(1);
  hold.resolve(new Map([[run.id, []]]));
  expect(await Promise.all([first, late])).toEqual([true, true]);
  expect(docker.snapshotImages).toHaveBeenLastCalledWith(["late"], "fixture");
  expect(docker.removeImage).toHaveBeenCalledExactlyOnceWith("late-snapshot");
});

it("keeps ownership after a failed batch and isolates separate daemon queues", async () => {
  const { ctx, run } = fixture();
  const other = fixture();
  vi.mocked(docker.snapshotImages).mockImplementation(async (parents) =>
    parents.length > 1 ? null : new Map([[run.id, []]]),
  );
  expect(
    await Promise.all([
      cleanupProcess(ctx, run),
      cleanupProcess(ctx, { ...run, id: "b" }),
      cleanupProcess(other.ctx, run),
    ]),
  ).toEqual([false, false, true]);
  expect(docker.snapshotImages).toHaveBeenCalledTimes(2);
  expect(docker.removeImage).not.toHaveBeenCalled();
  expect(await cleanupProcess(ctx, run)).toBe(true);
  expect(docker.snapshotImages).toHaveBeenCalledTimes(3);
});

it("checks a failed Run separately when other snapshots cannot be inspected", async () => {
  const { ctx, run } = fixture();
  vi.mocked(docker.snapshotImages).mockImplementation(async (parents) =>
    parents.length === 1 && parents[0] === "retry" ? new Map([["retry", []]]) : null,
  );
  const results = await Promise.all([
    cleanupProcess(ctx, run),
    cleanupProcess(ctx, { ...run, id: "another" }),
    cleanupProcess(ctx, { ...run, id: "retry", cleanup: "failed" }),
  ]);
  expect(results).toEqual([false, false, true]);
  expect(docker.snapshotImages).toHaveBeenCalledWith(["retry"], "fixture");
  expect(docker.snapshotImages).toHaveBeenCalledWith([run.id, "another"], "fixture");
});
