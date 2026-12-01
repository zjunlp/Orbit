import type { Run } from "@zjunlp/orbit/contracts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("react", () => ({
  useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot(),
}));
vi.mock("../src/lib/browser-notify.ts", () => ({ notifyTransition: vi.fn() }));
class Source extends EventTarget {
  static CLOSED = 2;
  static latest: Source;
  readyState = 1;
  constructor() {
    super();
    Source.latest = this;
  }
  close() {}
  send(type: string, data: unknown) {
    this.dispatchEvent(new MessageEvent(type, { data: JSON.stringify(data) }));
  }
}
beforeEach(() => vi.resetModules());
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const run = (id: string, state = "running") => ({ id, state, createdAt: id }) as Run;

it("preserves SSE upserts and deletion tombstones across full loads and reconnects", async () => {
  vi.stubGlobal("EventSource", Source);
  const { api } = await import("../src/lib/api.ts");
  const { promise, resolve } = Promise.withResolvers<Run[]>();
  const fetch = vi.spyOn(api, "allRuns").mockReturnValueOnce(promise);
  const { startRunsStore, useRunsState } = await import("../src/lib/runs-store.ts");
  startRunsStore();
  const source = Source.latest;
  source.dispatchEvent(new Event("open"));
  source.send("run", run("old", "succeeded"));
  source.send("run", run("new"));
  source.send("deleted", { ids: ["deleted"] });
  resolve([run("old"), run("deleted"), run("historical")]);
  await vi.waitFor(() => expect(useRunsState().loaded).toBe(true));
  expect([...useRunsState().runs.keys()]).toEqual(["old", "historical", "new"]);
  expect(useRunsState().runs.get("old")?.state).toBe("succeeded");
  fetch.mockResolvedValueOnce([run("after-reconnect")]);
  source.dispatchEvent(new Event("error"));
  source.dispatchEvent(new Event("open"));
  await vi.waitFor(() => expect(useRunsState().runs.has("after-reconnect")).toBe(true));
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("restarts pagination after a reconnect during a load to recover missed changes", async () => {
  vi.stubGlobal("EventSource", Source);
  const { api } = await import("../src/lib/api.ts");
  const first = Promise.withResolvers<Run[]>();
  const second = Promise.withResolvers<Run[]>();
  const fetch = vi
    .spyOn(api, "allRuns")
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(second.promise);
  const { startRunsStore, useRunsState } = await import("../src/lib/runs-store.ts");
  startRunsStore();
  const source = Source.latest;
  source.dispatchEvent(new Event("open"));
  source.dispatchEvent(new Event("error"));
  source.dispatchEvent(new Event("open"));
  expect(fetch).toHaveBeenCalledTimes(1);
  first.resolve([run("updated-while-disconnected"), run("deleted-while-disconnected")]);
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
  source.send("run", run("new-after-reconnect"));
  second.resolve([run("updated-while-disconnected", "succeeded")]);
  await vi.waitFor(() =>
    expect(useRunsState().runs.get("updated-while-disconnected")?.state).toBe("succeeded"),
  );
  expect([...useRunsState().runs.keys()]).toEqual([
    "updated-while-disconnected",
    "new-after-reconnect",
  ]);
});

it("does not apply a late mutation response over a newer live Run or deletion", async () => {
  const { upsertRun, removeRuns, useRunsState } = await import("../src/lib/runs-store.ts");
  const starting = { ...run("r"), note: "before" };
  upsertRun(starting);
  const saved = { ...starting, note: "saved" };
  upsertRun(saved, starting);
  expect(useRunsState().runs.get("r")).toBe(saved);
  const finished = { ...saved, state: "succeeded" as const, note: "newer CLI note" };
  upsertRun(finished);
  upsertRun(saved, starting);
  expect(useRunsState().runs.get("r")).toBe(finished);
  removeRuns(["r"]);
  upsertRun(saved, finished);
  expect(useRunsState().runs.has("r")).toBe(false);
});

it("loads a missing Run into the shared store without blocking on unrelated stream updates", async () => {
  const { api } = await import("../src/lib/api.ts");
  const pending = Promise.withResolvers<Run>();
  vi.spyOn(api, "run").mockReturnValueOnce(pending.promise);
  const { loadRun, upsertRun, useRunsState } = await import("../src/lib/runs-store.ts");
  const request = loadRun("historical");
  upsertRun(run("unrelated", "succeeded"));
  const historical = run("historical", "succeeded");
  pending.resolve(historical);
  expect(await request).toBe(historical);
  expect(useRunsState().runs.get("historical")).toBe(historical);
  expect(useRunsState().runs.get("unrelated")?.state).toBe("succeeded");
});

it("preserves a live completion when an older individual read returns", async () => {
  const { api } = await import("../src/lib/api.ts");
  const pending = Promise.withResolvers<Run>();
  vi.spyOn(api, "run").mockReturnValueOnce(pending.promise);
  const { loadRun, upsertRun, useRunsState } = await import("../src/lib/runs-store.ts");
  const request = loadRun("r");
  const finished = run("r", "succeeded");
  upsertRun(finished);
  pending.resolve(run("r"));
  expect(await request).toBe(finished);
  expect(useRunsState().runs.get("r")).toBe(finished);
});

it.each([false, true])(
  "retains explicit deletion while a read is pending (already cached: %s)",
  async (cached) => {
    const { api } = await import("../src/lib/api.ts");
    const pending = Promise.withResolvers<Run>();
    const fetch = vi.spyOn(api, "run").mockReturnValueOnce(pending.promise);
    const { loadRun, upsertRun, removeRuns, useRunsState } = await import(
      "../src/lib/runs-store.ts"
    );
    if (cached) upsertRun(run("r"));
    const request = loadRun("r");
    removeRuns(["r"]);
    pending.resolve(run("r"));
    expect(await request).toBeUndefined();
    expect(useRunsState().runs.has("r")).toBe(false);
    const restored = run("r", "succeeded");
    fetch.mockResolvedValueOnce(restored);
    expect(await loadRun("r")).toBe(restored);
  },
);

it.each([false, true])(
  "ignores an obsolete read error after a live update (deleted: %s)",
  async (deleted) => {
    const { api } = await import("../src/lib/api.ts");
    const pending = Promise.withResolvers<Run>();
    vi.spyOn(api, "run").mockReturnValueOnce(pending.promise);
    const { loadRun, upsertRun, removeRuns } = await import("../src/lib/runs-store.ts");
    const request = loadRun("r");
    const finished = run("r", "succeeded");
    upsertRun(finished);
    if (deleted) removeRuns(["r"]);
    pending.reject(new Error("Synthetic stale read failure"));
    expect(await request).toBe(deleted ? undefined : finished);
  },
);

it("exposes an unsuperseded read failure and permits retry", async () => {
  const { api } = await import("../src/lib/api.ts");
  const restored = run("r");
  vi.spyOn(api, "run")
    .mockRejectedValueOnce(new Error("Synthetic read failure"))
    .mockResolvedValueOnce(restored);
  const { loadRun } = await import("../src/lib/runs-store.ts");
  await expect(loadRun("r")).rejects.toThrow("Synthetic read failure");
  expect(await loadRun("r")).toBe(restored);
});

it("does not repopulate the shared store after a read's consumer aborts", async () => {
  const { api } = await import("../src/lib/api.ts");
  const pending = Promise.withResolvers<Run>();
  const fetch = vi.spyOn(api, "run").mockReturnValueOnce(pending.promise);
  const { loadRun, useRunsState } = await import("../src/lib/runs-store.ts");
  const controller = new AbortController();
  const request = loadRun("r", controller.signal);
  controller.abort();
  pending.resolve(run("r"));
  await expect(request).rejects.toMatchObject({ name: "AbortError" });
  expect(useRunsState().runs.has("r")).toBe(false);
  await expect(loadRun("r", controller.signal)).rejects.toMatchObject({ name: "AbortError" });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("keeps a completed list refresh over an older individual response", async () => {
  const { api } = await import("../src/lib/api.ts");
  const pending = Promise.withResolvers<Run>();
  const finished = run("r", "succeeded");
  vi.spyOn(api, "run").mockReturnValueOnce(pending.promise);
  vi.spyOn(api, "allRuns").mockResolvedValueOnce([finished]);
  const { loadRun, reloadRuns, useRunsState } = await import("../src/lib/runs-store.ts");
  const request = loadRun("r");
  await reloadRuns();
  pending.resolve(run("r"));
  expect(await request).toBe(finished);
  expect(useRunsState().runs.get("r")).toBe(finished);
});

it("keeps a single-Run response received during an older full-list load", async () => {
  const { api } = await import("../src/lib/api.ts");
  const pending = Promise.withResolvers<Run[]>();
  const finished = run("r", "succeeded");
  vi.spyOn(api, "allRuns").mockReturnValueOnce(pending.promise);
  vi.spyOn(api, "run").mockResolvedValueOnce(finished);
  const { loadRun, reloadRuns, useRunsState } = await import("../src/lib/runs-store.ts");
  const list = reloadRuns();
  await loadRun("r");
  pending.resolve([run("r"), run("other")]);
  await list;
  expect(useRunsState().runs.get("r")).toBe(finished);
  expect(useRunsState().runs.has("other")).toBe(true);
});
