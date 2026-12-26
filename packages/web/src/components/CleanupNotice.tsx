import type { RunDeletion } from "@zjunlp/orbit/contracts";
import { useEffect, useRef, useState } from "react";
import { IconCopy } from "./icons.tsx";
import { ActionDialog, toast } from "./ui.tsx";

type Notice = { id: number; summary: string; source?: string; leftovers: string[] };
let nextId = 0;
let show: ((notice: Notice) => void) | undefined;

export function reportCleanup(summary: string, leftovers: string[], source?: string) {
  if (!leftovers.length) return toast(summary);
  show?.({ id: nextId++, summary, source, leftovers });
}

export function reportDeletion({ deleted, leftovers }: RunDeletion, jobId?: string) {
  const count = deleted.length;
  const runs = `${count} run${count === 1 ? "" : "s"}`;
  reportCleanup(
    jobId ? `Deleted job and ${runs}` : `Deleted ${runs}`,
    leftovers,
    jobId ?? (count === 1 ? deleted[0] : undefined),
  );
}

// Results can arrive after navigation, or while another cleanup is awaiting review.
export function CleanupNotices() {
  const [pending, setPending] = useState<Notice[]>([]);
  useEffect(() => {
    show = (notice) => setPending((items) => [...items, notice]);
    return () => {
      show = undefined;
    };
  }, []);
  const first = pending[0];
  return first ? (
    <CleanupDialog
      key={first.id}
      notice={first}
      dismiss={() => setPending((items) => items.slice(1))}
    />
  ) : null;
}

function CleanupDialog({ notice, dismiss }: { notice: Notice; dismiss: () => void }) {
  const list = useRef<HTMLTextAreaElement>(null);
  const [status, setStatus] = useState("");
  const count = notice.leftovers.length;
  const text = notice.leftovers.join("\n");
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setStatus("List copied");
    } catch {
      list.current?.focus();
      list.current?.select();
      setStatus("Copy the selected text manually.");
    }
  };
  return (
    <ActionDialog titleId="cleanup-title" descriptionId="cleanup-summary" onClose={dismiss}>
      <div className="dialog-h" id="cleanup-title">
        Cleanup incomplete
      </div>
      <div className="dialog-b">
        <div id="cleanup-summary">
          <strong>{notice.summary}</strong>
          {notice.source && <div className="mono faint">{notice.source}</div>}
        </div>
        <div>Review these paths or image tags. This list is only available until you close it.</div>
        <label htmlFor="cleanup-items">
          {count} remaining item{count === 1 ? "" : "s"}
        </label>
        <textarea
          id="cleanup-items"
          ref={list}
          className="input mono"
          readOnly
          spellCheck={false}
          rows={Math.min(10, Math.max(4, count + 1))}
          value={text}
        />
        <span role="status">{status}</span>
      </div>
      <div className="dialog-f">
        <button type="button" className="btn" onClick={copy}>
          <IconCopy size={14} /> Copy list
        </button>
        <button
          type="button"
          className="btn primary"
          onClick={(event) => {
            // A double click can land on the next result. Keyboard activation has detail zero.
            if (event.detail <= 1) dismiss();
          }}
        >
          Done
        </button>
      </div>
    </ActionDialog>
  );
}
