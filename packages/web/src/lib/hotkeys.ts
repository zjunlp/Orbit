import { useEffect, useRef } from "react";

export type Handler = (e: KeyboardEvent) => void;

const isTyping = (t: EventTarget | null) =>
  t instanceof HTMLElement && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));

/** Enter on a focused control activates that control, not a page shortcut. */
const isControl = (t: EventTarget | null) =>
  t instanceof HTMLElement && t.closest("button, a[href], summary, [role=button]") !== null;

// One window listener for every mounted `useHotkeys`, so a `g x` sequence has a single prefix
// state and its second key never also fires a plain shortcut registered elsewhere.
const maps = new Set<{ current: Record<string, Handler> }>();
let prefix: string | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;

// Capture before local shortcuts. A composing Enter can also submit an input's form implicitly.
function onCompositionKey(e: KeyboardEvent) {
  if ((!e.isComposing && e.keyCode !== 229) || !isTyping(e.target)) return;
  e.stopPropagation();
  if (
    e.key === "Escape" ||
    (e.key === "Enter" && e.target instanceof HTMLInputElement && e.target.form)
  )
    e.preventDefault();
}

function onKey(e: KeyboardEvent) {
  const mod = e.metaKey || e.ctrlKey;
  if (isTyping(e.target) && e.key !== "Escape" && !mod) return;
  // A pending action can disable the focused button and leave the key targeted at the body.
  if (e.altKey || e.defaultPrevented || overlayOpen()) return;
  if (e.key === "Enter" && isControl(e.target)) return;
  let key = e.key;
  if (mod) key = `mod+${key.toLowerCase()}`;
  else if (e.shiftKey && key.length === 1 && /[a-z]/i.test(key)) key = `shift+${key.toUpperCase()}`;
  const combo = prefix ? `${prefix} ${key}` : key;
  const hadPrefix = prefix !== null;
  prefix = null;
  clearTimeout(timer);
  const handlers = [...maps].map((m) => m.current[combo]).filter((h): h is Handler => !!h);
  if (handlers.length) {
    e.preventDefault();
    for (const h of handlers) h(e);
    return;
  }
  if (hadPrefix || mod) return;
  if ([...maps].some((m) => Object.keys(m.current).some((k) => k.startsWith(`${key} `)))) {
    prefix = key;
    timer = setTimeout(() => {
      prefix = null;
    }, 900);
  }
}

/**
 * Register single-key and `g x` sequence shortcuts while the component is mounted.
 * Keys: "j", "shift+N", "mod+k", "g r", "Escape", "/". Ignored while typing unless the key is
 * Escape or uses mod; Enter is left to a focused button or link.
 */
export function useHotkeys(map: Record<string, Handler>) {
  const ref = useRef(map);
  ref.current = map;
  useEffect(() => {
    if (maps.size === 0) {
      window.addEventListener("keydown", onCompositionKey, true);
      window.addEventListener("keydown", onKey);
    }
    maps.add(ref);
    return () => {
      maps.delete(ref);
      if (maps.size === 0) {
        window.removeEventListener("keydown", onCompositionKey, true);
        window.removeEventListener("keydown", onKey);
        prefix = null;
        clearTimeout(timer);
      }
    };
  }, []);
}

/** Page shortcuts like Escape defer to the current modal. */
export const overlayOpen = () => document.querySelector(".overlay, dialog[open]") !== null;
