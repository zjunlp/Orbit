// Loading one saved output file of a run for a trial view: find it in the run's listing, refuse
// files over the view's preview limit before fetching, then read and parse it.
import { useCallback, useMemo } from "react";
import { type Artifacts, api, fileUrl, type Run, type TrialRef } from "./api.ts";
import { type Async, useAsync } from "./use.ts";

/** A pinned report must never use the current Run session. */
export function useTrialSession(run: Run, trial?: TrialRef) {
  const live = trial?.report === undefined;
  return useAsync((signal) => api.session(run.id, signal), [run.id, run.state], {
    enabled: live,
    resetKey: live ? run.id : null,
  });
}

/** Read a run output file as text; `what` names it in errors ("the trajectory"). */
export async function readRunFile(
  runId: string,
  path: string,
  what: string,
  maxBytes = Number.POSITIVE_INFINITY,
  signal?: AbortSignal,
): Promise<string> {
  const response = await fetch(fileUrl(runId, path), { signal });
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw new Error(`Could not read ${what} (${response.status}).`);
  }
  if (!Number.isFinite(maxBytes) || !response.body) return response.text();

  // The file can grow after listing. Content-Length describes encoded bytes on compressed responses.
  const header = response.headers.get("content-length");
  const expected =
    !response.headers.has("content-encoding") && header !== null ? Number(header) : null;
  const tooLarge = () => new Error(`${capital(what)} exceeds the preview limit.`);
  if (expected !== null && expected > maxBytes) {
    void response.body.cancel().catch(() => {});
    throw tooLarge();
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        void reader.cancel().catch(() => {});
        throw tooLarge();
      }
      text += decoder.decode(value, { stream: true });
    }
    if (expected !== null && bytes < expected) throw new Error(`Incomplete transfer of ${what}.`);
    return text + decoder.decode();
  } finally {
    reader.releaseLock();
  }
}

const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

export interface RunFile<T> {
  /** The run's output listing, for linked files and truncation notes. */
  listing: Async<Artifacts>;
  entry: Artifacts["files"][number] | undefined;
  /** The listing loaded without the file. */
  missing: boolean;
  /** Larger than the preview limit, so not fetched. */
  tooLarge: boolean;
  data: T | undefined;
  /** Why the listing, the file or its parsing failed. */
  error: string | null;
  failedRead: Async<unknown> | null;
  reload: () => void;
}

export function useRunFile<T>(
  run: Run,
  path: string,
  opts: {
    what: string;
    maxBytes: number;
    parse: (text: string) => T;
    load?: (signal: AbortSignal) => Promise<T>;
    loadKey?: string;
    skip?: boolean;
  },
): RunFile<T> {
  const listing = useAsync((signal) => api.artifacts(run.id, signal), [run.id, run.state], {
    resetKey: run.id,
  });
  const entry = useMemo(
    () => listing.data?.files.find((item) => item.path === path),
    [listing.data, path],
  );
  const tooLarge = !!entry && entry.bytes > opts.maxBytes;
  const read = !!entry && !tooLarge && !opts.skip;
  const source = useAsync(
    async (signal) =>
      read
        ? opts.load
          ? await opts.load(signal)
          : opts.parse(await readRunFile(run.id, path, opts.what, opts.maxBytes, signal))
        : undefined,
    [run.id, path, read, entry?.bytes, entry?.mtime, opts.loadKey, opts.skip],
    { resetKey: JSON.stringify([run.id, path, opts.loadKey, opts.skip]) },
  );
  const reload = useCallback(() => {
    listing.reload();
    source.reload();
  }, [listing.reload, source.reload]);
  const failedRead = listing.error ? listing : read && source.error ? source : null;
  return {
    listing,
    reload,
    entry,
    missing: !!listing.data && !entry,
    tooLarge,
    data: read ? source.data : undefined,
    error: failedRead?.error ?? null,
    failedRead,
  };
}
