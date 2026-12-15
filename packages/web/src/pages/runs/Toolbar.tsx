import { IconFlask, IconFolder, IconSearch } from "../../components/icons.tsx";
import { PageHeader } from "../../components/PageHeader.tsx";
import { Kbd, stateColor } from "../../components/ui.tsx";
import type { FolderStat, RunState } from "../../lib/api.ts";
import { folderTree, inFolder } from "../../lib/folders.ts";
import { STATE_LABEL, STATES } from "../../lib/format.ts";
import { setQuery } from "../../lib/router.ts";

import { KIND_LABEL, KINDS, type Kind } from "./filters.tsx";
export function RunsToolbar({
  q,
  search,
  stateFilter,
  counts,
  setStates,
  kind,
  flat,
  foldersOpen,
  onToggleFolders,
  folder,
  folders,
}: {
  q: string;
  search: React.RefObject<HTMLInputElement | null>;
  stateFilter: RunState[];
  counts: Partial<Record<RunState, number>>;
  setStates: (states: RunState[]) => void;
  kind: Kind;
  flat: boolean;
  foldersOpen?: boolean;
  onToggleFolders?: () => void;
  folder?: string;
  folders: FolderStat[];
}) {
  return (
    <>
      <div className="runs-heading">
        <PageHeader title="Runs">
          <fieldset className="seg" aria-label="Run type">
            {KINDS.map((k) => (
              <button
                type="button"
                key={k}
                aria-pressed={kind === k}
                className={kind === k ? "on" : ""}
                onClick={() => setQuery({ kind: k === "all" ? null : k })}
              >
                {k === "bench" && <IconFlask size={12} />} {KIND_LABEL[k]}
              </button>
            ))}
          </fieldset>
          <fieldset className="seg" aria-label="Grouping">
            <button
              type="button"
              aria-pressed={!flat}
              className={flat ? "" : "on"}
              onClick={() => setQuery({ flat: null })}
            >
              Grouped
            </button>
            <button
              type="button"
              aria-pressed={flat}
              className={flat ? "on" : ""}
              onClick={() => setQuery({ flat: "1" })}
            >
              Flat
            </button>
          </fieldset>

          <div className="search">
            <IconSearch size={14} />
            <input
              ref={search}
              className="input"
              aria-label="Search runs"
              type="search"
              placeholder="Search runs, groups or tags"
              value={q}
              onChange={(e) => setQuery({ q: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === "Escape") e.stopPropagation();
                if (e.key === "Escape" || e.key === "Enter") e.currentTarget.blur();
              }}
            />
            {!q && <Kbd>/</Kbd>}
          </div>
        </PageHeader>
      </div>
      <div className="toolbar runs-controls">
        {onToggleFolders && (
          <button
            type="button"
            className={`btn sm toggle-folders${foldersOpen ? " on" : " ghost"}`}
            aria-pressed={Boolean(foldersOpen)}
            onClick={onToggleFolders}
            title={foldersOpen ? "Hide folders sidebar" : "Show folders sidebar"}
          >
            <IconFolder size={13} />
            Folders
            {!foldersOpen && folder && <span className="faint">· {folder}</span>}
          </button>
        )}
        {onToggleFolders && (
          <select
            className="input runs-folders"
            aria-label="Filter by folder"
            value={folder ?? ""}
            onChange={(e) => setQuery({ folder: e.target.value || null })}
          >
            <option value="">All folders</option>
            {folder && !folders.some((f) => inFolder(f.path, folder)) && (
              <option value={folder}>{folder}</option>
            )}
            {folderTree(folders).map((f) => (
              <option key={f.path} value={f.path}>
                {f.path} ({f.runs})
              </option>
            ))}
          </select>
        )}
        <div className="filters">
          <button
            type="button"
            aria-pressed={!stateFilter.length}
            className={`fchip${stateFilter.length ? "" : " on"}`}
            onClick={() => setStates([])}
          >
            All <span className="n">{Object.values(counts).reduce((a, b) => a + b, 0)}</span>
          </button>
          {STATES.filter((s) => counts[s] || stateFilter.includes(s)).map((s) => {
            const on = stateFilter.includes(s);
            return (
              <button
                type="button"
                key={s}
                aria-pressed={on}
                className={`fchip${on ? " on" : ""}`}
                onClick={(e) =>
                  setStates(
                    e.shiftKey || e.metaKey || e.ctrlKey
                      ? on
                        ? stateFilter.filter((x) => x !== s)
                        : [...stateFilter, s]
                      : on && stateFilter.length === 1
                        ? []
                        : [s],
                  )
                }
                title="Click to filter; shift-click to combine"
              >
                <span className="dot" style={{ "--c": stateColor(s) } as React.CSSProperties} />
                {STATE_LABEL[s]} <span className="n">{counts[s] ?? 0}</span>
              </button>
            );
          })}
        </div>
        {(q || stateFilter.length > 0 || folder || kind !== "all") && (
          <button
            type="button"
            className="btn sm ghost"
            onClick={() => setQuery({ q: null, state: null, folder: null, kind: null })}
          >
            Reset filters
          </button>
        )}
      </div>
    </>
  );
}
