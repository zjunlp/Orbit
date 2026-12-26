import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import * as confirmation from "../src/cli/confirm.ts";
import { createProgram } from "../src/cli/program.ts";
import { OrbitClient, tryConnect } from "../src/client/index.ts";
import { orbitPaths } from "../src/config/paths.ts";
import { Run } from "../src/contracts/index.ts";

vi.mock("../src/client/index.ts", async (original) => ({
  ...(await original<typeof import("../src/client/index.ts")>()),
  tryConnect: vi.fn(),
}));

const home = mkdtempSync(join(tmpdir(), "orbit-wait-cli-"));
const exitCode = process.exitCode;
afterAll(() => rmSync(home, { recursive: true, force: true }));
afterEach(() => {
  process.exitCode = exitCode;
  vi.restoreAllMocks();
});

// Explicit client double with the daemon's descending (createdAt, id) cursor and tied timestamps.
function fixture(count: number) {
  const client = new OrbitClient({ url: "http://unused", token: "fixture", pid: 0 });
  vi.mocked(tryConnect).mockResolvedValue(client);
  vi.spyOn(console, "log").mockImplementation(() => {});
  const base = Run.parse({
    id: "base",
    state: "succeeded",
    cleanup: "done",
    spec: { backend: "process", command: ["true"], group: "fixture" },
    reason: null,
    exitCode: 0,
    node: "fixture",
    image: null,
    containerId: null,
    lease: null,
    code: null,
    note: "",
    createdAt: "2026-12-26T00:00:00.000Z",
    startedAt: null,
    endedAt: null,
  });
  const rows = Array.from({ length: count }, (_, i) => ({
    ...base,
    id: `run-${String(count - i).padStart(5, "0")}`,
  }));
  const list = vi
    .spyOn(client, "listPage")
    .mockImplementation(async ({ limit = 500, before } = {}) => {
      const start = before ? rows.findIndex((r) => r.id === before.id) + 1 : 0;
      const runs = rows.slice(start, start + limit);
      const last = runs.at(-1);
      return {
        runs,
        next: last && runs.length === limit ? { id: last.id, createdAt: last.createdAt } : null,
      };
    });
  const get = vi.spyOn(client, "get").mockImplementation(async (id) => ({
    ...base,
    id,
    state: id === "run-00001" ? "failed" : "succeeded",
  }));
  const remove = vi
    .spyOn(client, "deleteRuns")
    .mockImplementation(async (ids) => ({ deleted: ids, leftovers: [] }));
  const confirm = vi.spyOn(confirmation, "confirmTyped").mockResolvedValue();
  const run = (...args: string[]) =>
    createProgram({ runDaemon: vi.fn() }, orbitPaths({ ORBIT_HOME: home })).parseAsync(args, {
      from: "user",
    });
  return { run, list, get, remove, confirm, rows, base };
}

it.each(["wait", "rm"])("checks %s targets before connecting to the daemon", async (command) => {
  const { run, list, remove, confirm } = fixture(0);
  vi.mocked(tryConnect).mockClear();
  await expect(run(command)).rejects.toThrow("give run ids or --group");
  await expect(run(command, "extra", "--group", "")).rejects.toThrow("--group must not be empty");
  expect(tryConnect).not.toHaveBeenCalled();
  await expect(run(command, "--group", "fixture")).rejects.toThrow("give run ids or --group");
  expect(list).toHaveBeenCalledOnce();
  expect(confirm).not.toHaveBeenCalled();
  expect(remove).not.toHaveBeenCalled();
});

it("waits for the oldest failure beyond 10,000 and only waits once for overlapping IDs", async () => {
  const { run, list, get, rows, base } = fixture(10_001);
  rows[10_000] = { ...base, id: "run-00001", state: "running", cleanup: "pending" };
  await run("wait", "run-10001", "-g", "fixture");
  expect(list.mock.calls.length).toBeGreaterThan(20);
  for (const [q] of list.mock.calls) {
    expect(q?.group).toBe("fixture");
    expect(q?.limit).toBeLessThanOrEqual(500);
  }
  expect(get).toHaveBeenCalledExactlyOnceWith("run-00001");
  expect(console.log).toHaveBeenCalledTimes(10_001);
  expect(process.exitCode).toBe(1);
});

it("checks the empty final page and confirms the complete group for one deletion", async () => {
  const { run, list, remove, confirm, rows } = fixture(5000);
  await run("rm", "-g", "fixture");
  expect(list).toHaveBeenCalledTimes(11);
  expect(confirm).toHaveBeenCalledWith("delete 5000 run(s) of group fixture", "fixture", undefined);
  expect(remove).toHaveBeenCalledExactlyOnceWith(rows.map((r) => r.id));
});

it("never divides an oversized group into partial deletions, even with --yes", async () => {
  const { run, remove, confirm } = fixture(10_001);
  await expect(run("rm", "-g", "fixture", "--yes")).rejects.toThrow(/10001.*5000/);
  expect(confirm).not.toHaveBeenCalled();
  expect(remove).not.toHaveBeenCalled();
});

it("counts unique mixed targets in the typed confirmation and honors cancellation", async () => {
  const { run, confirm, remove } = fixture(2);
  confirm.mockRejectedValueOnce(new Error("confirmation did not match"));
  await expect(run("rm", "extra", "run-00001", "-g", "fixture")).rejects.toThrow(/confirmation/);
  expect(confirm).toHaveBeenCalledWith(
    "delete 3 run(s) from the supplied IDs and group fixture",
    "delete 3 runs",
    undefined,
  );
  expect(remove).not.toHaveBeenCalled();
  await run("rm", "extra", "run-00001", "-g", "fixture", "--yes");
  expect(confirm).toHaveBeenLastCalledWith(expect.any(String), "delete 3 runs", true);
  expect(remove).toHaveBeenCalledExactlyOnceWith(["extra", "run-00001", "run-00002"]);
});

it("rejects partial or inconsistent lists before prompting, waiting or deleting", async () => {
  const { run, list, remove, confirm, get, rows, base } = fixture(500);
  const next = { createdAt: base.createdAt, id: "run-00001" };
  const rm = () => run("rm", "extra", "--group", "fixture", "--yes");
  list.mockResolvedValueOnce({ runs: rows, next }).mockRejectedValueOnce(new Error("offline"));
  await expect(rm()).rejects.toThrow("offline");
  list.mockResolvedValueOnce({ runs: rows, next: null });
  await expect(rm()).rejects.toThrow(/missing run page cursor/);
  list.mockResolvedValueOnce({ runs: rows, next: { ...next, id: "wrong" } });
  await expect(rm()).rejects.toThrow(/invalid run page cursor/);
  list.mockResolvedValueOnce({ runs: rows, next }).mockResolvedValueOnce({ runs: rows, next });
  await expect(rm()).rejects.toThrow(/repeated group runs/);
  list.mockResolvedValueOnce({ runs: rows.slice(0, 2), next: null });
  await expect(rm()).rejects.toThrow(/incomplete group listing/);
  list.mockResolvedValueOnce({
    runs: [{ ...base, spec: { ...base.spec, group: "other" } }],
    next: null,
  });
  await expect(rm()).rejects.toThrow(/outside the requested group/);
  list.mockResolvedValueOnce({ runs: rows, next }).mockRejectedValueOnce(new Error("offline"));
  await expect(run("wait", "-g", "fixture")).rejects.toThrow("offline");
  expect(get).not.toHaveBeenCalled();
  expect(confirm).not.toHaveBeenCalled();
  expect(remove).not.toHaveBeenCalled();
});
