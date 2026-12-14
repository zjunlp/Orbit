// Docker calls are explicit doubles; real lifecycle validation is recorded separately.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { Run } from "../src/contracts/index.ts";
import * as services from "../src/executor/container/services.ts";
import * as docker from "../src/executor/docker.ts";
import { LABEL_PARENT } from "../src/executor/layout.ts";
import { cleanupProcess } from "../src/executor/process/backend.ts";

vi.mock("../src/executor/container/services.ts", async (original) => ({
  ...(await original<typeof services>()),
  cleanupServices: vi.fn(async () => true),
}));
vi.mock("../src/executor/docker.ts", async (original) => ({
  ...(await original<typeof docker>()),
  imagesWithLabel: vi.fn(),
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
    store: { addEvent },
  } as unknown as Parameters<typeof cleanupProcess>[0];
  return { run, ctx, cleanupServices, addEvent };
}

it("retains ownership when native child cleanup fails, without removing snapshots early", async () => {
  const f = fixture();
  f.cleanupServices.mockResolvedValue(false);
  expect(await cleanupProcess(f.ctx, f.run)).toBe(false);
  expect(docker.imagesWithLabel).not.toHaveBeenCalled();
  expect(docker.removeImage).not.toHaveBeenCalled();
});

it("requires confirmed snapshot removal before reporting native cleanup complete", async () => {
  const f = fixture();
  vi.mocked(docker.imagesWithLabel).mockResolvedValueOnce(null);
  expect(await cleanupProcess(f.ctx, f.run)).toBe(false);
  vi.mocked(docker.imagesWithLabel).mockResolvedValue(["snapshot"]);
  vi.mocked(docker.removeImage).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  expect(await cleanupProcess(f.ctx, f.run)).toBe(false);
  expect(f.addEvent).not.toHaveBeenCalled();
  expect(await cleanupProcess(f.ctx, f.run)).toBe(true);
  expect(docker.imagesWithLabel).toHaveBeenLastCalledWith(LABEL_PARENT, "native-run");
  expect(docker.removeImage).toHaveBeenLastCalledWith("snapshot");
  expect(f.addEvent).toHaveBeenCalledWith(
    "native-run",
    "cleanup",
    "removed 1 native snapshot image(s)",
  );
});
