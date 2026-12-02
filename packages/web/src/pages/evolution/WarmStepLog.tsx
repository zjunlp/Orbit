import type { WarmLog, WarmStep } from "@zjunlp/orbit/contracts";
import { useId, useLayoutEffect, useRef, useState } from "react";
import { api } from "../../lib/api.ts";
import { canReadMoreLogs } from "../../lib/log.ts";
import { useAsync } from "../../lib/use.ts";

const WINDOW_BYTES = 64 * 1024;

export function warmLogWindowIssue(log: WarmLog): string | null {
  if (
    !log ||
    ![log.offset, log.next, log.size].every((n) => Number.isSafeInteger(n) && n >= 0) ||
    log.offset > log.next ||
    log.next > log.size ||
    typeof log.text !== "string" ||
    typeof log.eof !== "boolean" ||
    typeof log.truncated !== "boolean"
  )
    return "The daemon did not return a valid log window. Update or refresh the daemon before paging through this log.";
  return null;
}

export function WarmStepLog({ runId, step }: { runId: string; step: WarmStep }) {
  const [open, setOpen] = useState(false);
  const [request, setRequest] = useState({ offset: -WINDOW_BYTES, revision: 0 });
  const [paused, setPaused] = useState<WarmLog | null>(null);
  const pre = useRef<HTMLPreElement>(null);
  const positionedWindow = useRef<string | null>(null);
  const regionId = useId();
  const running = step.state === "pending" || step.state === "running";
  const windowKey = `${runId}:${step.requestId}:${open}:${request.offset}:${request.revision}`;
  const log = useAsync(
    async (signal) => {
      if (!open) return null;
      if (paused) return paused;
      const result = await api.warmLog(
        runId,
        step.requestId,
        { offset: request.offset, limit: WINDOW_BYTES },
        signal,
      );
      const problem = warmLogWindowIssue(result);
      if (problem) throw new Error(problem);
      return result;
    },
    [runId, step.requestId, step.state, step.endedAt, open, request, paused],
    {
      poll: open && running && request.offset < 0 && !paused,
      pollMs: 1500,
      resetKey: windowKey,
    },
  );
  const shown = log.error ? null : (paused ?? log.data);
  useLayoutEffect(() => {
    if (!pre.current || !shown || paused) return;
    const element = pre.current;
    if (request.offset < 0) element.scrollTop = element.scrollHeight;
    else if (positionedWindow.current !== windowKey) element.scrollTop = 0;
    positionedWindow.current = windowKey;
    if (request.offset >= 0) return;
    const observer = new ResizeObserver(() => {
      element.scrollTop = element.scrollHeight;
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [shown, paused, request.offset, windowKey]);
  const read = (offset: number) => {
    setPaused(null);
    setRequest((value) => ({ offset, revision: value.revision + 1 }));
  };
  return (
    <div className="warm-step-log">
      <button
        className="btn sm"
        type="button"
        aria-expanded={open}
        aria-controls={regionId}
        onClick={() => setOpen(!open)}
      >
        {open ? "Hide step log" : "Show step log"}
      </button>
      {open && (
        <section id={regionId} aria-label={`Log for ${step.name ?? step.requestId}`}>
          <fieldset className="warm-log-controls" aria-label="Log window">
            <button className="btn sm" type="button" onClick={() => read(0)}>
              Beginning
            </button>
            <button
              className="btn sm"
              type="button"
              disabled={!shown || shown.offset === 0 || log.loading}
              onClick={() => shown && read(Math.max(0, shown.offset - WINDOW_BYTES))}
            >
              Previous
            </button>
            <button
              className="btn sm"
              type="button"
              disabled={!shown || !canReadMoreLogs(shown) || log.loading}
              onClick={() => shown && read(shown.next)}
            >
              Next
            </button>
            <button
              className="btn sm"
              type="button"
              aria-pressed={request.offset < 0 && !paused}
              onClick={() => read(-WINDOW_BYTES)}
            >
              Latest
            </button>
          </fieldset>
          {log.error ? (
            <p className="callout" role="alert">
              {log.error}{" "}
              <button className="btn sm" type="button" onClick={() => read(request.offset)}>
                Retry log
              </button>
            </p>
          ) : shown ? (
            <>
              <p className="warm-log-range">
                Bytes {shown.offset.toLocaleString()}–{shown.next.toLocaleString()} of{" "}
                {shown.size.toLocaleString()}
                {shown.truncated ? " · partial window" : " · full output"}
              </p>
              <pre
                ref={pre}
                // biome-ignore lint/a11y/noNoninteractiveTabindex: Keyboard users need to scroll the bounded log region.
                tabIndex={0}
                role="log"
                aria-live="off"
                aria-label="Step log output"
                onScroll={(event) => {
                  const element = event.currentTarget;
                  if (
                    !paused &&
                    request.offset < 0 &&
                    element.scrollTop + element.clientHeight < element.scrollHeight - 8
                  )
                    setPaused(shown);
                }}
              >
                {shown.text ||
                  (shown.size > 0 && !shown.eof
                    ? "Waiting for complete output…"
                    : "No log output yet.")}
              </pre>
              <p className="muted">
                {paused
                  ? "Reading paused output. Choose Latest to resume following."
                  : request.offset < 0 && running
                    ? "Following latest output while this command runs. Scroll up to pause."
                    : request.offset < 0
                      ? "Latest output. Use Previous or Beginning to read earlier output."
                      : "Reading a fixed window. Choose Latest to follow new output."}
              </p>
            </>
          ) : (
            <p className="muted" role="status">
              Loading log window…
            </p>
          )}
        </section>
      )}
    </div>
  );
}
