import type { Run } from "@zjunlp/orbit/contracts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("react", () => ({
  useSyncExternalStore: vi.fn((_subscribe: unknown, snapshot: () => unknown) => snapshot()),
}));
vi.mock("../src/lib/browser-notify.ts", () => ({
  notifyTransition: vi.fn(),
  browserNotify: { enabled: vi.fn(() => false) },
}));
class Source extends EventTarget {
  static CLOSED = 2;
  static latest: Source;
  readyState = 1;
  constructor() {
    super();
    Source.latest = this;
  }
  close() {
    this.readyState = Source.CLOSED;
  }
  send(type: string, data: unknown) {
    this.dispatchEvent(new MessageEvent(type, { data: JSON.stringify(data) }));
  }
}
beforeEach(() => vi.resetModules());
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const run = (id: string, state = "running") => ({ id, state, createdAt: id }) as Run;

async function subscribeTo(read: () => unknown, listener: () => void) {
  const { useSyncExternalStore } = await import("react");
  read();
  const subscribe = vi.mocked(useSyncExternalStore).mock.lastCall?.[0];
  if (!subscribe) throw new Error("Missing store subscription");
  return subscribe(listener);
}

it("guards continuation per source Run across remounts and releases it on failure", async () => {
  const { api } = await import("../src/lib/api.ts");
  const { useResuming, resumeRun } = await import("../src/lib/runs-store.ts");
  const pending = Promise.withResolvers<Run>();
  const submit = vi
    .spyOn(api, "resume")
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValue(run("other-session"));
  const read = () => useResuming("source");
  const first = resumeRun("source");
  expect(read()).toBe(true);
  expect(await resumeRun("source")).toBeUndefined();
  expect(submit).toHaveBeenCalledOnce();
  expect(await resumeRun("other")).toMatchObject({ id: "other-session" });
  const listener = vi.fn();
  const unsubscribe = await subscribeTo(read, listener);
  pending.reject(new Error("Response lost"));
  await expect(first).rejects.toThrow("Response lost");
  expect(listener).toHaveBeenCalledOnce();
  expect(read()).toBe(false);
  expect(submit).toHaveBeenCalledTimes(2);
  unsubscribe();
});

it("batches only broad stream notifications and preserves intermediate Run states and mutation guards", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("EventSource", Source);
  const { api } = await import("../src/lib/api.ts");
  const { notifyTransition } = await import("../src/lib/browser-notify.ts");
  const first = run("active");
  vi.spyOn(api, "allRuns").mockResolvedValue([first]);
  const { startRunsStore, useRunsState, useRun, upsertRun } = await import(
    "../src/lib/runs-store.ts"
  );
  const stop = startRunsStore();
  const source = Source.latest;
  source.dispatchEvent(new Event("open"));
  await vi.advanceTimersByTimeAsync(0);
  const list = vi.fn();
  const states: unknown[] = [];
  const unsubscribe = await subscribeTo(useRunsState, list);
  const single = await subscribeTo(
    () => useRun("active"),
    () => states.push(useRun("active")?.state),
  );
  vi.mocked(notifyTransition).mockClear();
  source.send("run", run("active", "starting"));
  source.send("run", run("active", "running"));
  source.send("run", run("active", "succeeded"));
  expect(states).toEqual(["starting", "running", "succeeded"]);
  expect(
    vi.mocked(notifyTransition).mock.calls.map(([before, after]) => [before?.state, after.state]),
  ).toEqual([
    ["running", "starting"],
    ["starting", "running"],
    ["running", "succeeded"],
  ]);
  expect(upsertRun(run("active", "cancelled"), first)?.state).toBe("succeeded");
  expect(list).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(16);
  expect(list).toHaveBeenCalledTimes(1);

  source.send("run", run("later"));
  source.send("deleted", { ids: ["active"] });
  expect(list).toHaveBeenCalledTimes(2);
  expect(useRun("active")).toBeUndefined();
  expect(useRun("later")).toBeDefined();
  source.send("run", run("late"));
  source.dispatchEvent(new Event("error"));
  expect(list).toHaveBeenCalledTimes(3);
  expect(useRunsState().connected).toBe(false);
  await vi.advanceTimersByTimeAsync(50);
  expect(list).toHaveBeenCalledTimes(3);
  source.send("run", run("after"));
  source.send("run", run("different"));
  expect(vi.getTimerCount()).toBe(1);
  unsubscribe();
  expect(vi.getTimerCount()).toBe(0);
  single();
  stop?.();
});

