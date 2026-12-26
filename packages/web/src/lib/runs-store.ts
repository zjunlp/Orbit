// Live run list: one initial fetch, then server-sent `run` events upsert individual runs.
import { useSyncExternalStore } from "react";
import { api, authState, type Run } from "./api.ts";
import { browserNotify, notifyTransition } from "./browser-notify.ts";

interface State {
  runs: Map<string, Run>;
  loaded: boolean;
  connected: boolean;
  error: string | null;
  refreshing: boolean;
  receivedAt: string | null;
}

let state: State = {
  runs: new Map(),
  loaded: false,
  connected: false,
  error: null,
  refreshing: false,
  receivedAt: null,
};
// Once a list reader has seen a Map it must never change. An unread burst can share one copy.
let shared = false;
function writableRuns() {
  if (!shared) return state.runs;
  shared = false;
  return new Map(state.runs);
}

const listeners = new Set<() => void>();
const runListeners = new Set<() => void>();
let pendingList: ReturnType<typeof setTimeout> | "hidden" | undefined;

function cancelListUpdate() {
  if (pendingList !== "hidden") clearTimeout(pendingList);
  pendingList = undefined;
}

function notifyList() {
  cancelListUpdate();
  for (const l of listeners) l();
}

function notifyRun() {
  for (const l of runListeners) l();
}

function emit(patch: Partial<State>, streamedRun = false) {
  state = { ...state, ...patch };
  // Individual Runs and logs stay current. A hidden table only needs the latest list on return.
  notifyRun();
  if (!streamedRun || !listeners.size) notifyList();
  else
    pendingList ??= setTimeout(() => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden")
        pendingList = "hidden";
      else notifyList();
    }, 16);
}

let started = false;
let source: EventSource | null = null;
let retry: ReturnType<typeof setTimeout> | undefined;
let deadline: ReturnType<typeof setTimeout> | undefined;
// Order reads by request start. A slow response from before a reconnect is not a live update.
let sequence = 0;
let during: { order: number; changes: Map<string, Run | null> } | null = null;
let loading: { task: Promise<void>; controller: AbortController } | null = null;
let reloadAgain = false;
let catchUpOnReturn = false;
const pendingReads = new Set<{ id: string; order: number; changed: boolean }>();

function invalidateReads(id: string, before = Infinity) {
  for (const read of pendingReads) if (read.id === id && read.order < before) read.changed = true;
}

/** Load into the existing store only if no update or deletion superseded this request. */
export async function loadRun(id: string, signal?: AbortSignal): Promise<Run | undefined> {
  signal?.throwIfAborted();
  const read = { id, order: ++sequence, changed: false };
  pendingReads.add(read);
  try {
    const run = await api.run(id, signal);
    signal?.throwIfAborted();
    if (!read.changed) applyRun(run, false, read.order);
    return state.runs.get(id);
  } catch (error) {
    signal?.throwIfAborted();
    if (read.changed) return state.runs.get(id);
    throw error;
  } finally {
    pendingReads.delete(read);
  }
}

function load(): Promise<void> {
  catchUpOnReturn = false;
  if (loading) {
    reloadAgain = true;
    return loading.task;
  }
  const controller = new AbortController();
  const { signal } = controller;
  const task = (async () => {
    do {
      reloadAgain = false;
      await loadAll(signal);
    } while (reloadAgain && !signal.aborted);
  })().finally(() => {
    if (!signal.aborted) loading = null;
  });
  loading = { task, controller };
  return task;
}

async function loadAll(signal: AbortSignal) {
  const changes = new Map<string, Run | null>();
  const order = ++sequence;
  during = { order, changes };
  emit({ refreshing: true });
  const merge = (rows: Run[], partial = false) => {
    const runs = new Map(partial ? state.runs : undefined);
    for (const row of rows) runs.set(row.id, row);
    for (const [id, r] of changes) {
      if (r) runs.set(id, r);
      else runs.delete(id);
    }
    for (const read of pendingReads) {
      // A complete snapshot also confirms deletions missed while disconnected.
      if (read.order < order && (!partial || state.runs.get(read.id) !== runs.get(read.id)))
        read.changed = true;
    }
    return runs;
  };
  let partial: Run[] | undefined;
  let published = 0;
  try {
    const rows = await api.allRuns((page) => {
      // Publish once on cold start. Rebuilding a large table per network page is quadratic.
      if (state.receivedAt || signal.aborted) return;
      partial = page;
      if (!published) {
        published = page.length;
        emit({ runs: merge(page, true) });
      }
    }, signal);
    if (signal.aborted) return;
    emit({
      runs: merge(rows),
      loaded: true,
      refreshing: false,
      receivedAt: new Date().toISOString(),
      error: null,
    });
  } catch (e) {
    if (signal.aborted) return;
    emit({
      ...(partial && partial.length > published ? { runs: merge(partial, true) } : {}),
      loaded: true,
      refreshing: false,
      error: (e as Error).message,
    });
  } finally {
    if (during?.changes === changes) during = null;
  }
}

