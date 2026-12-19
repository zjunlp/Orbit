import type { PlacementPreview, RunPlacement } from "@zjunlp/orbit/contracts";
import {
  createContext,
  type DragEvent,
  type ReactNode,
  useContext,
  useMemo,
  useState,
} from "react";
import { api, type Ledger, type Run } from "../lib/api.ts";
import { reloadRuns, upsertRun } from "../lib/runs-store.ts";
import { useAsync } from "../lib/use.ts";

const dragType = "application/x-orbit-queued-run";

function assignable(run: Run) {
  return run.state === "queued" && !run.remote && !run.origin && !run.lease && !run.stopRequested;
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

/** Reuse unchanged node reports. Reserve a separate request for the explicit drop/click check. */
function useCardMatches(id: string | undefined, ledger: Ledger) {
  const cards = useMemo(() => {
    const candidates = new Map<
      string,
      { node: string; uuid: string; version: string; blocked?: string }
    >();
    if (!id) return candidates;
    function include(node: string, info: Pick<Ledger, "resources" | "leases">, blocked?: string) {
      const { resources, leases } = info;
      if (resources.gpuError) return;
      const version = JSON.stringify([
        resources.probedAt,
        leases.filter((l) => l.state === "active").map((l) => l.id),
        ledger.queued.length,
        blocked,
      ]);
      for (const { uuid } of resources.gpus)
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
  const key = JSON.stringify([...cards.values()]);
  const matches = useAsync<Map<string, { version: string; value: CardMatch }>>(
    async (signal, previous) => {
      const results = new Map<string, { version: string; value: CardMatch }>();
      if (!id) return results;
      const queue = [...cards].filter(([card, { version, blocked }]) => {
        const cached = previous?.get(card);
        if (blocked) results.set(card, { version, value: { status: "blocked", reason: blocked } });
        else if (cached?.version === version && cached.value.status !== "error")
          results.set(card, cached);
        else return true;
        return false;
      });
      const worker = async () => {
        for (let job = queue.shift(); job; job = queue.shift()) {
          signal.throwIfAborted();
          const [card, { node, uuid, version }] = job;
          try {
            const value = await api.previewPlacement(
              id,
              { mode: "target", node, gpuIds: [uuid] },
              signal,
            );
            results.set(card, { version, value });
          } catch (e) {
            signal.throwIfAborted();
            results.set(card, {
              version,
              value: { status: "error", reason: (e as Error).message },
            });
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(3, queue.length) }, worker));
      return results;
    },
    [id, key],
    { resetKey: id },
  );

  return (node: string, uuid: string): CardMatch | null => {
    const key = cardKey(node, uuid);
    const card = cards.get(key);
    if (!card) return null;
    if (card.blocked) return { status: "blocked", reason: card.blocked };
    const entry = matches.data?.get(key);
    return entry?.version === card.version
      ? entry.value
      : { status: "checking", reason: "Checking this GPU" };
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
  const changed = selected && JSON.stringify(selected.placement) !== JSON.stringify(run?.placement);
  const count = run?.spec.resources.gpus ?? 0;
  const ids = target?.mode === "target" ? target.gpuIds : undefined;
  const remote =
    target?.mode === "target" && target.node !== ledger.resources.node
      ? ledger.nodes.find((node) => node.name === target.node)
      : undefined;
  const local = target?.mode === "target" && target.node === ledger.resources.node;
  const unavailable =
    target?.mode === "target" &&
    !local &&
    (!remote?.online || !remote.info || remote.mode === "observe");
  const resources = local ? ledger.resources : remote?.info?.resources;
  const missingGpu = ids?.some((id) => !resources?.gpus.some((gpu) => gpu.uuid === id));
  const issue = stale
    ? "Refresh resources and run details to continue."
    : selected && !queued
      ? "This run has left the queue."
      : changed
        ? "The assignment changed. Select the run again."
        : unavailable
          ? "This server is unavailable for execution."
          : missingGpu
            ? "A selected GPU is no longer in the report. Select a new target."
            : ids && ids.length !== count
              ? `Choose ${count} GPUs on one server · ${ids.length} selected`
              : null;
  const id = run?.id;
  const cardMatch = useCardMatches(
    queued && !changed && !stale && count === 1 ? id : undefined,
    ledger,
  );
  const preview = useAsync(
    (signal) =>
      id && target && !issue ? api.previewPlacement(id, target, signal) : Promise.resolve(null),
    [id, target, issue],
    { resetKey: issue ? null : target },
  );

  function select(next: Run | null) {
    setSelected(next);
    setTarget(null);
    setError("");
    setNotice("");
  }

  const canSave =
    run &&
    target &&
    !issue &&
    !saving &&
    !preview.loading &&
    !preview.error &&
    preview.data &&
    preview.data.status !== "blocked";
  async function apply() {
    if (!canSave || !run || !target) return;
    setSaving(true);
    setError("");
    try {
      const updated = await api.place(run.id, target);
      upsertRun(updated, run);
      select(null);
      setNotice(`${run.id} · ${targetLabel(target, ledger)}`);
    } catch (e) {
      setError((e as Error).message);
      void reloadRuns();
      preview.reload();
    } finally {
      setSaving(false);
      reload();
    }
  }

  function destination(choice: RunPlacement, disabled = false) {
    const gpu = choice.mode === "target" ? choice.gpuIds?.[0] : undefined;
    const sameNode =
      target?.mode === "target" && choice.mode === "target" && target.node === choice.node;
    const pressed =
      choice.mode === "target"
        ? sameNode && (gpu ? ids?.includes(gpu) === true : !ids)
        : target?.mode === choice.mode;
    const blocked = !queued || saving || stale || changed || disabled || Boolean(gpu && !count);
    const choose = () => {
      if (blocked) return;
      setError("");
      if (gpu && choice.mode === "target" && count > 1 && sameNode && ids) {
        const next = pressed ? ids.filter((id) => id !== gpu) : [...ids, gpu];
        if (next.length > count) return;
        setTarget(next.length ? { ...choice, gpuIds: next } : null);
      } else {
        setTarget(choice);
      }
    };
    return {
      "aria-pressed": pressed,
      disabled: Boolean(
        blocked || (gpu && count > 1 && sameNode && ids?.length === count && !pressed),
      ),
      onClick: choose,
      onDragOver(event: DragEvent<HTMLButtonElement>) {
        if (blocked || !event.dataTransfer.types.includes(dragType)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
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
        p.select(run);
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
        title="Drag this run to a server or GPU, or click to choose"
        aria-pressed={p.selected?.id === run.id}
        onClick={() => {
          p.select(run);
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
  const { selected, target, preview, issue } = p;
  const status = preview.data?.status;
  return (
    <section id="placement" className="card placement" aria-label="Run assignment" tabIndex={-1}>
      <div className="placement-toolbar">
        <strong className="grow">{selected ? selected.id : "Run assignment"}</strong>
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
            <span className="grow">
              {target ? targetLabel(target, p.ledger) : "Choose a server, GPU, Automatic or Hold."}
            </span>
            <button
              type="button"
              className="btn sm primary"
              disabled={!p.canSave}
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
                  onClick={preview.reload}
                >
                  Retry preview
                </button>
              </div>
            ) : (
              <div role="status" className="placement-check">
                {preview.loading || !status ? (
                  "Checking assignment…"
                ) : (
                  <>
                    <span
                      className={`chip ${status === "ready" ? "good" : status === "wait" ? "warn" : "bad"}`}
                    >
                      {status === "ready" ? "Ready" : status === "wait" ? "Will wait" : "Blocked"}
                    </span>{" "}
                    {preview.data?.reason}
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