it("holds only broad Run updates until a hidden workspace becomes visible", async () => {
  vi.useFakeTimers();
  const doc = Object.assign(new EventTarget(), { visibilityState: "visible" });
  vi.stubGlobal("document", doc);
  vi.stubGlobal("EventSource", Source);
  const { api } = await import("../src/lib/api.ts");
  const { notifyTransition } = await import("../src/lib/browser-notify.ts");
  const load = vi.spyOn(api, "allRuns").mockResolvedValue([]);
  const { startRunsStore, useRunsState, useRun } = await import("../src/lib/runs-store.ts");
  const stop = startRunsStore();
  const source = Source.latest;
  source.dispatchEvent(new Event("open"));
  await vi.advanceTimersByTimeAsync(0);
  const list = vi.fn();
  const unsubscribe = await subscribeTo(useRunsState, list);
  const states: unknown[] = [];
  const single = await subscribeTo(
    () => useRun("active"),
    () => states.push(useRun("active")?.state),
  );
  vi.mocked(notifyTransition).mockClear();
  source.send("run", run("active", "starting"));
  doc.visibilityState = "hidden";
  doc.dispatchEvent(new Event("visibilitychange"));
  for (const state of ["running", "succeeded"]) {
    await vi.advanceTimersByTimeAsync(1000);
    source.send("run", run("active", state));
  }
  expect(states).toEqual(["starting", "running", "succeeded"]);
  expect(notifyTransition).toHaveBeenCalledTimes(3);
  expect(list).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
  doc.visibilityState = "visible";
  doc.dispatchEvent(new Event("visibilitychange"));
  doc.dispatchEvent(new Event("visibilitychange"));
  expect(list).toHaveBeenCalledOnce();
  expect(load).toHaveBeenCalledOnce();
  expect(useRunsState().runs.get("active")?.state).toBe("succeeded");
  unsubscribe();
  single();
  stop?.();
});

it("cleans up queued work on exit and ignores stale events and reconnect probes after restart", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("EventSource", Source);
  const { api } = await import("../src/lib/api.ts");
  const probe = Promise.withResolvers<{ ok: boolean }>();
  vi.spyOn(api, "health").mockReturnValue(probe.promise);
  vi.spyOn(api, "allRuns").mockResolvedValue([]);
  const { startRunsStore, useRunsState } = await import("../src/lib/runs-store.ts");
  const list = vi.fn();
  const unsubscribe = await subscribeTo(useRunsState, list);
  const stop = startRunsStore();
  const source = Source.latest;
  source.dispatchEvent(new Event("open"));
  await vi.advanceTimersByTimeAsync(0);
  source.close();
  source.dispatchEvent(new Event("error"));
  await vi.advanceTimersByTimeAsync(3000);
  expect(api.health).toHaveBeenCalledTimes(1);
  source.send("run", run("kept"));
  stop?.();
  expect(vi.getTimerCount()).toBe(0);
  const stopAgain = startRunsStore();
  const next = Source.latest;
  list.mockClear();
  source.send("deleted", { ids: ["kept"] });
  source.send("run", run("stale"));
  probe.resolve({ ok: true });
  await vi.advanceTimersByTimeAsync(100);
  expect(Source.latest).toBe(next);
  expect([...useRunsState().runs.keys()]).toEqual(["kept"]);
  expect(list).not.toHaveBeenCalled();
  stopAgain?.();
  expect(next.readyState).toBe(Source.CLOSED);
  expect(vi.getTimerCount()).toBe(0);
  unsubscribe();
});