function connect() {
  clearTimeout(retry);
  clearTimeout(deadline);
  source?.close();
  const es = new EventSource("/api/v1/stream");
  source = es;
  // Subscribe before paginating. A blocked stream must not block the HTTP list indefinitely.
  const loadOffline = () => {
    if (source === es && !state.loaded && !loading) void load();
  };
  deadline = setTimeout(loadOffline, 1000);
  es.addEventListener("open", () => {
    if (source !== es || state.connected) return;
    clearTimeout(deadline);
    // Coalesce hidden reconnects. Keep receiving events, and keep notification counts current.
    if (
      state.loaded &&
      typeof document !== "undefined" &&
      document.visibilityState === "hidden" &&
      !browserNotify.enabled()
    )
      catchUpOnReturn = true;
    else void load();
    emit({ connected: true });
  });
  es.addEventListener("run", (ev) => {
    if (source !== es) return;
    const run = JSON.parse((ev as MessageEvent<string>).data) as Run;
    notifyTransition(state.runs.get(run.id), run, state.runs.values());
    applyRun(run, true);
  });
  es.addEventListener("deleted", (ev) => {
    if (source !== es) return;
    const { ids } = JSON.parse((ev as MessageEvent<string>).data) as { ids: string[] };
    removeRuns(ids);
  });
  es.addEventListener("error", () => {
    if (source !== es) return;
    clearTimeout(deadline);
    loadOffline();
    if (state.connected) emit({ connected: false });
    // The browser retries on its own unless the stream failed outright (e.g. 401): then probe the
    // API (which records 401 in authState) and reconnect by hand.
    if (es.readyState !== EventSource.CLOSED) return;
    retry = setTimeout(() => {
      api.health().then(
        () => {
          if (source === es) connect();
        },
        () => {
          if (source === es && !authState.unauthorized) connect();
        },
      );
    }, 3000);
  });
}

/** Retry the same synchronized list load without creating a second Run cache. */
export function reloadRuns(): Promise<void> {
  return load();
}

export function startRunsStore() {
  if (started) return;
  started = true;
  const visible = () => {
    if (document.visibilityState === "hidden") return;
    if (catchUpOnReturn) void load();
    else if (pendingList !== undefined) notifyList();
  };
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", visible);
  connect();
  return () => {
    if (typeof document !== "undefined") document.removeEventListener("visibilitychange", visible);
    clearTimeout(retry);
    clearTimeout(deadline);
    cancelListUpdate();
    const current = source;
    source = null;
    current?.close();
    loading?.controller.abort();
    loading = null;
    during = null;
    started = false;
    catchUpOnReturn = false;
    if (state.connected || state.refreshing) emit({ connected: false, refreshing: false });
  };
}

export function removeRuns(ids: string[]) {
  const runs = writableRuns();
  for (const id of ids) {
    invalidateReads(id);
    runs.delete(id);
    during?.changes.set(id, null);
  }
  emit({ runs });
}

/** Return the stored snapshot. Late mutation responses never replace a newer Run or a deletion. */
export function upsertRun(run: Run, expected?: Run): Run | undefined {
  const current = state.runs.get(run.id);
  if (expected && current !== expected) return current;
  applyRun(run, false);
  return run;
}

function applyRun(run: Run, streamed: boolean, order = Infinity) {
  invalidateReads(run.id, order);
  if (during && order > during.order) during.changes.set(run.id, run);
  const runs = writableRuns();
  runs.set(run.id, run);
  emit({ runs }, streamed);
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => {
    listeners.delete(l);
    if (!listeners.size) cancelListUpdate();
  };
};
const subscribeRun = (l: () => void) => {
  runListeners.add(l);
  return () => runListeners.delete(l);
};
const snap = () => {
  shared = true;
  return state;
};

export function useRunsState(): State {
  return useSyncExternalStore(subscribe, snap);
}

/** Runs sorted newest first. */
export function useRuns(): Run[] {
  const s = useRunsState();
  return sortedCache(s);
}

let cache: { source: Map<string, Run>; list: Run[] } | undefined;
const descending = (a: string, b: string) => (a === b ? 0 : a < b ? 1 : -1);
function sortedCache(s: State): Run[] {
  if (cache?.source !== s.runs)
    cache = {
      source: s.runs,
      list: [...s.runs.values()].sort(
        (a, b) => descending(a.createdAt, b.createdAt) || descending(a.id, b.id),
      ),
    };
  return cache.list;
}

export function useRun(id: string): Run | undefined {
  return useSyncExternalStore(subscribeRun, () => state.runs.get(id));
}

// Each POST creates a new Run. Keep pending requests visible across tab and route changes.
const resuming = new Set<string>();
export function useResuming(id: string): boolean {
  return useSyncExternalStore(subscribeRun, () => resuming.has(id));
}

export async function resumeRun(id: string): Promise<Run | undefined> {
  if (resuming.has(id)) return;
  resuming.add(id);
  notifyRun();
  try {
    return await api.resume(id);
  } finally {
    resuming.delete(id);
    notifyRun();
  }
}
