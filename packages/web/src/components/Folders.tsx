// Folder sidebar of the run list (kept in `?folder=`) and the dialog that files runs and bench jobs
// in a folder. Folders are logical: moving changes a field, never the run directories.
import { memo, useMemo, useRef, useState } from "react";
import { api } from "../lib/api.ts";
import { type FolderNode, folderError, inFolder } from "../lib/folders.ts";
import { bytes } from "../lib/format.ts";
import { setQuery } from "../lib/router.ts";
import { IconFolder, IconLayers } from "./icons.tsx";
import { pageRange } from "./Pager.tsx";
import { ActionDialog, toast } from "./ui.tsx";

export const FolderFilter = memo(function FolderFilter({
  tree,
  total,
  value,
}: {
  tree: FolderNode[];
  /** The sidebar shows a total. The compact toolbar uses a native select. */
  total?: number;
  value: string;
}) {
  const [search, setSearch] = useState("");
  const [requested, setPage] = useState(1);
  const large = pageRange(tree.length, 1).pages > 1;
  const needle = large ? search.trim().toLowerCase() : "";
  const matches = useMemo(
    () => (needle ? tree.filter((f) => f.path.toLowerCase().includes(needle)) : tree),
    [tree, needle],
  );
  const { count, page, pages, start, end } = pageRange(matches.length, requested);
  const visible = matches.slice(start, end);
  // Keep the selection and its ancestors reachable while browsing other folders.
  const parents = value ? tree.filter((f) => inFolder(value, f.path)) : [];
  const choices = parents.some((f) => !visible.includes(f))
    ? [...parents, ...visible.filter((f) => !parents.includes(f))]
    : visible;
  const paths = new Set(choices.map((f) => f.path));
  const find = (text: string) => {
    setSearch(text);
    setPage(1);
  };
  const onChange = (folder: string) => {
    if (!folder) find("");
    setQuery({ folder: folder || null, page: null });
  };
  const controls = large && (
    <div className="folder-search">
      <input
        type="search"
        className="input"
        aria-label="Find folder"
        placeholder="Find folder"
        value={search}
        onChange={(event) => find(event.target.value)}
      />
      <div className="row">
        <button
          type="button"
          className="btn sm"
          aria-label="Previous folders"
          disabled={page <= 1}
          onClick={() => setPage(page - 1)}
        >
          ‹
        </button>
        <small role="status">{count ? `${start + 1}–${end} of ${count}` : "No matches"}</small>
        <button
          type="button"
          className="btn sm"
          aria-label="Next folders"
          disabled={page >= pages}
          onClick={() => setPage(page + 1)}
        >
          ›
        </button>
      </div>
    </div>
  );
  if (total === undefined)
    return (
      <div className="runs-folders">
        {controls}
        <select
          className="input"
          aria-label="Filter by folder"
          value={value}
          onChange={(event) => onChange(event.target.value)}
        >
          <option value="">All folders</option>
          {value && !choices.some((f) => f.path === value) && (
            <option value={value}>{value}</option>
          )}
          {choices.map((f) => (
            <option key={f.path} value={f.path}>
              {f.path} ({f.runs})
            </option>
          ))}
        </select>
      </div>
    );
  const filed = tree.reduce((n, f) => n + (f.depth === 0 ? f.runs : 0), 0);
  return (
    <nav className="folders" aria-label="Folders">
      <div className="folders-h">Folders</div>
      {controls}
      <button
        type="button"
        className={`folder${value === "" ? " on" : ""}`}
        onClick={() => onChange("")}
      >
        <IconLayers size={13} />
        <span className="name">All runs</span>
        <span className="n">{total}</span>
      </button>
      {choices.map((f) => (
        <button
          key={f.path}
          type="button"
          className={`folder${value === f.path ? " on" : ""}`}
          style={{ paddingLeft: needle ? 10 : 10 + Math.min(f.depth, 5) * 14 }}
          aria-label={f.path}
          aria-pressed={value === f.path}
          onClick={() => onChange(f.path)}
          title={`${f.path}\n${f.runs} runs · ${f.jobs} bench jobs · ${bytes(f.sizeBytes)} measured locally${f.active ? ` · ${f.active} active` : ""}`}
        >
          <IconFolder size={13} />
          <span className="name">
            {needle || (f.depth && !paths.has(f.path.slice(0, f.path.lastIndexOf("/"))))
              ? f.path
              : f.name}
          </span>
          {f.active > 0 && <span className="dot" />}
          <span className="n">{f.runs}</span>
        </button>
      ))}
      {tree.length === 0 ? (
        <p className="folders-hint faint">
          Select runs and choose <b>Move to folder</b>, or pass <code>--folder rcb/noskills</code>.
        </p>
      ) : (
        total >= filed && (
          <p className="folders-hint faint">
            {total - filed} run{total - filed === 1 ? "" : "s"} not in a folder
          </p>
        )
      )}
    </nav>
  );
});