it("aborts in-flight pagination on exit without overwriting a restarted stream", async () => {
  vi.stubGlobal("EventSource", Source);
  const previous = Promise.withResolvers<Response>();
  const current = Promise.withResolvers<Response>();
  const cursor = { id: "older", createdAt: "older" };
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json({ runs: [run("first")], next: cursor }))
    .mockReturnValueOnce(previous.promise)
    .mockReturnValueOnce(current.promise);
  vi.stubGlobal("fetch", fetch);
  const { startRunsStore, useRunsState, reloadRuns } = await import("../src/lib/runs-store.ts");
  const stop = startRunsStore();
  Source.latest.dispatchEvent(new Event("open"));
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
  const queued = reloadRuns();
  stop?.();
  expect(fetch.mock.calls[1]?.[1]?.signal?.aborted).toBe(true);
  expect(useRunsState()).toMatchObject({ connected: false, refreshing: false });

  const stopAgain = startRunsStore();
  Source.latest.dispatchEvent(new Event("open"));
  Source.latest.send("run", run("live", "succeeded"));
  previous.resolve(Response.json({ runs: [run("stale")], next: cursor }));
  await queued;
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(useRunsState()).toMatchObject({ connected: true, refreshing: true, error: null });
  expect(useRunsState().runs.has("stale")).toBe(false);
  current.resolve(Response.json({ runs: [run("live")], next: null }));
  await vi.waitFor(() => expect(useRunsState().refreshing).toBe(false));
  expect(useRunsState().runs.get("live")?.state).toBe("succeeded");
  expect(fetch).toHaveBeenCalledTimes(3);
  stopAgain?.();
});

it("previews the first page and keeps downloaded history with live changes on a later failure", async () => {
  const { api } = await import("../src/lib/api.ts");
  const second = Promise.withResolvers<Awaited<ReturnType<typeof api.runsPage>>>();
  vi.spyOn(api, "runsPage")
    .mockResolvedValueOnce({
      runs: [run("first"), run("removed")],
      next: { id: "first", createdAt: "first" },
    })
    .mockReturnValueOnce(second.promise)
    .mockRejectedValueOnce(new Error("Missing third page"))
    .mockResolvedValueOnce({ runs: [run("recovered")], next: null });
  const { reloadRuns, upsertRun, removeRuns, useRunsState } = await import(
    "../src/lib/runs-store.ts"
  );
  const load = reloadRuns();
  await vi.waitFor(() => expect(useRunsState().runs.has("first")).toBe(true));
  expect(useRunsState()).toMatchObject({ loaded: false, refreshing: true, receivedAt: null });
  removeRuns(["removed"]);
  upsertRun(run("second", "succeeded"));
  second.resolve({ runs: [run("second"), run("old")], next: { id: "old", createdAt: "old" } });
  await load;
  expect(useRunsState()).toMatchObject({
    loaded: true,
    error: "Missing third page",
    receivedAt: null,
  });
  expect(useRunsState().runs.get("second")?.state).toBe("succeeded");
  expect(useRunsState().runs.has("removed")).toBe(false);
  expect(useRunsState().runs.has("old")).toBe(true);
  await reloadRuns();
  expect([...useRunsState().runs.keys()]).toEqual(["recovered"]);
  expect(useRunsState().receivedAt).toBeTruthy();
});

