import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { visiblePolling } from "./polling.ts";

export function useModalDialog({ preventScroll = false }: FocusOptions = {}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const previous = document.activeElement;
    const element = dialog.current;
    element?.showModal();
    return () => {
      element?.close();
      if (previous instanceof HTMLElement) previous.focus({ preventScroll });
    };
  }, [preventScroll]);
  return dialog;
}

export interface Async<T> {
  data: T | undefined;
  error: string | null;
  loading: boolean;
  reload: () => void;
}

/**
 * Fetch on mount and whenever `deps` change; optionally poll every `pollMs` while `poll` is true.
 * The next poll is scheduled only after the current request settles, so a response slower than
 * the interval is still applied. `resetKey` hides old data immediately on resource changes.
 * Reload, dependency changes and unmount abort the previous request; late responses stay ignored.
 * The loader receives the last successful value for the same resetKey, allowing partial refreshes.
 */
export function useAsync<T>(
  fn: (signal: AbortSignal, previous: T | undefined) => Promise<T>,
  deps: unknown[],
  opts: {
    /** Pause reads and polling without discarding the last result. */
    enabled?: boolean;
    pollMs?: number;
    nextPollMs?: (data: T) => number;
    poll?: boolean;
    resetKey?: unknown;
  } = {},
): Async<T> {
  const enabled = opts.enabled ?? true;
  const [result, setResult] = useState<{ key: unknown; data?: T; error: string | null }>({
    key: opts.resetKey,
    error: null,
  });
  const request = useRef<AbortController | null>(null);
  const [loading, setLoading] = useState(true);
  const [tick, setTick] = useState(0);
  const fnRef = useRef(fn);
  fnRef.current = fn;
  const optsRef = useRef(opts);
  optsRef.current = opts;
  const reload = useCallback(() => {
    request.current?.abort();
    // Disable refresh controls in the same render that triggers the next read.
    setLoading(true);
    setTick((t) => t + 1);
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: caller controls deps
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    const controller = new AbortController();
    request.current = controller;
    const key = opts.resetKey;
    // Schedule from the response that just settled, before React renders the new data.
    // Failed requests still use the normal retry interval.
    let nextPollMs: number | undefined;
    const polling = visiblePolling(reload, () => ({
      poll: optsRef.current.poll,
      pollMs: nextPollMs ?? optsRef.current.pollMs,
    }));
    setLoading(true);
    const load = fnRef.current;
    Promise.resolve()
      .then(() => {
        controller.signal.throwIfAborted();
        return load(controller.signal, Object.is(result.key, key) ? result.data : undefined);
      })
      .then(
        (data) => {
          if (!live || controller.signal.aborted) return;
          nextPollMs = optsRef.current.nextPollMs?.(data);
          setResult({ key, data, error: null });
          setLoading(false);
          polling.settled();
        },
        (e: Error) => {
          if (!live || controller.signal.aborted) return;
          if (e.name !== "AbortError")
            setResult((previous) => ({
              key,
              data: Object.is(previous.key, key) ? previous.data : undefined,
              error: e.message,
            }));
          setLoading(false);
          polling.settled();
        },
      );
    return () => {
      live = false;
      controller.abort();
      polling.dispose();
    };
  }, [...deps, tick, opts.resetKey, enabled]);

  // Polling switched on (or its interval changed) after the last request settled: restart it.
  const first = useRef(true);
  // biome-ignore lint/correctness/useExhaustiveDependencies: only reacts to the poll options
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    if (enabled && opts.poll && opts.pollMs && document.visibilityState !== "hidden") reload();
  }, [opts.poll, opts.pollMs]);

  const current = Object.is(result.key, opts.resetKey);
  return {
    data: current ? result.data : undefined,
    error: current ? result.error : null,
    loading: enabled && (!current || loading),
    reload,
  };
}

const subscribeVisibility = (changed: () => void) => {
  document.addEventListener("visibilitychange", changed);
  return () => document.removeEventListener("visibilitychange", changed);
};
export function usePageVisible(): boolean {
  return useSyncExternalStore(
    subscribeVisibility,
    () => document.visibilityState !== "hidden",
    () => true,
  );
}

/** Optional display preferences must not prevent the current view from updating. */
export function usePreference<T extends string>(key: string, fallback: T, choices: readonly T[]) {
  const [value, setValue] = useState<T>(() => {
    try {
      const saved = localStorage.getItem(key) as T | null;
      if (saved !== null && choices.includes(saved)) return saved;
    } catch {}
    return fallback;
  });
  const update = (next: T) => {
    setValue(next);
    try {
      localStorage.setItem(key, next);
    } catch {}
  };
  return [value, update] as const;
}
