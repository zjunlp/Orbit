import type { PlacementPreview, RunPlacement } from "@zjunlp/orbit/contracts";
import {
  createContext,
  type DragEvent,
  type ReactNode,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { api, type Ledger, type Run } from "../lib/api.ts";
import { overlayOpen, useHotkeys } from "../lib/hotkeys.ts";
import { loadRun, reloadRuns, upsertRun } from "../lib/runs-store.ts";
import { useAsync } from "../lib/use.ts";

const dragType = "application/x-orbit-queued-run";

function assignable(run: Run) {
  return run.state === "queued" && !run.remote && !run.origin && !run.lease && !run.stopRequested;
}

function samePlacement(a: Run, b: Run) {
  return JSON.stringify(a.placement) === JSON.stringify(b.placement);
}

function targetLabel(target: RunPlacement, ledger: Ledger) {
  if (target.mode === "manual") return "Hold for manual assignment";
  if (target.mode === "auto") return "Automatic";
  const resources =
    target.node === ledger.resources.node
      ? ledger.resources
      : ledger.nodes.find((node) => node.name === target.node)?.info?.resources;
  const cards = target.gpuIds?.map((id) => {
    const gpu = resources?.gpus.find((g) => g.uuid === id);
    return gpu ? `#${gpu.index}` : id;
  });
  return cards ? `${target.node} · GPU ${cards.join(", ")}` : target.node;
}

type CardMatch = PlacementPreview | { status: "checking" | "error"; reason: string };
const cardKey = (node: string, uuid: string) => JSON.stringify([node, uuid]);

type Card = { node: string; uuid: string; version: string; blocked?: string };
type Reading = { version: string; value: CardMatch };

function reportVersion(info: Pick<Ledger, "resources" | "leases">, queued: number) {
  return JSON.stringify([
    info.resources.probedAt,
    info.leases.filter((l) => l.state === "active").map((l) => l.id),
    queued,
  ]);
}

function check(id: string, target: RunPlacement, signal: AbortSignal) {
  return api.previewPlacement(id, target, AbortSignal.any([signal, AbortSignal.timeout(15_000)]));
}

/** New reports replace pending reads without cancelling work in progress. A slow card rejoins at the back. */
export function cardPreviewReader(id: string, publish: (values: Map<string, Reading>) => void) {
  let cards = new Map<string, Card>();
  const pending = new Set<string>();
  const active = new Map<string, AbortController>();
  const results = new Map<string, Reading>();

  async function read(key: string, card: Card) {
    const controller = new AbortController();
    active.set(key, controller);
    let value: CardMatch;
    try {
      value = await check(
        id,
        { mode: "target", node: card.node, gpuIds: [card.uuid] },
        controller.signal,
      );
    } catch (e) {
      value = { status: "error", reason: (e as Error).message };
    }
    if (controller.signal.aborted) return;
    active.delete(key);
    results.set(key, { version: card.version, value });
    publish(new Map(results));
    if (cards.get(key)?.version !== card.version) pending.add(key);
    pump();
  }

  function pump() {
    for (const key of pending) {
      if (active.size >= 3) break;
      pending.delete(key);
      const card = cards.get(key);
      if (card) void read(key, card);
    }
  }

  return (next: Map<string, Card>, focused?: string) => {
    let removed = false;
    for (const key of cards.keys()) {
      const available = next.has(key) && !next.get(key)?.blocked;
      if (available && key !== focused) continue;
      active.get(key)?.abort();
      active.delete(key);
      pending.delete(key);
      if (!available && results.delete(key)) removed = true;
    }
    cards = next;
    for (const [key, card] of cards) {
      if (card.blocked || key === focused || active.has(key)) continue;
      const saved = results.get(key);
      if (saved?.version !== card.version || saved.value.status === "error") pending.add(key);
      else pending.delete(key);
    }
    if (removed) publish(new Map(results));
    pump();
  };
}

function useCardMatches(id: string | undefined, ledger: Ledger, focused: string | undefined) {
  const cards = useMemo(() => {
    const candidates = new Map<string, Card>();
    if (!id) return candidates;
    function include(node: string, info: Pick<Ledger, "resources" | "leases">, blocked?: string) {
      if (info.resources.gpuError) return;
      const version = reportVersion(info, ledger.queued.length);
      for (const { uuid } of info.resources.gpus)
        candidates.set(cardKey(node, uuid), { node, uuid, version, blocked });
    }
    include(ledger.resources.node, ledger);
    for (const node of ledger.nodes) {
      if (node.info)
        include(
          node.name,
          node.info,
          !node.online
            ? "Server offline"
            : node.mode === "observe"
              ? (node.error ?? "Observe only")
              : undefined,
        );
    }
    return candidates;
  }, [id, ledger]);
  const [snapshot, setSnapshot] = useState<{ id: string; values: Map<string, Reading> }>();
  const update = useMemo(
    () => (id ? cardPreviewReader(id, (values) => setSnapshot({ id, values })) : undefined),
    [id],
  );
  useEffect(
    () => () => {
      update?.(new Map());
    },
    [update],
  );
  useEffect(() => {
    update?.(cards, focused);
  }, [update, cards, focused]);

  return (node: string, uuid: string): CardMatch | null => {
    const key = cardKey(node, uuid);
    const card = cards.get(key);
    if (!card) return null;
    if (card.blocked) return { status: "blocked", reason: card.blocked };
    const entry = snapshot && snapshot.id === id ? snapshot.values.get(key) : undefined;
    if (!entry) return { status: "checking", reason: "Checking this GPU" };
    return entry.version === card.version
      ? entry.value
      : { ...entry.value, reason: `Refreshing · ${entry.value.reason}` };
  };
}

function usePlacement(ledger: Ledger, byId: Map<string, Run>, reload: () => void, stale: boolean) {
  const [selected, setSelected] = useState<Run | null>(null);
  const [target, setTarget] = useState<RunPlacement | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const run = selected ? byId.get(selected.id) : undefined;
  const queued = run && assignable(run) && ledger.queued.some((row) => row.runId === run.id);
  const changed = selected && run && !samePlacement(selected, run);
  const count = run?.spec.resources.gpus ?? 0;
  const ids = target?.mode === "target" ? target.gpuIds : undefined;
  const node = target?.mode === "target" ? target.node : undefined;
  const remote = ledger.nodes.find((candidate) => candidate.name === node);
  const info =
    node === ledger.resources.node
      ? ledger
      : remote?.online && remote.mode !== "observe"
        ? remote.info
        : null;
  const missingGpu = ids?.some((id) => !info?.resources.gpus.some((gpu) => gpu.uuid === id));
  let issue: string | null = null;
  if (stale) issue = "Refresh resources and run details to continue.";
  else if (selected && !queued) issue = "This run has left the queue.";
  else if (changed) issue = "The assignment changed. Select the run again.";
  else if (node && !info) issue = "This server is unavailable for execution.";
  else if (ids && info?.resources.gpuError) issue = "The GPU report is unavailable.";
  else if (missingGpu) issue = "A selected GPU is no longer in the report. Select a new target.";
  else if (ids && ids.length !== count)
    issue = `Choose ${count} GPUs on one server · ${ids.length} selected`;
  const id = run?.id;
  const focused = !issue && count === 1 && node && ids?.[0] ? cardKey(node, ids[0]) : undefined;
  const matches = useCardMatches(
    queued && !changed && !stale && count === 1 ? id : undefined,
    ledger,
    focused,
  );
  const version = info ? reportVersion(info, ledger.queued.length) : null;
  const preview = useAsync(
    async (signal) =>
      id && target && !issue ? { ...(await check(id, target, signal)), version } : null,
    [id, target, issue],
    { resetKey: issue ? null : target },
  );
  // Coalesce polls while a check is running. Only a change of run, target or eligibility cancels it.
  const outdated = !!preview.data && preview.data.version !== version;
  const { loading, error: previewError, reload: recheck } = preview;
  useEffect(() => {
    if (outdated && !loading && !previewError && !saving) recheck();
  }, [outdated, loading, previewError, saving, recheck]);

  function cardMatch(node: string, uuid: string) {
    if (focused !== cardKey(node, uuid)) return matches(node, uuid);
    if (preview.error) return { status: "error" as const, reason: preview.error };
    if (preview.data && outdated)
      return { ...preview.data, reason: `Refreshing · ${preview.data.reason}` };
    return preview.data ?? matches(node, uuid);
  }
  const origin = useRef<HTMLElement | null>(null);
  const dragging = useRef(false);
  const [hovered, setHovered] = useState<string>();
  // Removing the source row during a drag can prevent dragend from reaching the board.
  useEffect(() => {
    if (issue && dragging.current) {
      dragging.current = false;
      setHovered(undefined);
    }
  }, [issue]);
  function select(next: Run | null, trigger?: HTMLElement, drag = false) {
    dragging.current = drag;
    setHovered(undefined);
    if (next) origin.current = trigger ?? null;
    else {
      const button = origin.current;
      origin.current = null;
      requestAnimationFrame(() => {
        if (button?.isConnected && !button.matches(":disabled")) button.focus();
        else document.getElementById("placement")?.focus({ preventScroll: true });
      });
    }
    setSelected(next);
    setTarget(null);
    setError("");
    setNotice("");
  }

  useHotkeys({
    Escape: (event) => {
      if (!selected || saving || overlayOpen()) return;
      if (
        event.target instanceof Element &&
        event.target.closest("form, input, textarea, select, dialog")
      )
        return;
      select(null);
    },
  });

  // The daemon validates again on submit. Keep a successful check usable during slower polls.
  const canSave =
    run &&
    target &&
    !issue &&
    !saving &&
    !preview.error &&
    preview.data &&
    preview.data.status !== "blocked";
  async function apply() {
    if (!canSave || !run || !target) return;
    setSaving(true);
    setError("");
    try {
      const updated = await api.place(run.id, target);
      let current = upsertRun(updated, run);
      // A reconnect can replace the selected row while a placement is being saved.
      if (current && assignable(current) && !samePlacement(current, updated)) {
        try {
          current = await loadRun(run.id, AbortSignal.timeout(15_000));
        } catch (e) {
          select(null);
          setNotice(
            `${run.id} · Assignment accepted. Could not verify the current assignment: ${(e as Error).message}`,
          );
          return;
        }
      }
      select(null);
      const status =
        !current || !assignable(current)
          ? "This run has left the queue."
          : samePlacement(current, updated)
            ? targetLabel(target, ledger)
            : `Assignment changed. Now ${targetLabel(current.placement ?? { mode: "auto" }, ledger)}`;
      setNotice(`${run.id} · ${status}`);
    } catch (e) {
      setError((e as Error).message);
      void reloadRuns();
      setTarget({ ...target }); // Discard this target's earlier preview after a failed assignment.
    } finally {
      setSaving(false);
      reload();
    }
  }

  function destination(choice: RunPlacement, disabled = false) {
    const destinationKey = JSON.stringify(choice);
    const gpu = choice.mode === "target" ? choice.gpuIds?.[0] : undefined;
    const sameNode =
      target?.mode === "target" && choice.mode === "target" && target.node === choice.node;
    const pressed =
      choice.mode === "target"
        ? sameNode && (gpu ? ids?.includes(gpu) === true : !ids)
        : target?.mode === choice.mode;
    const full = !!(
      gpu &&
      count > 1 &&
      sameNode &&
      ids?.length === count &&
      !pressed &&
      !missingGpu
    );
    const blocked =
      !queued || saving || stale || changed || disabled || full || Boolean(gpu && !count);
    const choose = () => {
      if (blocked) return;
      dragging.current = false;
      setHovered(undefined);
      setError("");
      if (gpu && choice.mode === "target" && count > 1 && sameNode && ids) {
        const present = missingGpu
          ? ids.filter((id) => info?.resources.gpus.some((card) => card.uuid === id))
          : ids;
        const next = pressed ? present.filter((id) => id !== gpu) : [...present, gpu];
        if (next.length > count) return;
        setTarget(next.length ? { ...choice, gpuIds: next } : null);
      } else {
        setTarget(choice);
      }
    };
    return {
      "data-drop-target": hovered === destinationKey || undefined,
      "aria-pressed": pressed,
      disabled: Boolean(blocked),
      onClick: choose,
      onDragEnter(event: DragEvent<HTMLButtonElement>) {
        if (!blocked && event.dataTransfer.types.includes(dragType)) setHovered(destinationKey);
      },
      onDragOver(event: DragEvent<HTMLButtonElement>) {
        if (blocked || !event.dataTransfer.types.includes(dragType)) return;
        event.preventDefault();
        if (hovered !== destinationKey) setHovered(destinationKey);
        event.dataTransfer.dropEffect = "move";
      },
      onDragLeave(event: DragEvent<HTMLButtonElement>) {
        if (
          event.relatedTarget instanceof Node &&
          event.currentTarget.contains(event.relatedTarget)
        )
          return;
        setHovered((key) => (key === destinationKey ? undefined : key));
      },
      onDrop(event: DragEvent<HTMLButtonElement>) {
        event.preventDefault();
        if (event.dataTransfer.getData(dragType) === id) choose();
      },
    };
  }

  return {
    ledger,
    selected,
    select,
    dragging,
    outdated,
    destination,
    cardMatch,
    target,
    preview,
    notice,
    error,
    issue,
    disabled: saving || stale,
    saving,
    apply,
    canSave,
  };
}

const Placement = createContext<ReturnType<typeof usePlacement> | null>(null);

export function PlacementBoard({
  ledger,
  byId,
  reload,
  stale,
  children,
}: {
  ledger: Ledger;
  byId: Map<string, Run>;
  reload: () => void;
  stale: boolean;
  children: ReactNode;
}) {
  const placement = usePlacement(ledger, byId, reload, stale);
  return (
    <Placement.Provider value={placement}>
      <div className={ledger.queued.length ? "resource-board with-queue" : "resource-board"}>
        {children}
      </div>
    </Placement.Provider>
  );
}

export function QueueEntry({
  run,
  position,
  children,
}: {
  run?: Run;
  position?: number;
  children: ReactNode;
}) {
  const p = useContext(Placement);
  const draggable = p && !p.disabled && run && assignable(run);
  return (
    <li
      className="queue-entry"
      value={position}
      draggable={Boolean(draggable)}
      onDragStart={(event) => {
        if (
          !draggable ||
          !run ||
          !p ||
          (event.target instanceof Element && event.target.closest("a"))
        )
          return;
        event.dataTransfer.setData(dragType, run.id);
        event.dataTransfer.effectAllowed = "move";
        p.select(
          run,
          event.currentTarget.querySelector("button[aria-controls=placement]") ?? undefined,
          true,
        );
      }}
      onDragEnd={() => {
        if (p?.dragging.current) p.select(null);
      }}
    >
      {children}
    </li>
  );
}

export function AssignmentButton({ run }: { run: Run }) {
  const p = useContext(Placement);
  if (!p || !assignable(run)) return null;
  return (
    <div className="queue-placement">
      <button
        type="button"
        className="btn sm"
        draggable={!p.disabled}
        disabled={p.disabled}
        aria-label={`Assign ${run.id}`}
        aria-controls="placement"
        title="Drag this run to a server or GPU, or click to choose"
        aria-pressed={p.selected?.id === run.id}
        onClick={(event) => {
          p.select(run, event.currentTarget);
          const panel = document.getElementById("placement");
          panel?.scrollIntoView({ block: "nearest" });
          panel?.focus({ preventScroll: true });
        }}
      >
        Assign
      </button>
      <span className="muted">
        {run.placement ? targetLabel(run.placement, p.ledger) : "Automatic"}
      </span>
    </div>
  );
}

export function useDestination(choice: RunPlacement, disabled: boolean) {
  const p = useContext(Placement);
  return p?.selected ? p.destination(choice, disabled) : null;
}

export function useCardMatch(node: string, uuid: string) {
  return useContext(Placement)?.cardMatch(node, uuid);
}

export function PlacementControls() {
  const p = useContext(Placement);
  if (!p || (!p.ledger.queued.length && !p.selected && !p.notice)) return null;
  const { target, preview, issue } = p;
  // Expanding the confirmation panel during a drag moves every target under the pointer.
  const selected = p.dragging.current && !issue ? null : p.selected;
  const status = preview.data?.status;
  return (
    <section id="placement" className="card placement" aria-label="Run assignment" tabIndex={-1}>
      <div className="placement-toolbar">
        <strong className="grow" id="placement-run" title={selected?.id}>
          {selected?.spec.name || selected?.id || "Run assignment"}
        </strong>
        <button type="button" className="btn sm" {...p.destination({ mode: "auto" })}>
          Automatic
        </button>
        <button type="button" className="btn sm" {...p.destination({ mode: "manual" })}>
          Hold
        </button>
        {selected && (
          <button
            type="button"
            className="btn sm"
            disabled={p.saving}
            aria-keyshortcuts="Escape"
            onClick={() => p.select(null)}
          >
            Cancel
          </button>
        )}
      </div>
      {!selected ? (
        <span className="muted" role="status">
          {p.notice || "Drag a queued run to a server or GPU, or click Assign to choose a target."}
        </span>
      ) : (
        <>
          <div className="placement-toolbar">
            <span className="grow" id="placement-target">
              {target ? targetLabel(target, p.ledger) : "Choose a server, GPU, Automatic or Hold."}
            </span>
            <button
              type="button"
              className="btn sm primary"
              disabled={!p.canSave}
              aria-describedby="placement-run placement-target"
              onClick={() => void p.apply()}
            >
              {p.saving ? "Saving…" : "Confirm assignment"}
            </button>
          </div>
          {p.error && (
            <span role="alert" className="warn-text">
              {p.error}
            </span>
          )}
          {issue ? (
            <span className="warn-text" role="status">
              {issue}
            </span>
          ) : (
            target &&
            (preview.error ? (
              <div role="alert" className="placement-toolbar warn-text">
                {preview.error}
                <button
                  type="button"
                  className="btn sm"
                  disabled={preview.loading}
                  aria-busy={preview.loading}
                  onClick={preview.reload}
                >
                  {preview.loading ? "Retrying…" : "Retry preview"}
                </button>
              </div>
            ) : (
              <div role="status" className="placement-check" aria-busy={!status && preview.loading}>
                {!status ? (
                  "Checking assignment…"
                ) : (
                  <>
                    <span
                      className={`chip ${status === "ready" ? "good" : status === "wait" ? "warn" : "bad"}`}
                    >
                      {status === "ready" ? "Ready" : status === "wait" ? "Will wait" : "Blocked"}
                    </span>{" "}
                    {preview.data?.reason}
                    {p.outdated && " · Refreshing… Rechecked on confirmation."}
                  </>
                )}
              </div>
            ))
          )}
        </>
      )}
    </section>
  );
}
