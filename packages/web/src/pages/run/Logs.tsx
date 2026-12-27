import { useVirtualizer } from "@tanstack/react-virtual";
import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  IconAlert,
  IconArrowDown,
  IconChevronDown,
  IconDownload,
  IconFilter,
  IconSearch,
  IconWrap,
} from "../../components/icons.tsx";
import { Empty, Kbd, Link, Loading } from "../../components/ui.tsx";
import { api, logUrl, type Run } from "../../lib/api.ts";
import { bytes, isActive } from "../../lib/format.ts";
import { useHotkeys } from "../../lib/hotkeys.ts";
import {
  advanceLog,
  ansiSpans,
  canReadMoreLogs,
  expandLog,
  initialLog,
  type LogLine,
  logReadLimit,
  toLines,
} from "../../lib/log.ts";
import { setHash, setQuery, useLocation } from "../../lib/router.ts";
import { usePageVisible } from "../../lib/use.ts";

const MAX_MARKS_PER_LINE = 32;

function useLog(run: Run, history: boolean) {
  const visible = usePageVisible();
  const [st, setSt] = useState(() => initialLog(!history));
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const cursor = useRef(st);
  const request = useRef<AbortController | null>(null);
  const active = isActive(run.state);
  // A search made before the first response still needs the tail's end cursor.
  const historyReady = history && (st.loaded || !st.tail);

  const pull = useCallback(async () => {
    if (request.current) return;
    const controller = new AbortController();
    const { signal } = controller;
    request.current = controller;
    setLoading(true);
    try {
      if (historyReady) cursor.current = expandLog(cursor.current);
      else if (cursor.current.catchUp) {
        cursor.current = cursor.current.catchUp;
        setError(null);
        if (cursor.current.eof) return;
      }
      for (let i = 0; i < 64 && document.visibilityState !== "hidden"; i++) {
        const s = cursor.current;
        const c = await api.logs(run.id, s.next, logReadLimit(s), s.revision, signal);
        if (signal.aborted) return;
        const next = advanceLog(s, c);
        cursor.current = next;
        setError(null);
        // A retry resumes at the failed chunk. Partial history never replaces newer lines.
        if (!next.catchUp && next !== s) setSt(next);
        if (next.loaded && !canReadMoreLogs(c)) break;
      }
    } catch (e) {
      if (!signal.aborted) setError((e as Error).message);
    } finally {
      if (request.current === controller) {
        request.current = null;
        setLoading(false);
      }
    }
  }, [run.id, historyReady]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: final sync/cleanup transitions need a fresh read
  useEffect(() => {
    if (visible) void pull();
    return () => {
      request.current?.abort();
      request.current = null;
    };
  }, [pull, run.state, run.cleanup, run.recordSync, visible]);
  const expanding = history && st.tail;
  useEffect(() => {
    if ((!active && st.eof && !error && !expanding) || !visible) return;
    const timer = setInterval(() => void pull(), 1000);
    return () => clearInterval(timer);
  }, [active, st.eof, error, expanding, pull, visible]);

  const lines = useMemo(
    () =>
      st.partial
        ? st.lines.concat(
            toLines(st.partial, st.nextN).map((line) => ({ ...line, clipped: st.partialClipped })),
          )
        : st.lines,
    [st.lines, st.partial, st.partialClipped, st.nextN],
  );
  return { ...st, lines, error, expanding, loading, retry: pull };
}

/** True when `re` matches a non-empty part of `text` (an empty match highlights nothing). */
function hasMatch(re: RegExp, text: string): boolean {
  re.lastIndex = 0;
  for (const m of text.matchAll(re)) if (m[0] !== "") return true;
  return false;
}

function parseHash(h: string): [number, number] | null {
  const m = /^L(\d+)(?:-L?(\d+))?$/.exec(h);
  if (!m) return null;
  const a = Number(m[1]);
  const b = Number(m[2] ?? m[1]);
  return [Math.min(a, b), Math.max(a, b)];
}

export function LogsTab({ run }: { run: Run }) {
  const loc = useLocation();
  const range = useMemo(() => parseHash(loc.hash), [loc.hash]);
  const linked = !!range || loc.query.get("err") === "1";
  const [history, setHistory] = useState<"explicit" | "search" | null>(linked ? "explicit" : null);
  const log = useLog(run, history !== null);
  const pendingJump = useRef<"error" | "match" | null>(null);
  useEffect(() => {
    if (linked && log.tail) setHistory("explicit");
  }, [linked, log.tail]);
  const [q, setQ] = useState("");
  const [regex, setRegex] = useState(false);
  const [caseSens, setCaseSens] = useState(false);
  const [filter, setFilter] = useState(false);
  const [hideSys, setHideSys] = useState(false);
  const [wrap, setWrap] = useState(false);
  const running = isActive(run.state) || run.cleanup === "pending" || run.recordSync === "pending";
  const downloadLabel =
    run.remote && run.recordSync !== "complete" ? "Download collected log" : "Download full log";
  const [follow, setFollow] = useState(running);
  const [matchLine, setMatchLine] = useState(0);
  const [seen, setSeen] = useState(0);
  const scroller = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const regexError = useId();
  const first = log.lines[0]?.n;
  const last = log.lines.at(-1)?.n;
  const outside =
    !log.tail && range && (range[1] <= log.dropped || (log.eof && range[0] > (last ?? 0)));
  const jumpedErr = useRef(false);
  const jumpedHash = useRef("");

  const re = useMemo(() => {
    if (!q) return null;
    try {
      return new RegExp(
        regex ? q : q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
        caseSens ? "g" : "gi",
      );
    } catch {
      return null;
    }
  }, [q, regex, caseSens]);
  const badRegex = Boolean(q) && !re;
  const canFilter = Boolean(re) && log.loaded && !log.tail;
  const filtering = filter && canFilter;

  const visible = useMemo(
    () => (hideSys ? log.lines.filter((l) => l.kind !== "sys") : log.lines),
    [hideSys, log.lines],
  );

  // Within one source, only scan new complete lines and the changing partial line.
  const searched = useRef<{
    re: RegExp;
    resets: number;
    hideSys: boolean;
    upTo: number;
    out: number[];
  } | null>(null);
  const matchLines = useMemo(() => {
    if (!re || log.tail) return [];
    const c = searched.current;
    const first = log.lines[0]?.n ?? 0;
    const sameSource = c?.re === re && c.resets === log.resets && c.hideSys === hideSys;
    const prev = sameSource ? c.out.filter((n) => n >= first && n <= c.upTo) : [];
    const from = sameSource ? c.upTo : 0;
    const out = prev;
    for (const l of visible) if (l.n > from && hasMatch(re, l.plain)) out.push(l.n);
    searched.current = {
      re,
      resets: log.resets,
      hideSys,
      upTo: log.nextN - 1,
      out: out.filter((n) => n < log.nextN),
    };
    return out;
  }, [log.lines, log.nextN, log.resets, log.tail, re, visible, hideSys]);

  // Evicting earlier matches changes the ordinal, not the selected source line.
  const selectedMatch = useMemo(
    () => (matchLine ? Math.max(0, matchLines.indexOf(matchLine)) : 0),
    [matchLines, matchLine],
  );

  const shown = useMemo(() => {
    if (!filtering) return visible;
    const set = new Set(matchLines);
    return visible.filter((l) => set.has(l.n));
  }, [visible, filtering, matchLines]);

  const errLines = useMemo(
    () => log.lines.filter((l) => l.kind === "err").map((l) => l.n),
    [log.lines],
  );

  const v = useVirtualizer({
    count: shown.length,
    // When older lines leave the buffer, keep the reader on the same source line.
    getItemKey: useCallback(
      (index: number) => (shown[index] as LogLine).n - log.prepended,
      [shown, log.prepended],
    ),
    anchorTo: follow ? "start" : "end",
    getScrollElement: () => scroller.current,
    estimateSize: () => 20,
    overscan: 30,
  });
  useEffect(() => {
    // Wrapped lines have measured heights. Their source numbers keep increasing.
    if (log.dropped || log.prepended)
      for (const key of v.itemSizeCache.keys())
        if (typeof key === "number" && key <= log.dropped - log.prepended)
          v.itemSizeCache.delete(key);
  }, [log.dropped, log.prepended, v]);
  useEffect(() => {
    if (!wrap) v.measure();
  }, [v, wrap]);

  const indexOfLine = useCallback(
    (n: number) => {
      // shown is sorted by n; binary search
      let lo = 0;
      let hi = shown.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const x = (shown[mid] as LogLine).n;
        if (x === n) return mid;
        if (x < n) lo = mid + 1;
        else hi = mid - 1;
      }
      return Math.min(lo, shown.length - 1);
    },
    [shown],
  );

  const [reveal, setReveal] = useState<number | null>(null);
  const scrollToLine = useCallback(
    (n: number, target: "line" | "match" = "line") => {
      setFollow(false);
      scroller.current?.scrollIntoView({ block: "nearest" });
      v.scrollToIndex(indexOfLine(n), { align: "center" });
      setReveal(target === "match" ? n : null);
      if (target === "line") scroller.current?.scrollTo({ left: 0 });
    },
    [v, indexOfLine],
  );

  // Follow: stick to the bottom as lines arrive.
  const openedTail = useRef(false);
  useEffect(() => {
    if (shown.length && (follow || (log.tail && !openedTail.current))) {
      openedTail.current = true;
      v.scrollToIndex(shown.length - 1, { align: "end" });
      setSeen((shown.at(-1)?.n ?? 0) - log.prepended);
    }
  }, [follow, shown, v, log.tail, log.prepended]);

  useEffect(() => {
    if (log.resets === 0) return;
    setMatchLine(0);
    setSeen(0);
    pendingJump.current = null;
    jumpedHash.current = location.hash.slice(1);
    jumpedErr.current = true;
    setQuery({ err: null }, { hash: "" });
  }, [log.resets]);

  // Deep links: #L10-L20 and ?err=1 (from Overview).
  useEffect(() => {
    if (!range) {
      jumpedHash.current = "";
      return;
    }
    if (log.tail || jumpedHash.current === loc.hash || first === undefined || last === undefined)
      return;
    if (first > range[1] || last < range[0]) return;
    jumpedHash.current = loc.hash;
    scrollToLine(Math.max(range[0], first));
  }, [first, last, loc.hash, range, scrollToLine, log.tail]);
  useEffect(() => {
    if (log.tail || jumpedErr.current || !log.eof) return;
    if (new URLSearchParams(location.search).get("err") === "1") {
      jumpedErr.current = true;
      // Drop the one-shot flag so it doesn't stick to later tab switches.
      setQuery({ err: null }, { hash: errLines[0] ? `L${errLines[0]}` : undefined });
      if (errLines[0]) {
        jumpedHash.current = `L${errLines[0]}`;
        scrollToLine(errLines[0]);
      }
    }
  }, [log.eof, log.tail, errLines, scrollToLine]);

  useEffect(() => {
    if (log.tail || !log.loaded || !pendingJump.current || (wrap && v.isScrolling)) return;
    const error = pendingJump.current === "error";
    pendingJump.current = null;
    const line = error ? errLines[0] : matchLines[0];
    if (!line) return;
    if (error) {
      jumpedHash.current = `L${line}`;
      setHash(jumpedHash.current);
    }
    scrollToLine(line, error ? "line" : "match");
  }, [errLines, log.loaded, log.tail, matchLines, scrollToLine, wrap, v.isScrolling]);

  const gotoMatch = (i: number) => {
    if (log.tail && re) {
      pendingJump.current = "match";
      return;
    }
    if (!matchLines.length) return;
    const k = (i + matchLines.length) % matchLines.length;
    const line = matchLines[k] as number;
    setMatchLine(line);
    scrollToLine(line, "match");
  };
  const jumpError = () => {
    if (log.tail) {
      pendingJump.current = "error";
      setHistory("explicit");
      return;
    }
    if (!errLines.length) return;
    const after = errLines.find((n) => !range || n > range[0]) ?? (errLines[0] as number);
    const hash = `L${after}`;
    if (filtering && shown[indexOfLine(after)]?.n !== after) {
      // Let the line-link effect scroll once the error is visible.
      jumpedHash.current = "";
      setFilter(false);
    } else {
      jumpedHash.current = hash;
      scrollToLine(after);
    }
    setHash(hash);
  };

  useHotkeys({
    "/": () => searchRef.current?.focus(),
    "mod+f": () => searchRef.current?.focus(),
    n: () => gotoMatch(selectedMatch + 1),
    "shift+N": () => gotoMatch(selectedMatch - 1),
    e: jumpError,
    f: () => setFollow((f) => !f),
    w: () => setWrap((w) => !w),
  });

  const onScroll = () => {
    const el = scroller.current;
    if (!el) return;
    const atBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 30;
    if (atBottom !== follow) setFollow(atBottom);
    if (atBottom) setSeen((shown.at(-1)?.n ?? 0) - log.prepended);
    else if (log.tail && el.scrollTop <= 20) setHistory("explicit");
  };

  const onLineClick = (n: number, e: React.MouseEvent) => {
    if (e.shiftKey && range)
      jumpedHash.current = `L${Math.min(range[0], n)}-L${Math.max(range[1], n)}`;
    else if (range && range[0] === n && range[1] === n) jumpedHash.current = "";
    else jumpedHash.current = `L${n}`;
    setHash(jumpedHash.current);
  };

  // Only live output counts as "new"; a finished log loads all at once.
  const newLines = useMemo(
    () =>
      follow || !running
        ? 0
        : shown.reduce((count, line) => count + Number(line.n > seen + log.prepended), 0),
    [follow, running, shown, seen, log.prepended],
  );
  const curLine = matchLines[selectedMatch];
  // The virtualizer may mount the match several renders after a jump and remeasure wrapped lines.
  useLayoutEffect(() => {
    if (!reveal || (wrap && v.isScrolling)) return;
    if (reveal === curLine) {
      const mark = scroller.current?.querySelector("mark.cur");
      if (!mark) return;
      mark.scrollIntoView({ block: "nearest", inline: "center" });
    }
    setReveal(null);
  });

  return (
    <div className="run-logs">
      <div className="toolbar">
        <div className="search" style={{ width: 320 }}>
          <IconSearch size={14} />
          <input
            ref={searchRef}
            className="input mono"
            aria-label="Search logs"
            aria-invalid={badRegex}
            aria-describedby={badRegex ? regexError : undefined}
            style={{
              paddingRight: badRegex ? 104 : 70,
              borderColor: badRegex ? "var(--st-failed)" : undefined,
            }}
            placeholder={regex ? "regex…" : "Search logs…"}
            value={q}
            onChange={(e) => {
              setQ(e.target.value);
              setMatchLine(0);
              if (pendingJump.current === "match") pendingJump.current = null;
              if (log.tail && history !== "explicit") setHistory(e.target.value ? "search" : null);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter")
                gotoMatch(
                  e.shiftKey
                    ? selectedMatch - 1
                    : selectedMatch + (matchLines[selectedMatch] === undefined ? 0 : 1),
                );
              if (e.key === "Escape") e.currentTarget.blur();
            }}
          />
          <span className="faint mono" style={{ position: "absolute", right: 8, fontSize: 11 }}>
            {q ? (
              badRegex ? (
                <span id={regexError} role="status">
                  Invalid regex
                </span>
              ) : !log.loaded || log.tail ? (
                "…"
              ) : (
                `${matchLines.length ? selectedMatch + 1 : 0}/${matchLines.length}`
              )
            ) : (
              <Kbd>/</Kbd>
            )}
          </span>
        </div>
        <div className="seg">
          <button
            type="button"
            className={regex ? "on" : ""}
            aria-label="Regular expression"
            aria-pressed={regex}
            onClick={() => setRegex(!regex)}
            title="Regular expression"
          >
            .*
          </button>
          <button
            type="button"
            className={caseSens ? "on" : ""}
            aria-label="Match case"
            aria-pressed={caseSens}
            onClick={() => setCaseSens(!caseSens)}
            title="Match case"
          >
            Aa
          </button>
        </div>
        <button
          type="button"
          className="btn sm icon"
          onClick={() => gotoMatch(selectedMatch - 1)}
          title="Previous match (N)"
          disabled={!matchLines.length}
        >
          <IconChevronDown size={14} style={{ transform: "rotate(180deg)" }} />
        </button>
        <button
          type="button"
          className="btn sm icon"
          onClick={() => gotoMatch(selectedMatch + 1)}
          title="Next match (n)"
          disabled={!matchLines.length}
        >
          <IconChevronDown size={14} />
        </button>
        <button
          type="button"
          className={`btn sm${filtering ? " on" : ""}`}
          aria-pressed={filtering}
          onClick={() => setFilter(!filter)}
          title="Show only matching lines"
          disabled={!canFilter}
        >
          <IconFilter size={13} /> Only matches
        </button>
        <div className="spacer" />
        <button
          type="button"
          className="btn sm"
          onClick={jumpError}
          disabled={!log.tail && !errLines.length}
          title="Jump to next error-looking line (e)"
        >
          <IconAlert
            size={13}
            style={{ color: errLines.length ? "var(--st-failed)" : undefined }}
          />
          {log.tail
            ? "Find errors"
            : errLines.length
              ? `${errLines.length} error lines`
              : "No errors"}
        </button>
        <button
          type="button"
          className={`btn sm${hideSys ? "" : " on"}`}
          aria-pressed={!hideSys}
          onClick={() => setHideSys(!hideSys)}
          title="Show Orbit's own [orbit] lines alongside the program output"
        >
          Orbit lines
        </button>
        <button
          type="button"
          className={`btn sm icon${wrap ? " on" : ""}`}
          aria-pressed={wrap}
          onClick={() => setWrap(!wrap)}
          title="Wrap lines (w)"
        >
          <IconWrap size={14} />
        </button>
        <button
          type="button"
          className={`btn sm${follow ? " on" : ""}`}
          aria-pressed={follow}
          onClick={() => setFollow(!follow)}
          title="Follow output (f)"
        >
          <IconArrowDown size={13} /> Follow
        </button>
        <a
          className="btn sm icon"
          href={logUrl(run.id, true)}
          download={`${run.id}.log`}
          title={downloadLabel}
        >
          <IconDownload size={14} />
        </a>
      </div>
      {log.loaded && log.tail ? (
        <div className="callout" role="status" style={{ flexWrap: "wrap", borderRadius: 0 }}>
          <span className="grow">
            Latest output only.{" "}
            {log.expanding
              ? log.error
                ? "Earlier lines unavailable."
                : "Loading earlier lines…"
              : "Scroll to the top or search to load earlier lines and line numbers."}
          </span>
          {log.expanding ? (
            <button
              type="button"
              className="btn sm"
              onClick={() => {
                pendingJump.current = null;
                setQ("");
                setHistory(null);
                if (linked) setQuery({ err: null }, { hash: "" });
              }}
            >
              {q ? "Stop loading and clear search" : "Stop loading earlier lines"}
            </button>
          ) : (
            <button type="button" className="btn sm" onClick={() => setHistory("explicit")}>
              Load earlier lines
            </button>
          )}
        </div>
      ) : (
        (log.start > 0 || log.dropped > 0 || log.clipped) && (
          <div
            className="callout"
            role="status"
            style={
              {
                display: "block",
                borderRadius: 0,
                "--c": "var(--st-cancelled)",
              } as React.CSSProperties
            }
          >
            <div>Limited log preview. Search covers retained text only.</div>
            {log.start > 0 && (
              <div>The beginning was skipped; line numbers are relative to this window.</div>
            )}
            {log.dropped > 0 && (
              <div>{log.dropped.toLocaleString()} older lines were removed from this view.</div>
            )}
            {log.clipped && <div>Lines marked … show their ending; the beginning was omitted.</div>}
            <a href={logUrl(run.id, true)} download={`${run.id}.log`}>
              {downloadLabel}
            </a>
            .
          </div>
        )
      )}
      {outside && (
        <div className="callout" role="status">
          The selected line is outside the retained log.
        </div>
      )}
      {log.resets > 0 && (
        <div className="callout" role="status">
          Log was replaced or shortened. Showing the current version; previous line selection was
          cleared.
        </div>
      )}
      {log.loaded && log.error && (
        <div className="callout" role="status">
          Log refresh failed: {log.error}. Retrying automatically while this tab is visible.
          <button
            type="button"
            className="btn sm"
            disabled={log.loading}
            aria-busy={log.loading}
            onClick={() => void log.retry()}
          >
            {log.loading ? "Retrying…" : "Retry now"}
          </button>
        </div>
      )}
      {!log.loaded && log.error ? (
        <Empty title="Could not load logs">
          <p role="alert">{log.error}</p>
          <button
            type="button"
            className="btn sm"
            disabled={log.loading}
            aria-busy={log.loading}
            onClick={() => void log.retry()}
          >
            {log.loading ? "Retrying…" : "Retry"}
          </button>
        </Empty>
      ) : !log.loaded ? (
        <Loading what="Loading logs" />
      ) : log.lines.length === 0 ? (
        <EmptyLog run={run} running={running} />
      ) : (
        <div ref={scroller} className={`logview${wrap ? " wrap" : ""}`} onScroll={onScroll}>
          <div
            style={{
              height: v.getTotalSize(),
              position: "relative",
              minWidth: "100%",
              width: wrap ? "100%" : "max-content",
            }}
          >
            {v.getVirtualItems().map((item) => {
              const l = shown[item.index] as LogLine;
              const hl = !log.tail && range && l.n >= range[0] && l.n <= range[1];
              return (
                <div
                  key={item.key}
                  data-index={item.index}
                  ref={wrap ? v.measureElement : undefined}
                  className={`logline ${l.kind}${hl ? " hl" : ""}`}
                  style={{
                    position: "absolute",
                    top: 0,
                    left: 0,
                    right: 0,
                    transform: `translateY(${item.start}px)`,
                  }}
                >
                  {!log.tail && (
                    <span className="ln" onClick={(e) => onLineClick(l.n, e)}>
                      {l.n}
                    </span>
                  )}
                  <span className="tx">
                    {l.clipped && (
                      <span className="faint" title="Beginning of line omitted from this preview">
                        …{" "}
                      </span>
                    )}
                    <LineText line={l} re={re} current={l.n === curLine} />
                  </span>
                </div>
              );
            })}
          </div>
          {newLines > 0 && (
            <div className="follow-pill">
              <button type="button" className="btn primary sm" onClick={() => setFollow(true)}>
                <IconArrowDown size={13} /> {newLines} new lines
              </button>
            </div>
          )}
        </div>
      )}
      <div
        className="toolbar faint"
        style={{
          borderTop: "1px solid var(--border)",
          borderBottom: 0,
          padding: "4px 16px",
          fontSize: 11,
        }}
      >
        {log.loaded && (
          <span className="num">
            {log.lines.length.toLocaleString()} lines · {bytes(log.size)}
          </span>
        )}
        {filtering && <span>· showing {shown.length.toLocaleString()} matching</span>}
        <div className="spacer" />
        {log.error ? (
          <span>{log.loaded ? "Last loaded output" : "Log unavailable"}</span>
        ) : !log.loaded ? null : run.state === "queued" ? (
          <span>{run.stopRequested === "cancel" ? "cancelling" : "queued"}</span>
        ) : running ? (
          <span className="row" style={{ gap: 6 }}>
            <span
              className="dot pulse"
              style={{ "--c": "var(--st-running)" } as React.CSSProperties}
            />{" "}
            live
          </span>
        ) : log.eof ? (
          <span>complete</span>
        ) : (
          <span>collecting…</span>
        )}
        {log.loaded && (
          <span>
            {log.tail
              ? "Load up to 48 MiB for line links"
              : "click a line number to link it · shift-click for a range"}{" "}
            · <Kbd>n</Kbd> <Kbd>N</Kbd> <Kbd>e</Kbd> <Kbd>f</Kbd>
          </span>
        )}
      </div>
    </div>
  );
}

