import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { RunState } from "../lib/api.ts";
import { beginCompletionFocus } from "../lib/completion-focus.ts";
import { STATE_LABEL } from "../lib/format.ts";
import { visiblePolling } from "../lib/polling.ts";
import { onLinkClick } from "../lib/router.ts";
import { IconBan, IconCheck, IconCircle, IconCopy, IconHelp, IconLoader, IconX } from "./icons.tsx";

export function Link(props: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) {
  return <a {...props} onClick={props.onClick ?? onLinkClick} />;
}

export const stateColor = (s: RunState) => `var(--st-${s})`;

export function StateIcon({ state, size = 14 }: { state: RunState; size?: number }) {
  const style = { color: stateColor(state), flex: "none" } as const;
  switch (state) {
    case "queued":
      return <IconCircle size={size} style={style} strokeDasharray="3 3" />;
    case "starting":
      return <IconLoader size={size} style={style} className="spin" />;
    case "running":
      return (
        <span
          className="dot pulse"
          style={{ "--c": stateColor(state), margin: 3 } as React.CSSProperties}
        />
      );
    case "succeeded":
      return <IconCheck size={size} style={style} strokeWidth={2.6} />;
    case "failed":
      return <IconX size={size} style={style} strokeWidth={2.6} />;
    case "cancelled":
      return <IconBan size={size} style={style} />;
    case "lost":
      return <IconHelp size={size} style={style} />;
  }
}

export function StateBadge({ state, large }: { state: RunState; large?: boolean }) {
  return (
    <span
      className={`badge${large ? " lg" : ""}`}
      style={{ "--c": stateColor(state) } as React.CSSProperties}
    >
      <StateIcon state={state} size={large ? 14 : 12} />
      {STATE_LABEL[state]}
    </span>
  );
}

let toastSet: ((s: string | null) => void) | null = null;
export function toast(msg: string) {
  toastSet?.(msg);
}
export function Toaster() {
  const [msg, setMsg] = useState<string | null>(null);
  useEffect(() => {
    toastSet = setMsg;
    return () => {
      toastSet = null;
    };
  }, []);
  useEffect(() => {
    if (!msg) return;
    const t = setTimeout(() => setMsg(null), 1800);
    return () => clearTimeout(t);
  }, [msg]);
  return msg ? (
    <div className="toast" role="status">
      {msg}
    </div>
  ) : null;
}

export async function copy(
  text: string,
  what = "Copied",
  fallback?: { button: HTMLButtonElement; open: () => void },
) {
  const focus = fallback && beginCompletionFocus(true);
  let clipboard: Clipboard | undefined;
  try {
    clipboard = navigator.clipboard;
    await clipboard.writeText(text);
    toast(what);
  } catch {
    if (fallback) {
      if (focus?.finish(fallback.button)) fallback.open();
    } else if (!window.isSecureContext) toast("Copy failed. Open Orbit over HTTPS or localhost.");
    else if (!clipboard?.writeText)
      toast("Copy failed. Clipboard access is unavailable in this browser.");
    else toast("Copy failed. Check your browser’s clipboard permissions.");
  } finally {
    focus?.cancel();
  }
}

export function CopyButton({
  text,
  label,
  title,
  onFailure,
}: {
  text: string;
  label?: string;
  title?: string;
  onFailure?: () => void;
}) {
  return (
    <button
      type="button"
      className={`btn ghost sm${label ? "" : " icon"}`}
      title={title ?? "Copy"}
      onClick={(e) => {
        e.stopPropagation();
        const message = `Copied ${label?.replace(/^copy\s+/i, "") ?? ""}`.trim();
        void copy(text, message, onFailure && { button: e.currentTarget, open: onFailure });
      }}
    >
      <IconCopy size={13} />
      {label}
    </button>
  );
}

export function Empty({
  title,
  children,
  icon,
}: {
  title: string;
  children?: React.ReactNode;
  icon?: React.ReactNode;
}) {
  return (
    <div className="empty">
      {icon}
      <h3>{title}</h3>
      {children && <div>{children}</div>}
    </div>
  );
}

