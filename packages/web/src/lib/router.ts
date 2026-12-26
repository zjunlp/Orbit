// Minimal history router: all view state lives in the URL (path + query + hash) so every view is
// shareable and survives reloads.
import { useLayoutEffect, useSyncExternalStore } from "react";
import { rememberScroll } from "./scroll.ts";

const listeners = new Set<() => void>();
const notify = () => {
  for (const l of listeners) l();
};
type LeaveGuard = {
  message: string;
  current: URL;
  stays: (current: URL, next: URL) => boolean;
};
const guards = new Set<LeaveGuard>();
// Native fragment navigation adds an entry without going through navigate(). Tag the
// initial entry too, so returning to it is distinct from visiting a new anchor.
function markPosition(fallback: number): number {
  const history = window.history;
  const saved = history?.state?.orbitPosition;
  if (Number.isSafeInteger(saved)) return saved;
  history?.replaceState({ ...history.state, orbitPosition: fallback }, "");
  return fallback;
}

let traversal = 0;
let position = markPosition(0);
// Retain a keyboard return target in memory only, outside the browser's history entries.
let returnLink: { position: number; href: string; top: number } | undefined;
let restoring: string | null = null;
const href = () => location.pathname + location.search + location.hash;

/** Keep edits in the form. Only history positions, never form contents, go into history.state. */
export function useUnsavedChanges(
  message: string | null,
  stays: (current: URL, next: URL) => boolean,
) {
  useLayoutEffect(() => {
    if (!message) return;
    const guard = { message, current: new URL(location.href), stays };
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    guards.add(guard);
    window.addEventListener("beforeunload", warn);
    return () => {
      guards.delete(guard);
      window.removeEventListener("beforeunload", warn);
    };
  }, [message, stays]);
}

function blocked(to: string): URL | null {
  if (!guards.size) return null;
  const next = new URL(to, location.href);
  for (const { message, current, stays } of guards) {
    if (next.href !== current.href && !stays(current, next) && !window.confirm(message))
      return current;
  }
  return null;
}

// The old view is still mounted when the popstate handler runs, so its offsets can be saved here.
window.addEventListener("popstate", () => {
  const target = markPosition(position + 1);
  if (restoring !== null) {
    restoring = null;
    if (position === target) return;
  }
  const stay = blocked(location.href);
  if (stay) {
    // popstate cannot be cancelled. Undo the traversal without adding a history entry.
    if (position !== target) {
      restoring = stay.pathname + stay.search + stay.hash;
      history.go(position - target);
    } else history.replaceState(history.state, "", stay);
    return;
  }
  rememberScroll(target < position && returnLink?.position === target ? returnLink : undefined);
  position = target;
  traversal++;
  notify();
});

/** `decodeURIComponent` that returns the input unchanged for a malformed escape. */
export function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

export function navigate(to: string, opts: { replace?: boolean } = {}) {
  if (restoring !== null || to === href() || blocked(to)) return;
  if (returnLink && position <= returnLink.position) returnLink = undefined;
  rememberScroll();
  if (opts.replace) history.replaceState({ ...history.state, orbitPosition: position }, "", to);
  else {
    history.pushState({ orbitPosition: position + 1 }, "", to);
    position++;
  }
  notify();
}

function subscribe(l: () => void) {
  listeners.add(l);
  return () => listeners.delete(l);
}
const snapshot = () => restoring ?? href();

/** A fresh selection can reuse a previous position but only Back and Forward should restore it. */
export function useHistoryEntry() {
  const scope = useSyncExternalStore(subscribe, () => String(traversal));
  return { position, scope };
}

export interface Location {
  path: string;
  query: URLSearchParams;
  hash: string;
}

export function useLocation(): Location {
  const href = useSyncExternalStore(subscribe, snapshot);
  const u = new URL(href, location.origin);
  return { path: u.pathname, query: u.searchParams, hash: u.hash.slice(1) };
}

/** Update query params in place (null deletes) and keep the path. */
export function setQuery(
  patch: Record<string, string | null>,
  opts: { replace?: boolean; hash?: string } = {},
) {
  const q = new URLSearchParams(location.search);
  for (const [k, v] of Object.entries(patch)) {
    if (v === null || v === "") q.delete(k);
    else q.set(k, v);
  }
  const s = q.toString();
  const hash = opts.hash === undefined ? location.hash : opts.hash ? `#${opts.hash}` : "";
  navigate(`${location.pathname}${s ? `?${s}` : ""}${hash}`, { replace: opts.replace ?? true });
}

export function setHash(hash: string) {
  navigate(`${location.pathname}${location.search}${hash ? `#${hash}` : ""}`, { replace: true });
}

/** Intercepts plain left clicks on internal links. */
export function onLinkClick(e: React.MouseEvent<HTMLAnchorElement | SVGAElement>) {
  const a = e.currentTarget;
  if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey)
    return;
  const url = a instanceof HTMLAnchorElement ? a : new URL(a.href.baseVal, a.baseURI);
  if (a.getAttribute("target") || url.origin !== location.origin || a.hasAttribute("download"))
    return;
  e.preventDefault();
  const source =
    e.detail === 0 && a === document.activeElement && a.hasAttribute("data-return-focus")
      ? { position, href: url.href, top: a.getBoundingClientRect().top }
      : undefined;
  navigate(url.pathname + url.search + url.hash);
  if (source && position === source.position + 1) returnLink = source;
}

/** Preserve saved views when moving or renaming pages. */
export function legacyHref(path: string, query: URLSearchParams, hash = ""): string | null {
  const normalized = path.replace(/\/+$/, "") || "/";
  const q = new URLSearchParams(query);
  let destination = normalized;
  if (normalized === "/methods") {
    destination = "/configurations";
  } else if (normalized === "/bench" && q.get("tab") === "catalog") {
    destination = "/benchmarks";
    q.delete("tab");
    const evidence: Record<string, string> = {
      passed: "calibrated",
      failed: "failed",
      none: "uncalibrated",
      running: "running",
      real: "no-real",
    };
    const cal = q.get("cal");
    if (cal && evidence[cal] && !q.has("ev")) q.set("ev", evidence[cal]);
    q.delete("cal");
  } else if (normalized === "/" && ["q", "state", "flat", "folder", "kind"].some((k) => q.has(k))) {
    destination = "/runs";
  } else if (normalized === "/") {
    destination = "/bench";
  }
  if (destination === path) return null;
  return `${destination}${q.size ? `?${q}` : ""}${hash ? `#${hash}` : ""}`;
}
