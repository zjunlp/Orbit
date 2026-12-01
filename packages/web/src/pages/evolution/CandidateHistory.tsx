import type {
  Run,
  WarmBundleExportHistory,
  WarmBundleRecoveryResult,
} from "@zjunlp/orbit/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import { CopyButton, Loading } from "../../components/ui.tsx";
import { api } from "../../lib/api.ts";
import { bytes, dateTime } from "../../lib/format.ts";
import { CandidateReceipt } from "./CandidateExport.tsx";

type Entry = WarmBundleExportHistory["entries"][number];

export function CandidateHistory({ run }: { run: Run }) {
  const [open, setOpen] = useState(false);
  const [entries, setEntries] = useState<Entry[]>([]);
  const [nextBefore, setNextBefore] = useState<number | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [manual, setManual] = useState(false);
  const [requestId, setRequestId] = useState(run.warm?.steps[0]?.requestId ?? "");
  const [out, setOut] = useState("");
  const [checking, setChecking] = useState(false);
  const [recovered, setRecovered] = useState<WarmBundleRecoveryResult | null>(null);
  const [recoveryError, setRecoveryError] = useState<string | null>(null);
  const mounted = useRef(true);
  const busy = useRef(false);
  const historyRequest = useRef(0);
  const panel = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      historyRequest.current++;
    };
  }, []);

  const load = useCallback(
    async (before?: number) => {
      const request = ++historyRequest.current;
      setLoading(true);
      setHistoryError(null);
      try {
        const page = await api.warmBundleExports(run.id, { limit: 50, before });
        if (!mounted.current || request !== historyRequest.current) return;
        setEntries((previous) => {
          const all = before ? [...previous, ...page.entries] : page.entries;
          return [...new Map(all.map((entry) => [entry.seq, entry])).values()].sort(
            (a, b) => b.seq - a.seq,
          );
        });
        setNextBefore(page.nextBefore);
        setLoaded(true);
      } catch (cause) {
        if (mounted.current && request === historyRequest.current)
          setHistoryError((cause as Error).message);
      } finally {
        if (mounted.current && request === historyRequest.current) setLoading(false);
      }
    },
    [run.id],
  );
  useEffect(() => {
    if (open) void load();
  }, [open, load]);
  useEffect(() => {
    const refresh = () => {
      if (open) void load();
    };
    window.addEventListener("orbit-warm-capture", refresh);
    return () => window.removeEventListener("orbit-warm-capture", refresh);
  }, [open, load]);

  const recover = useCallback(
    async (command: string, directory: string, eventSeq?: number) => {
      if (busy.current) return;
      busy.current = true;
      setChecking(true);
      setRecovered(null);
      setRecoveryError(null);
      try {
        const result = await api.recoverWarmBundle(run.id, command, {
          out: directory,
          ...(eventSeq === undefined ? {} : { eventSeq }),
        });
        if (mounted.current) setRecovered(result);
      } catch (cause) {
        if (mounted.current) setRecoveryError((cause as Error).message);
      } finally {
        busy.current = false;
        if (mounted.current) setChecking(false);
      }
    },
    [run.id],
  );
  useEffect(() => {
    const requested = (event: Event) => {
      const detail = (
        event as CustomEvent<{
          runId?: string;
          requestId?: string;
          out?: string;
        }>
      ).detail;
      if (
        detail?.runId !== run.id ||
        typeof detail.requestId !== "string" ||
        typeof detail.out !== "string" ||
        busy.current
      )
        return;
      setOpen(true);
      setManual(true);
      setRequestId(detail.requestId);
      setOut(detail.out);
      void recover(detail.requestId, detail.out);
      requestAnimationFrame(() => panel.current?.scrollIntoView({ block: "start" }));
    };
    window.addEventListener("orbit-warm-recover", requested);
    return () => window.removeEventListener("orbit-warm-recover", requested);
  }, [run.id, recover]);

  return (
    <details
      ref={panel}
      className="card warm-library warm-candidate-history"
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>
        <span>
          <strong>Saved candidates</strong>
          <span className="muted">Browse copies or recover an interrupted save</span>
        </span>
      </summary>
      {open && (
        <div className="card-b">
          <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
            <button className="btn sm" type="button" disabled={loading} onClick={() => void load()}>
              {loading ? "Loading saved candidates…" : "Refresh saved candidates"}
            </button>
            <button
              className="btn sm"
              type="button"
              aria-expanded={manual}
              onClick={() => setManual((value) => !value)}
            >
              Recover by directory
            </button>
          </div>
          {manual && (
            <form
              className="warm-recovery-form"
              onSubmit={(event) => {
                event.preventDefault();
                if (requestId && out.trim()) void recover(requestId, out.trim());
              }}
            >
              <fieldset disabled={checking}>
                <label>
                  Source command
                  <select
                    className="input"
                    aria-label="Saved candidate source command"
                    value={requestId}
                    onChange={(event) => {
                      setRequestId(event.target.value);
                      setRecovered(null);
                      setRecoveryError(null);
                    }}
                  >
                    {!requestId && <option value="">Select a command</option>}
                    {(run.warm?.steps ?? []).map((step) => (
                      <option key={step.requestId} value={step.requestId}>
                        {step.name || step.requestId} · {step.requestId}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  Existing export directory
                  <input
                    className="input mono"
                    aria-label="Existing candidate export directory"
                    required
                    placeholder="/data/candidates/candidate-a"
                    value={out}
                    onChange={(event) => {
                      setOut(event.target.value);
                      setRecovered(null);
                      setRecoveryError(null);
                    }}
                  />
                </label>
                <p className="muted">
                  Enter the directory containing export.json and bundle. This checks the saved copy
                  without copying files or running a command.
                </p>
                <button
                  className="btn"
                  type="submit"
                  disabled={checking || !requestId || !out.trim()}
                >
                  {checking ? "Checking saved copy…" : "Check and recover copy"}
                </button>
              </fieldset>
            </form>
          )}
          {checking && !manual && <p role="status">Checking the saved copy…</p>}
          {recoveryError && (
            <div className="callout" role="alert">
              {recoveryError}
            </div>
          )}
          {recovered && (
            <div className="warm-recovered-candidate">
              <p className="warm-ready" role="status">
                Checked {dateTime(recovered.checkedAt)} ·{" "}
                {recovered.eventSeq === null
                  ? "Recovered from its export receipt"
                  : "Matched the saved capture record"}
              </p>
              <CandidateReceipt result={recovered.receipt} title="Candidate recovered" />
            </div>
          )}
          {historyError && (
            <div className="callout" role="alert">
              Could not load saved candidates: {historyError}. You can still recover a copy by
              directory.
            </div>
          )}
          {!loaded && loading && <Loading what="Reading saved candidate history" />}
          {loaded && entries.length === 0 && (
            <p className="muted">
              No saved capture is recorded yet. If a save was interrupted, use its export directory
              to recover the copy.
            </p>
          )}
          {entries.length > 0 && (
            <ul className="warm-candidate-list">
              {entries.map((entry) => (
                <li key={entry.seq}>
                  {entry.receipt ? (
                    <>
                      <div
                        className="row"
                        style={{ justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}
                      >
                        <strong>Command {entry.receipt.requestId}</strong>
                        <span className="muted">{dateTime(entry.receipt.capturedAt)}</span>
                      </div>
                      <div className="warm-capture-copy">
                        <code>{entry.receipt.directory}</code>
                        <CopyButton text={entry.receipt.directory} label="saved bundle directory" />
                      </div>
                      <span className="muted">
                        {entry.receipt.files} files · {bytes(entry.receipt.bytes)}
                      </span>
                      <details className="warm-candidate-digest">
                        <summary>Captured digest</summary>
                        <code>{entry.receipt.bundleDigest}</code>
                      </details>
                      <button
                        className="btn sm"
                        type="button"
                        disabled={checking}
                        onClick={() => {
                          const receipt = entry.receipt;
                          if (receipt) void recover(receipt.requestId, receipt.out, entry.seq);
                        }}
                      >
                        Check saved candidate
                      </button>
                    </>
                  ) : (
                    <>
                      <strong>Earlier capture · {dateTime(entry.at)}</strong>
                      <p className="muted">{entry.message}</p>
                      <span className="muted">
                        Use the export directory and source command to recover this copy.
                      </span>
                      <button className="btn sm" type="button" onClick={() => setManual(true)}>
                        Recover by directory
                      </button>
                    </>
                  )}
                </li>
              ))}
            </ul>
          )}
          {nextBefore !== null && (
            <button
              className="btn"
              type="button"
              disabled={loading}
              onClick={() => void load(nextBefore)}
            >
              {loading ? "Loading…" : "Load earlier candidates"}
            </button>
          )}
        </div>
      )}
    </details>
  );
}
