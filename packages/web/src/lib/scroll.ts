import { useEffect, useRef } from "react";
import { beginCompletionFocus, type CompletionFocus } from "./completion-focus.ts";

const storageKey = (id: string) => `orbit.scroll:${id}`;
const offset = (id: string) => (id.startsWith("horizontal:") ? "scrollLeft" : "scrollTop");
type ReturnLink = { href: string; top: number };
let returning: { link: ReturnLink; focus: CompletionFocus } | undefined;

function restoreLink(container: HTMLElement) {
  if (!returning) return;
  const { link, focus } = returning;
  returning = undefined;
  if (document.activeElement !== document.body) return focus.cancel();
  const links = container.querySelectorAll<HTMLAnchorElement>("a[data-return-focus]");
  const target = Array.from(links).find((a) => a.href === link.href);
  if (!target) return focus.cancel();
  focus.finish(target);
  if (document.activeElement !== target) return;
  // Report metadata can still change the height above the list.
  const bounds = container.getBoundingClientRect();
  const box = target.getBoundingClientRect();
  if (link.top >= bounds.top && link.top + box.height <= bounds.bottom)
    container.scrollTop += box.top - link.top;
}

/**
 * Saves the scroll offsets of the mounted views. The router calls this right before it changes
 * the location, while the rows are still in place: once the next page renders, the browser clamps
 * the old container to the top and the position is lost.
 */
export function rememberScroll(link?: ReturnLink) {
  returning?.focus.cancel();
  returning = link ? { link, focus: beginCompletionFocus(true) } : undefined;
  for (const el of document.querySelectorAll<HTMLElement>("[data-scroll-key]")) {
    const key = el.dataset.scrollKey;
    if (key) {
      try {
        sessionStorage.setItem(storageKey(key), String(el[offset(key)]));
      } catch {}
    }
  }
}

/**
 * Restores the offset saved by `rememberScroll`, so coming back from a detail page lands on the
 * row the user was reading instead of the top of the list.
 *
 * Restoring waits for `ready`: a view whose rows are still loading has no scrollable height yet.
 * Restore once per scope. A cursor page or a different view can start a new scope.
 */
export function useScrollRestore<T extends HTMLElement>(
  id: string,
  ready: boolean,
  scope = "mount",
) {
  const ref = useRef<T>(null);
  const restored = useRef<string | null>(null);

  useEffect(() => {
    const el = ref.current;
    if (restored.current !== scope) restored.current = null;
    if (!ready || !el || restored.current !== null) return;
    let raw: string | null = null;
    try {
      raw = sessionStorage.getItem(storageKey(id));
    } catch {}
    const saved = Number(raw);
    if (raw === null || !Number.isFinite(saved) || saved < 0) {
      restored.current = scope;
      restoreLink(el);
      return;
    }
    // Rows can arrive over several frames (store update, then a fetch), so keep applying the
    // offset until the container is tall enough to hold it.
    let frames = 0;
    let frame = 0;
    const axis = offset(id);
    const apply = () => {
      el[axis] = saved;
      if (saved === 0 || el[axis] > 0 || ++frames > 60) {
        restored.current = scope;
        restoreLink(el);
        return;
      }
      frame = requestAnimationFrame(apply);
    };
    apply();
    return () => cancelAnimationFrame(frame);
  }, [id, ready, scope]);

  return ref;
}

export function revealFocusedControl({ target }: React.FocusEvent<HTMLElement>) {
  if (target.matches(":is(a,button):focus-visible"))
    target.scrollIntoView({ block: "nearest", inline: "nearest" });
}

/** A wide table scrolls independently of the page containing it. */
export function useHorizontalScroll<T extends HTMLElement>(id: string) {
  const key = `horizontal:${id}`;
  return {
    ref: useScrollRestore<T>(key, true, key),
    "data-scroll-key": key,
    onFocus: revealFocusedControl,
  };
}