it("coalesces hidden reconnects while continuing to handle events and notification updates", async () => {
  vi.stubGlobal("EventSource", Source);
  const doc = Object.assign(new EventTarget(), { visibilityState: "visible" });
  vi.stubGlobal("document", doc);
  const { api } = await import("../src/lib/api.ts");
  const { browserNotify, notifyTransition } = await import("../src/lib/browser-notify.ts");
  const load = vi.spyOn(api, "allRuns").mockResolvedValue([run("first")]);
  const { startRunsStore, useRunsState } = await import("../src/lib/runs-store.ts");
  startRunsStore();
  const source = Source.latest;
  const reconnect = () => {
    source.dispatchEvent(new Event("error"));
    source.dispatchEvent(new Event("open"));
  };
  source.dispatchEvent(new Event("open"));
  await vi.waitFor(() => expect(useRunsState().loaded).toBe(true));
  doc.visibilityState = "hidden";
  reconnect();
  source.send("run", run("first", "succeeded"));
  reconnect();
  source.send("deleted", { ids: ["first"] });
  reconnect();
  expect(notifyTransition).toHaveBeenCalled();
  expect(useRunsState().runs.has("first")).toBe(false);
  expect(load).toHaveBeenCalledTimes(1);
  doc.visibilityState = "visible";
  doc.dispatchEvent(new Event("visibilitychange"));
  doc.dispatchEvent(new Event("visibilitychange"));
  await vi.waitFor(() => expect(useRunsState().runs.has("first")).toBe(true));
  expect(load).toHaveBeenCalledTimes(2);
  vi.mocked(browserNotify.enabled).mockReturnValueOnce(true);
  doc.visibilityState = "hidden";
  reconnect();
  expect(load).toHaveBeenCalledTimes(3);
});

it("loads offline if the first stream stalls, then catches up once on connection", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("EventSource", Source);
  const { api } = await import("../src/lib/api.ts");
  const fetch = vi
    .spyOn(api, "allRuns")
    .mockResolvedValueOnce([run("first")])
    .mockResolvedValueOnce([run("missed")]);
  const { startRunsStore, useRunsState } = await import("../src/lib/runs-store.ts");
  startRunsStore();
  expect(fetch).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1000);
  expect(useRunsState().runs.has("first")).toBe(true);
  Source.latest.dispatchEvent(new Event("open"));
  await vi.advanceTimersByTimeAsync(0);
  expect(useRunsState().runs.has("missed")).toBe(true);
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("repairs page one if the first stream opens during offline pagination", async () => {
  vi.stubGlobal("EventSource", Source);
  const { api } = await import("../src/lib/api.ts");
  const cursor = { id: "first", createdAt: "first" };
  const delayed = Promise.withResolvers<Awaited<ReturnType<typeof api.runsPage>>>();
  const page = vi
    .spyOn(api, "runsPage")
    .mockResolvedValueOnce({ runs: [run("first"), run("deleted")], next: cursor })
    .mockReturnValueOnce(delayed.promise)
    .mockResolvedValueOnce({ runs: [run("first", "succeeded"), run("arrived")], next: cursor })
    .mockResolvedValueOnce({ runs: [run("old")], next: null });
  const { startRunsStore, useRunsState } = await import("../src/lib/runs-store.ts");
  startRunsStore();
  const source = Source.latest;
  source.dispatchEvent(new Event("error"));
  await vi.waitFor(() => expect(page).toHaveBeenCalledTimes(2));
  source.dispatchEvent(new Event("open"));
  source.dispatchEvent(new Event("open"));
  expect(page).toHaveBeenCalledTimes(2);
  delayed.resolve({ runs: [run("old")], next: null });
  await vi.waitFor(() => expect(useRunsState().runs.get("first")?.state).toBe("succeeded"));
  expect([...useRunsState().runs.keys()]).toEqual(["first", "arrived", "old"]);
  expect(page).toHaveBeenCalledTimes(4);
});

it("keeps the last successful timestamp and stable list order through a failed refresh", async () => {
  const { api } = await import("../src/lib/api.ts");
  vi.spyOn(api, "allRuns")
    .mockResolvedValueOnce([run("a"), { ...run("b"), createdAt: "a" }])
    .mockRejectedValueOnce(new Error("Synthetic refresh failure"));
  const { reloadRuns, useRuns, useRunsState } = await import("../src/lib/runs-store.ts");
  await reloadRuns();
  const current = useRuns();
  expect(current.map((r) => r.id)).toEqual(["b", "a"]);
  const receivedAt = useRunsState().receivedAt;
  expect(receivedAt).toBeTruthy();
  const pending = reloadRuns();
  expect(useRunsState().refreshing).toBe(true);
  await pending;
  expect(useRuns()).toBe(current);
  expect(useRunsState()).toMatchObject({
    refreshing: false,
    receivedAt,
    error: "Synthetic refresh failure",
  });
});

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

