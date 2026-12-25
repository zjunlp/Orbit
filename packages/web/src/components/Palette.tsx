import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { runPath, runTitle } from "../lib/format.ts";
import { navigate } from "../lib/router.ts";
import { useRuns, useRunsState } from "../lib/runs-store.ts";
import { PAGES, type PageDef } from "../routes.ts";
import { IconLayers, IconSearch, IconX } from "./icons.tsx";
import { Kbd, StateIcon } from "./ui.tsx";

interface Item {
  key: string;
  group: string;
  label: string;
  hint?: React.ReactNode;
  icon: React.ReactNode;
  go: string;
}

export function NavigationDialog({
  label,
  children,
  onClose,
}: {
  label: string;
  children: React.ReactNode;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);
  return (
    <dialog
      className="palette"
      ref={dialog}
      aria-label={label}
      onCancel={onClose}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
      onKeyDown={(event) => {
        event.stopPropagation();
        if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k")
          event.preventDefault();
        if (event.key === "?" && !(event.target instanceof HTMLInputElement)) onClose();
      }}
    >
      {children}
    </dialog>
  );
}

const pages = PAGES.map((page: PageDef) => ({
  key: `p-${page.name}`,
  group: "Pages",
  label: page.title ?? page.label,
  hint: <Kbd>g {page.key}</Kbd>,
  icon: <page.icon size={15} />,
  text: `${page.label} ${page.title ?? ""} ${page.terms}`.toLowerCase(),
  go: page.path,
}));
const LIMIT = 60;

export function Palette({ onClose }: { onClose: () => void }) {
  const runs = useRuns();
  const { loaded, error } = useRunsState();
  const [q, setQ] = useState("");
  const [selected, setSelected] = useState<string>();
  const id = useId();
  const groups = useMemo(() => new Set(runs.map((r) => r.spec.group)), [runs]);
  const items = useMemo(() => {
    const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
    const matches = (text: string) => terms.every((t) => text.includes(t));
    const results: Item[] = pages.filter((p) => matches(p.text));
    for (const name of groups) {
      if (!name || !matches(`group ${name.toLowerCase()}`)) continue;
      results.push({
        key: `g-${name}`,
        group: "Groups",
        label: name,
        hint: "compare group",
        icon: <IconLayers size={15} />,
        go: `/compare?group=${encodeURIComponent(name)}`,
      });
      if (results.length === LIMIT) return results;
    }
    // Build only visible rows. An empty search never needs to format Run parameters.
    for (const run of runs) {
      const label = runTitle(run);
      if (terms.length) {
        const params = Object.entries(run.spec.params)
          .map(([k, v]) => `${k}=${v}`)
          .join(" ");
        if (!matches(`${run.id} ${label} ${run.spec.group ?? ""} ${params}`.toLowerCase()))
          continue;
      }
      results.push({
        key: `r-${run.id}`,
        group: "Runs",
        label,
        hint: (
          <span className="mono ellipsis" title={run.id}>
            {run.id}
          </span>
        ),
        icon: <StateIcon state={run.state} />,
        go: runPath(run.id),
      });
      if (results.length === LIMIT) break;
    }
    return results;
  }, [groups, runs, q]);

  const cur = Math.max(
    0,
    items.findIndex((item) => item.key === selected),
  );
  const active = items[cur];
  const choose = (item: Item | undefined) => {
    if (!item) return;
    navigate(item.go);
    onClose();
  };
  const list = useRef<HTMLDivElement>(null);
  const activeId = active ? `${id}-${cur}` : undefined;
  useEffect(() => {
    if (activeId) document.getElementById(activeId)?.scrollIntoView({ block: "nearest" });
    else list.current?.scrollTo(0, 0);
  }, [activeId]);

  return (
    <NavigationDialog label="Quick jump" onClose={onClose}>
      <div className="palette-heading">
        <IconSearch size={17} />
        <input
          role="combobox"
          aria-label="Search pages, groups and runs"
          aria-expanded="true"
          aria-autocomplete="list"
          aria-controls={id}
          aria-activedescendant={activeId}
          autoComplete="off"
          spellCheck={false}
          placeholder="Search workspace"
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            setSelected(undefined);
            list.current?.scrollTo(0, 0);
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === "ArrowDown" || (e.ctrlKey && e.key === "n")) {
              e.preventDefault();
              setSelected(items[Math.min(cur + 1, items.length - 1)]?.key);
            } else if (e.key === "ArrowUp" || (e.ctrlKey && e.key === "p")) {
              e.preventDefault();
              setSelected(items[Math.max(cur - 1, 0)]?.key);
            } else if (e.key === "Enter") choose(active);
          }}
        />
        <button
          type="button"
          className="btn ghost icon"
          aria-label="Close quick jump"
          onClick={onClose}
        >
          <IconX />
        </button>
      </div>
      <div className="items" id={id} role="listbox" aria-label="Destinations" ref={list}>
        {items.map((item, k) => (
          <div key={item.key} role="presentation">
            {item.group !== items[k - 1]?.group && (
              <div className="group" aria-hidden="true">
                {item.group}
              </div>
            )}
            <div
              id={`${id}-${k}`}
              role="option"
              tabIndex={-1}
              aria-selected={k === cur}
              className="item"
              onMouseDown={(e) => e.preventDefault()}
              onMouseMove={() => setSelected(item.key)}
              onClick={() => choose(item)}
            >
              {item.icon}
              <span className="grow ellipsis" title={item.label}>
                {item.label}
              </span>
              {item.hint}
            </div>
          </div>
        ))}
      </div>
      {!loaded || error || !items.length ? (
        <div className="palette-note" role={error ? "alert" : "status"}>
          {error
            ? "Run search may be incomplete. Retry from Runs."
            : loaded
              ? "No matches"
              : "Loading runs…"}
        </div>
      ) : null}
    </NavigationDialog>
  );
}