function EmptyLog({ run, running }: { run: Run; running: boolean }) {
  if (isActive(run.state) && run.stopRequested === "cancel")
    return <Empty title="Cancellation requested">Waiting for confirmation.</Empty>;
  if (run.state === "queued") {
    if (run.placement?.mode === "manual")
      return (
        <Empty title="Waiting for manual assignment">
          <Link href={`/resources?queue=${encodeURIComponent(run.id)}`}>Assign resources →</Link>
        </Empty>
      );
    return <Empty title="Waiting to start">{run.reason}</Empty>;
  }
  return running ? (
    <Empty title="No output yet">Lines appear here as the container writes them.</Empty>
  ) : (
    <Empty title="No output" />
  );
}

const LineText = memo(function LineText({
  line,
  re,
  current,
}: {
  line: LogLine;
  re: RegExp | null;
  current: boolean;
}) {
  if (re) {
    const parts: React.ReactNode[] = [];
    let last = 0;
    let k = 0;
    for (const m of line.plain.matchAll(re)) {
      if (m[0] === "") continue;
      if (k === MAX_MARKS_PER_LINE)
        return (
          <span
            title={`Only the first ${MAX_MARKS_PER_LINE} matches on this line are highlighted.`}
          >
            {parts}
            {line.plain.slice(last)}
          </span>
        );
      const i = m.index ?? 0;
      parts.push(line.plain.slice(last, i));
      parts.push(
        <mark key={k} className={current && k === 0 ? "cur" : ""}>
          {m[0]}
        </mark>,
      );
      k++;
      last = i + m[0].length;
    }
    if (k)
      return (
        <>
          {parts}
          {line.plain.slice(last)}
        </>
      );
  }
  if (!line.raw.includes("\x1b")) return <>{line.raw || " "}</>;
  const spans = ansiSpans(line.raw);
  if (!spans)
    return <span title="Frequent color changes. Showing plain text.">{line.plain || " "}</span>;
  return (
    <>
      {spans.map((s, i) => (
        <span
          key={String(i)}
          style={{
            color: s.fg,
            background: s.bg,
            fontWeight: s.bold ? 600 : undefined,
            opacity: s.dim ? 0.6 : undefined,
            fontStyle: s.italic ? "italic" : undefined,
            textDecoration: s.underline ? "underline" : undefined,
          }}
        >
          {s.text}
        </span>
      ))}
    </>
  );
});