/** File the given runs / bench jobs in a folder; a job takes all of its runs along. */
export function MoveDialog({
  ids,
  folders,
  initial,
  onClose,
  onMoved,
}: {
  ids: string[];
  folders: FolderNode[];
  initial: string;
  onClose: () => void;
  onMoved: (stillOpen: boolean) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [value, setValue] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const target = value.trim().replace(/\/+$/, "");
  const err = folderError(target);
  const needle = target.toLowerCase();
  const known = useMemo(
    () => (needle ? folders.filter((f) => f.path.toLowerCase().includes(needle)) : folders),
    [folders, needle],
  );
  const { end } = pageRange(known.length, 1);
  const move = async () => {
    if (err || busy) return;
    setError("");
    setBusy(true);
    try {
      const r = await api.move(ids, target);
      const runs = `${r.runs.length} run${r.runs.length === 1 ? "" : "s"}`;
      const jobs = r.jobs.length
        ? ` and ${r.jobs.length} job${r.jobs.length === 1 ? "" : "s"}`
        : "";
      toast(`Moved ${runs}${jobs} to ${target || "no folder"}`);
      onMoved(!!input.current);
      if (input.current) onClose();
    } catch (e) {
      if (!input.current) return toast(`Could not confirm move. ${(e as Error).message}`);
      setError((e as Error).message);
      setBusy(false);
    }
  };
  return (
    <ActionDialog titleId="move-title" onClose={onClose} dismissOutside>
      <div className="dialog-h" id="move-title">
        Move {ids.length} run{ids.length === 1 ? "" : "s"} to a folder
      </div>
      <div className="dialog-b">
        <label htmlFor="move-input" className="faint" style={{ fontSize: 12 }}>
          Folder path, e.g. <span className="mono">rcb/noskills</span>; empty takes them out of any
          folder. Runs of a bench job move with the whole job. Files on disk stay where they are.
        </label>
        <input
          id="move-input"
          className="input mono"
          list="move-folders"
          ref={input}
          autoComplete="off"
          spellCheck={false}
          value={value}
          readOnly={busy}
          onChange={(e) => {
            setValue(e.target.value);
            setError("");
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") void move();
          }}
        />
        <datalist id="move-folders">
          {known.slice(0, end).map((f) => (
            <option key={f.path} value={f.path} />
          ))}
        </datalist>
        {known.length > end && (
          <small>
            Showing {end} of {known.length} folders. Type more to narrow the list.
          </small>
        )}
        {(err || error) && (
          <div className="errbox" role="alert">
            {err || error}
          </div>
        )}
        {busy && <div role="status">Moving continues if you close this dialog.</div>}
      </div>
      <div className="dialog-f">
        <button type="button" className="btn" onClick={onClose}>
          {busy ? "Close" : "Cancel"}
        </button>
        <button
          type="button"
          className="btn primary"
          disabled={Boolean(err) || busy}
          onClick={() => void move()}
        >
          {busy ? "Moving…" : target ? `Move to ${target}` : "Remove from folder"}
        </button>
      </div>
    </ActionDialog>
  );
}