export function Loading({ what = "Loading" }: { what?: string }) {
  return (
    <div className="empty">
      <IconLoader className="spin" />
      <div>{what}…</div>
    </div>
  );
}

/** Tick only while visible and refresh elapsed time immediately on return. */
export function useNow(ms = 1000, enabled = true): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!enabled) return;
    const clock = visiblePolling(
      () => {
        setNow(Date.now());
        clock.settled();
      },
      () => ({ poll: true, pollMs: ms }),
    );
    clock.settled();
    return clock.dispose;
  }, [ms, enabled]);
  return now;
}

export function Kbd({ children }: { children: React.ReactNode }) {
  return <kbd>{children}</kbd>;
}

/** Metric/param chip list: `k=v`. Truncates rather than widening its column, hence the titles. */
export function Params({ params }: { params: Record<string, string> }) {
  const e = Object.entries(params);
  if (!e.length) return null;
  return (
    <span className="params" title={e.map(([k, v]) => `${k}=${v}`).join("\n")}>
      {e.map(([k, v]) => (
        <span key={k} className="param" title={`${k}=${v}`}>
          <i>{k}=</i>
          {v}
        </span>
      ))}
    </span>
  );
}

export function ActionDialog(props: {
  titleId: string;
  descriptionId?: string;
  children: React.ReactNode;
  onClose: () => void;
  dismissOutside?: boolean;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);
  return (
    <dialog
      ref={dialog}
      className="dialog action-dialog"
      aria-labelledby={props.titleId}
      aria-describedby={props.descriptionId}
      onCancel={props.onClose}
      onClick={(event) => {
        if (props.dismissOutside && event.target === event.currentTarget) props.onClose();
      }}
      onKeyDown={(event) => event.stopPropagation()}
    >
      {props.children}
    </dialog>
  );
}

/** Irreversible actions require typing `expected` exactly before the request can be sent. */
export function ConfirmDialog(props: {
  title: string;
  children: React.ReactNode;
  expected: string;
  blocked?: string;
  action: string;
  onConfirm: () => Promise<void>;
  onClose: () => void;
}) {
  const [typed, setTyped] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ok = typed === props.expected && !busy && !props.blocked;
  const run = async () => {
    if (!ok) return;
    setBusy(true);
    setError(null);
    try {
      await props.onConfirm();
      if (input.current) props.onClose();
    } catch (e) {
      if (!input.current) {
        toast(`Could not confirm deletion. ${(e as Error).message}`);
        return;
      }
      setError((e as Error).message);
      setBusy(false);
    }
  };
  return (
    <ActionDialog titleId="confirm-title" onClose={props.onClose} dismissOutside>
      <div className="dialog-h" id="confirm-title">
        {props.title}
      </div>
      <div className="dialog-b">
        {props.children}
        <div className="warnbox">This cannot be undone.</div>
        <label htmlFor="confirm-input" className="faint" style={{ fontSize: 12 }}>
          To confirm, type <b className="mono">{props.expected}</b> below
        </label>
        <input
          id="confirm-input"
          className="input mono"
          ref={input}
          autoComplete="off"
          spellCheck={false}
          value={typed}
          readOnly={busy || Boolean(props.blocked)}
          onChange={(e) => setTyped(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") void run();
          }}
        />
        {!busy && (props.blocked || error) && (
          <div className="errbox" role="alert">
            {props.blocked || error}
          </div>
        )}
        {busy && <div role="status">Deletion continues if you close this dialog.</div>}
      </div>
      <div className="dialog-f">
        <button type="button" className="btn" onClick={props.onClose}>
          {busy ? "Close" : "Cancel"}
        </button>
        <button type="button" className="btn danger" disabled={!ok} onClick={() => void run()}>
          {busy ? "Deleting…" : props.action}
        </button>
      </div>
    </ActionDialog>
  );
}