it.each(["before", "after"])(
  "does not resurrect a deletion missed offline when a stale detail returns %s catch-up",
  async (order) => {
    vi.stubGlobal("EventSource", Source);
    const { api } = await import("../src/lib/api.ts");
    const detail = Promise.withResolvers<Run>();
    const fresh = Promise.withResolvers<Run[]>();
    vi.spyOn(api, "run").mockReturnValueOnce(detail.promise);
    vi.spyOn(api, "allRuns").mockResolvedValueOnce([]).mockReturnValueOnce(fresh.promise);
    const { startRunsStore, useRunsState, loadRun } = await import("../src/lib/runs-store.ts");
    const stop = startRunsStore();
    const source = Source.latest;
    source.dispatchEvent(new Event("open"));
    await vi.waitFor(() => expect(useRunsState().loaded).toBe(true));
    source.dispatchEvent(new Event("error"));
    const read = loadRun("deleted-in-another-tab");
    source.dispatchEvent(new Event("open"));
    expect(api.allRuns).toHaveBeenCalledTimes(2);
    const finish = async () => {
      detail.resolve(run("deleted-in-another-tab"));
      await read;
    };
    if (order === "before") await finish();
    fresh.resolve([run("kept")]);
    await vi.waitFor(() => expect(useRunsState().refreshing).toBe(false));
    if (order === "after") await finish();
    expect([...useRunsState().runs.keys()]).toEqual(["kept"]);
    stop?.();
  },
);

it("does not discard a newer detail when an older list or detail arrives first", async () => {
  const { api } = await import("../src/lib/api.ts");
  const old = Promise.withResolvers<Run>();
  const fresh = Promise.withResolvers<Run>();
  vi.spyOn(api, "run").mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise);
  vi.spyOn(api, "allRuns").mockResolvedValueOnce([run("r")]);
  const { loadRun, reloadRuns, useRun } = await import("../src/lib/runs-store.ts");
  const list = reloadRuns();
  const first = loadRun("r");
  const second = loadRun("r");
  await list;
  old.resolve(run("r", "starting"));
  await first;
  const finished = run("r", "succeeded");
  fresh.resolve(finished);
  expect(await second).toBe(finished);
  expect(useRun("r")).toBe(finished);
});

it("shares one list copy per unread burst and never mutates earlier snapshots", async () => {
  vi.stubGlobal("EventSource", Source);
  const { api } = await import("../src/lib/api.ts");
  const rows = Array.from({ length: 2001 }, (_, i) => run(`queued-${i}`, "queued"));
  vi.spyOn(api, "allRuns").mockResolvedValueOnce(rows);
  const { startRunsStore, useRunsState, useRun } = await import("../src/lib/runs-store.ts");
  const stop = startRunsStore();
  const source = Source.latest;
  source.dispatchEvent(new Event("open"));
  await vi.waitFor(() => expect(useRunsState().loaded).toBe(true));
  const initial = useRunsState().runs;
  const iterate = vi.spyOn(Map.prototype, Symbol.iterator);
  for (let i = 0; i < 100; i++) source.send("run", run(`queued-${i}`));
  const updated = useRunsState().runs;
  source.send("run", run("queued-0", "succeeded"));
  source.send("deleted", { ids: ["queued-1"] });
  const copies = iterate.mock.contexts.filter((m) => m instanceof Map && m.has("queued-0")).length;
  iterate.mockRestore();
  expect(initial.get("queued-0")?.state).toBe("queued");
  expect(updated.get("queued-0")?.state).toBe("running");
  expect(updated.get("queued-1")?.state).toBe("running");
  expect(useRun("queued-0")?.state).toBe("succeeded");
  expect(useRun("queued-1")).toBeUndefined();
  expect(useRun("queued-99")?.state).toBe("running");
  expect(copies).toBeLessThanOrEqual(3);
  stop?.();
});
