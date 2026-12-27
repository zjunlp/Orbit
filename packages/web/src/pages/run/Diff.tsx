import { memo, useEffect, useMemo, useRef, useState } from "react";
import { IconGit } from "../../components/icons.tsx";
import { CopyButton, Empty, Loading } from "../../components/ui.tsx";
import { api, type Run } from "../../lib/api.ts";
import {
  type DiffFile,
  type DiffLine,
  diffLineLimit,
  diffPage,
  diffPageSize,
  parseDiff,
} from "../../lib/diff.ts";
import { safeDecode, setHash, useLocation } from "../../lib/router.ts";
import { useAsync, usePreference } from "../../lib/use.ts";
import "./diff.css";

const pathOf = (f: DiffFile) => (f.status === "deleted" ? f.oldPath : f.newPath);
const STATUS: Record<DiffFile["status"], [string, string]> = {
  added: ["A", "var(--add-fg)"],
  deleted: ["D", "var(--del-fg)"],
  modified: ["M", "var(--st-cancelled)"],
  renamed: ["R", "var(--st-starting)"],
};
const filePageSize = 50;

export function DiffTab({ run }: { run: Run }) {
  const c = run.code;
  const diff = useAsync(
    async (signal) => {
      const data = await api.diff(run.id, signal);
      if (typeof data?.patch !== "string") throw new Error("The daemon returned an invalid diff.");
      return data;
    },
    [run.id],
    {
      enabled: !!c,
      resetKey: run.id,
    },
  );
  const patch = diff.data?.patch ?? "";
  const { files, marker } = useMemo(
    () => ({ files: parseDiff(patch), marker: /(?:^|\n)# orbit: diff incomplete:/.test(patch) }),
    [patch],
  );
  const [mode, setMode] = usePreference("orbit.diff", "unified", ["unified", "split"]);

  if (!c)
    return (
      <Empty title="No code snapshot" icon={<IconGit size={30} />}>
        {run.spec.project ? (
          <>
            The Run used <code>{run.spec.project}</code> without saving a project snapshot.
          </>
        ) : (
          "This Run was submitted without a project."
        )}
      </Empty>
    );
  if (diff.loading && !diff.data) return <Loading what="Loading diff" />;

  const incomplete = diff.data?.truncated || marker || files.some((f) => f.incomplete);
  const longLines = files.some((f) => f.longLines);
  const clean = !diff.error && !incomplete && !patch && !c.dirty && !c.changedFiles.length;
  const adds = files.reduce((a, f) => a + f.additions, 0);
  const dels = files.reduce((a, f) => a + f.deletions, 0);

  return (
    <section className="code-diff" aria-label="Code snapshot">
      <div className="toolbar">
        <IconGit size={14} />
        <span className="mono">
          {c.branch ?? "detached"} @ {c.commit?.slice(0, 12) ?? "no commits"}
        </span>
        {c.commit && <CopyButton text={c.commit} title="Copy commit" />}
        {files.length > 0 ? (
          <span className="faint">
            {incomplete ? "In preview" : "Uncommitted"}: {files.length}{" "}
            {files.length === 1 ? "file" : "files"} <Counts additions={adds} deletions={dels} />
          </span>
        ) : (
          clean && <span className="faint">working tree was clean</span>
        )}
        {files.length > 0 && (
          <>
            <div className="spacer" />
            <div className="seg">
              {(["unified", "split"] as const).map((m) => (
                <button
                  key={m}
                  type="button"
                  aria-pressed={mode === m}
                  className={mode === m ? "on" : ""}
                  onClick={() => setMode(m)}
                >
                  {m === "unified" ? "Unified" : "Split"}
                </button>
              ))}
            </div>
          </>
        )}
      </div>
      {Boolean(c.skippedSubmodules?.length) && (
        <div className="warnbox">
          Submodule contents are not snapshotted: {c.skippedSubmodules.join(", ")}
        </div>
      )}
      {(incomplete || longLines) && (
        <div className="warnbox" role="alert">
          {incomplete && "Incomplete diff. Files or lines may be missing. "}
          {longLines && `Long lines are limited to ${diffLineLimit} characters. `}
          Check <code>runs/{run.id}/code.diff</code> in the daemon’s data directory.
        </div>
      )}
      {clean ? (
        <Empty title="No uncommitted changes">
          <span>
            Snapshot of <code>{c.repo}</code>
            {c.commit && (
              <>
                {" "}
                at <code>{c.commit.slice(0, 12)}</code>
              </>
            )}
            .
          </span>
        </Empty>
      ) : !files.length ? (
        <Empty title={diff.error ? "Could not load diff" : "No diff available"}>
          <span role="alert">
            {diff.error ??
              (incomplete
                ? "No files could be previewed."
                : patch
                  ? "The saved patch could not be read."
                  : "The snapshot records changes, but no patch was returned.")}
          </span>
          <button
            type="button"
            className="btn sm"
            disabled={diff.loading}
            aria-busy={diff.loading}
            onClick={diff.reload}
          >
            {diff.loading ? "Retrying…" : "Retry diff"}
          </button>
        </Empty>
      ) : (
        <Patch key={run.id} files={files} patch={patch} split={mode === "split"} />
      )}
    </section>
  );
}

function Counts({ additions, deletions }: Pick<DiffFile, "additions" | "deletions">) {
  return (
    <span className="mono">
      <span className="adds">+{additions}</span> <span className="dels">−{deletions}</span>
    </span>
  );
}

function reveal(path: string) {
  const el = document.getElementById(`diff-${path}`);
  if (el instanceof HTMLDetailsElement) {
    el.open = true;
    el.scrollIntoView({ block: "start" });
  }
}

const Patch = memo(function Patch({
  files,
  patch,
  split,
}: {
  files: DiffFile[];
  patch: string;
  split: boolean;
}) {
  const target = safeDecode(useLocation().hash);
  const active = target ? files.find((f) => pathOf(f) === target) : files[0];
  const together = files.length <= 20 && files.reduce((sum, f) => sum + f.lines, 0) <= diffPageSize;
  const visible = together ? files : active ? [active] : [];
  useEffect(() => {
    if (target) reveal(target);
  }, [target]);

  return (
    <div className="split-pane">
      <FileList files={files} selected={active} />
      <div className="scroll diff-preview">
        {!active && (
          <div className="callout" role="alert">
            This file is not in the diff preview: <code>{target}</code>
          </div>
        )}
        {visible.map((file) => {
          const path = pathOf(file);
          return (
            <details key={path} id={`diff-${path}`} className="diff-file" open>
              <summary>
                <span className="mono">
                  {file.status === "renamed" ? `${file.oldPath} → ${path}` : path}
                </span>
                <span className="chip" style={{ color: STATUS[file.status][1] }}>
                  {file.status}
                </span>
                <Counts {...file} />
              </summary>
              {file.binary ? (
                <div className="card-b faint">Binary file</div>
              ) : file.lines ? (
                <FileBody file={file} patch={patch} split={split} />
              ) : (
                <div className="card-b faint">No text lines in this preview</div>
              )}
            </details>
          );
        })}
      </div>
    </div>
  );
});

function FileList({ files, selected }: { files: DiffFile[]; selected?: DiffFile }) {
  const [search, setSearch] = useState("");
  const [requested, setPage] = useState<number | null>(null);
  const needle = search.toLowerCase();
  const matches = needle ? files.filter((f) => pathOf(f).toLowerCase().includes(needle)) : files;
  const page =
    requested ?? (selected && !needle ? Math.floor(files.indexOf(selected) / filePageSize) + 1 : 1);
  const start = (page - 1) * filePageSize;
  const tree = useRef<HTMLElement>(null);
  return (
    <nav className="sidetree" aria-label="Changed files" ref={tree}>
      {files.length > filePageSize && (
        <input
          className="input"
          type="search"
          aria-label="Find changed file"
          placeholder="Find changed file"
          value={search}
          onChange={(event) => {
            setSearch(event.target.value);
            setPage(null);
          }}
        />
      )}
      <Pages
        page={page}
        count={matches.length}
        size={filePageSize}
        label="File"
        jump={(n) => {
          setPage(n);
          tree.current?.scrollTo(0, 0);
        }}
      />
      {!matches.length && <p role="status">No matching files.</p>}
      {matches.slice(start, start + filePageSize).map((f) => {
        const p = pathOf(f);
        const [s, col] = STATUS[f.status];
        return (
          <button
            key={p}
            type="button"
            className={`f${f === selected ? " on" : ""}`}
            aria-current={f === selected ? "true" : undefined}
            onClick={() => {
              if (!needle) setPage(null);
              setHash(encodeURIComponent(p));
              reveal(p);
            }}
            title={p}
          >
            <span className="mono" style={{ color: col, fontWeight: 600, width: 12 }}>
              {s}
            </span>
            <span className="grow ellipsis" dir="auto">
              {p}
            </span>
            <Counts {...f} />
          </button>
        );
      })}
    </nav>
  );
}

function Pages({
  page,
  count,
  size,
  label,
  jump,
}: {
  page: number;
  count: number;
  size: number;
  label: "File" | "Diff";
  jump: (n: number) => void;
}) {
  const pages = Math.ceil(count / size);
  if (pages <= 1) return null;
  return (
    <form
      className="diff-pages"
      aria-label={`${label} pages`}
      onSubmit={(event) => {
        event.preventDefault();
        jump(Number(new FormData(event.currentTarget).get("page")));
      }}
    >
      <button
        type="button"
        className="btn sm"
        aria-label={`Previous ${label.toLowerCase()} page`}
        disabled={page === 1}
        onClick={() => jump(page - 1)}
      >
        ‹
      </button>
      <input
        key={page}
        name="page"
        className="input"
        aria-label={`${label} page`}
        type="number"
        required
        min={1}
        max={pages}
        defaultValue={page}
      />
      <span> / {pages}</span>
      <button type="submit" className="btn sm">
        Go
      </button>
      <button
        type="button"
        className="btn sm"
        aria-label={`Next ${label.toLowerCase()} page`}
        disabled={page === pages}
        onClick={() => jump(page + 1)}
      >
        ›
      </button>
    </form>
  );
}

function FileBody({ file, patch, split }: { file: DiffFile; patch: string; split: boolean }) {
  const [requested, setPage] = useState(1);
  const { hunks, count, page } = useMemo(() => {
    const result = diffPage(patch, file, split, requested);
    // Pairing replacements can shorten the file when switching to split view.
    const page = Math.min(requested, Math.ceil(result.count / diffPageSize));
    return { page, ...(page === requested ? result : diffPage(patch, file, split, page)) };
  }, [patch, file, split, requested]);
  return (
    <>
      <Pages
        page={page}
        count={count}
        size={diffPageSize}
        label="Diff"
        jump={(n) => {
          setPage(n);
          reveal(pathOf(file));
        }}
      />
      <table className="diff-table">
        <colgroup>
          <col style={{ width: 52 }} />
          <col style={{ width: split ? undefined : 52 }} />
          <col style={{ width: split ? 52 : 22 }} />
          <col />
        </colgroup>
        {hunks.map((h, hi) => (
          <tbody key={String(hi)}>
            <tr className="hunk">
              <td colSpan={4}>{h.header}</td>
            </tr>
            {h.rows.map(({ left, right }, i) =>
              split ? (
                <tr key={String(i)}>
                  <Side line={left} number={left?.old} />
                  <Side line={right} number={right?.new} />
                </tr>
              ) : (
                <Unified key={String(i)} line={(left ?? right) as DiffLine} />
              ),
            )}
          </tbody>
        ))}
      </table>
    </>
  );
}

function Unified({ line }: { line: DiffLine }) {
  return (
    <tr className={line.type === "ctx" ? "" : line.type}>
      <td className="n">{line.old ?? ""}</td>
      <td className="n">{line.new ?? ""}</td>
      <td className="s">{line.type === "add" ? "+" : line.type === "del" ? "−" : ""}</td>
      <td>{line.text || " "}</td>
    </tr>
  );
}

function Side({ line, number }: { line: DiffLine | null; number?: number | null }) {
  const style = !line ? "blank" : line.type !== "ctx" ? line.type : "";
  return (
    <>
      <td className={`n ${style}`}>{number ?? ""}</td>
      <td className={style}>{line ? line.text || " " : ""}</td>
    </>
  );
}
