import { useContext, useEffect, useMemo, useState } from "react";
import {
  IconDownload,
  IconExternal,
  IconFile,
  IconFolder,
  IconImage,
} from "../../components/icons.tsx";
import { Empty, Link, Loading } from "../../components/ui.tsx";
import { type Artifacts, fileUrl, type Run } from "../../lib/api.ts";
import { parseDelimited } from "../../lib/csv.ts";
import { ago, bytes, isActive } from "../../lib/format.ts";
import { safeDecode, setHash, useLocation } from "../../lib/router.ts";
import { RunReportQuery } from "./ReportLink.tsx";
import "./artifacts.css";

const IMG = /\.(png|jpe?g|gif|svg|webp)$/i;
const TEXT = /\.(txt|log|json|jsonl|csv|tsv|md|py|sh|ya?ml|toml|cfg|ini|out|err|html|xml)$/i;
const MAX_PREVIEW = 2 * 1024 * 1024;

export function artifactDirectoryHref(
  runId: string,
  query: URLSearchParams,
  path: string,
  hash = "",
): string {
  const next = new URLSearchParams(query);
  next.set("tab", "artifacts");
  if (path) next.set("path", path);
  else next.delete("path");
  return `/runs/${encodeURIComponent(runId)}?${next}${hash ? `#${hash}` : ""}`;
}

export function ArtifactsTab({
  run,
  artifacts,
  error,
  reload,
}: {
  run: Run;
  artifacts: Artifacts | undefined;
  error?: string | null;
  reload?: () => void;
}) {
  const loc = useLocation();
  const directoryQuery = useContext(RunReportQuery) ?? loc.query;
  const scope = loc.query.get("path") ?? "";
  const files = useMemo(
    () => (artifacts?.files ?? []).filter((file) => !scope || file.path.startsWith(`${scope}/`)),
    [artifacts, scope],
  );
  const byPath = useMemo(() => new Map(files.map((f) => [f.path, f])), [files]);
  const sel =
    safeDecode(loc.hash) ||
    files.find((f) => IMG.test(f.path) || /result|summary|metrics/i.test(f.path))?.path ||
    files[0]?.path;
  const file = sel ? byPath.get(sel) : undefined;

  const tree = useMemo(() => {
    const rows: { path: string; depth: number; dir: boolean; name: string }[] = [];
    const seen = new Set<string>();
    for (const f of [...files].sort((a, b) => a.path.localeCompare(b.path))) {
      // An older Windows daemon may still send backslash paths; split on either separator so the
      // tree renders, while the untouched path keeps working as the preview URL.
      const parts = (scope ? f.path.slice(scope.length + 1) : f.path).split(/[\\/]/);
      for (let i = 0; i < parts.length - 1; i++) {
        const d = [scope, ...parts.slice(0, i + 1)].filter(Boolean).join("/");
        if (!seen.has(d)) {
          seen.add(d);
          rows.push({ path: d, depth: i, dir: true, name: parts[i] as string });
        }
      }
      rows.push({
        path: f.path,
        depth: parts.length - 1,
        dir: false,
        name: parts[parts.length - 1] as string,
      });
    }
    return rows;
  }, [files, scope]);

  const total = files.reduce((a, f) => a + f.bytes, 0);
  return (
    <section className="artifact-browser">
      <nav className="artifact-scope" aria-label="Artifact directory">
        <Link href={artifactDirectoryHref(run.id, directoryQuery, "", loc.hash)}>
          <IconFolder size={14} /> All outputs
        </Link>
        {scope
          .split("/")
          .filter(Boolean)
          .map((part, index, parts) => (
            <span key={parts.slice(0, index + 1).join("/")}>
              <span aria-hidden="true">/</span>
              {index === parts.length - 1 ? (
                <strong aria-current="page">{part}</strong>
              ) : (
                <Link
                  href={artifactDirectoryHref(
                    run.id,
                    directoryQuery,
                    parts.slice(0, index + 1).join("/"),
                    loc.hash,
                  )}
                >
                  {part}
                </Link>
              )}
            </span>
          ))}
      </nav>
      {error && (
        <div className="artifact-notice" role="alert">
          {error} {artifacts && "Showing the last loaded listing."}
          {reload && (
            <button type="button" className="btn sm" onClick={reload}>
              Retry listing
            </button>
          )}
        </div>
      )}
      {artifacts?.truncated && (
        <p className="artifact-notice">
          This listing reached a file or traversal limit. Open a narrower directory to see its
          outputs; a file missing here may still exist.
        </p>
      )}
      {!artifacts ? (
        error ? (
          <Empty title="Could not load this directory">Choose a parent directory or retry.</Empty>
        ) : (
          <Loading what="Loading artifacts" />
        )
      ) : !files.length ? (
        <Empty
          title={
            artifacts.truncated
              ? "No files shown in this directory"
              : scope
                ? "No outputs in this directory"
                : isActive(run.state)
                  ? "No outputs yet"
                  : "No outputs"
          }
          icon={<IconFolder size={30} />}
        >
          <p>
            {scope ? (
              <>
                Browsing <code>{scope}</code> relative to this Run's output root. The directory may
                be empty or not created yet.
              </>
            ) : (
              <>
                Files written to <code>$ORBIT_OUTPUT</code> (<code>/orbit/output</code>) inside the
                container are kept here after the run.
              </>
            )}
          </p>
        </Empty>
      ) : (
        <div className="split-pane">
          <div className="sidetree">
            <div className="faint" style={{ padding: "4px 8px 8px", fontSize: 12 }}>
              {files.length} files · {bytes(total)}
              {artifacts.truncated && " (list truncated)"}
            </div>
            {tree.map((r) =>
              r.dir ? (
                <Link
                  key={`d:${r.path}`}
                  className="f"
                  title={r.path}
                  href={artifactDirectoryHref(run.id, directoryQuery, r.path)}
                  style={{ paddingLeft: 8 + r.depth * 14 }}
                >
                  <IconFolder size={13} /> {r.name}
                </Link>
              ) : (
                <button
                  type="button"
                  key={r.path}
                  className={`f${r.path === sel ? " on" : ""}`}
                  title={r.path}
                  style={{ paddingLeft: 8 + r.depth * 14 }}
                  onClick={() => setHash(encodeURIComponent(r.path))}
                >
                  {IMG.test(r.name) ? <IconImage size={13} /> : <IconFile size={13} />}
                  <span className="grow ellipsis">{r.name}</span>
                  <span className="faint num" style={{ fontSize: 11 }}>
                    {bytes(byPath.get(r.path)?.bytes ?? 0)}
                  </span>
                </button>
              ),
            )}
          </div>
          <div className="preview">
            {file ? (
              <>
                <div className="toolbar">
                  <span className="mono">{file.path}</span>
                  <span className="faint">
                    {bytes(file.bytes)} · modified {ago(file.mtime)}
                  </span>
                  <div className="spacer" />
                  <a
                    className="btn sm"
                    href={fileUrl(run.id, file.path)}
                    target="_blank"
                    rel="noreferrer"
                  >
                    <IconExternal size={13} /> Open
                  </a>
                  <a className="btn sm" href={fileUrl(run.id, file.path, true)}>
                    <IconDownload size={13} /> Download
                  </a>
                </div>
                <Preview runId={run.id} path={file.path} size={file.bytes} mtime={file.mtime} />
              </>
            ) : (
              <Empty title={loc.hash ? "File not in this listing" : "Select a file"}>
                {loc.hash && (
                  <p>
                    The selected file is outside this directory, no longer present, or beyond the
                    listing limit. Select a listed file or open a parent directory.
                  </p>
                )}
              </Empty>
            )}
          </div>
        </div>
      )}
    </section>
  );
}

function Preview({
  runId,
  path,
  size,
  mtime,
}: {
  runId: string;
  path: string;
  size: number;
  mtime: string;
}) {
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const isText = TEXT.test(path) || !/\.[a-z0-9]+$/i.test(path);
  // A new file starts from a blank preview; a polled change to the same file refreshes in place.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset only when the file changes
  useEffect(() => {
    setText(null);
    setError(null);
  }, [runId, path]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: size and mtime mark new content
  useEffect(() => {
    if (!isText || size > MAX_PREVIEW || IMG.test(path)) return;
    let live = true;
    fetch(fileUrl(runId, path))
      .then(async (r) => {
        if (!r.ok) throw new Error(`${r.status} ${r.statusText}`);
        return r.text();
      })
      .then(
        (t) => {
          if (!live) return;
          setText(t);
          setError(null);
        },
        (e: Error) => live && setError(e.message),
      );
    return () => {
      live = false;
    };
  }, [runId, path, size, mtime, isText]);

  if (IMG.test(path)) return <img src={fileUrl(runId, path)} alt={path} />;
  if (!isText) return <Empty title="No preview for this file type">Use Open or Download.</Empty>;
  if (size > MAX_PREVIEW)
    return <Empty title="File too large to preview">{bytes(size)} — use Download.</Empty>;
  if (text === null)
    return error ? <Empty title="Could not load the file">{error}</Empty> : <Loading />;
  if (/\.json$/i.test(path)) {
    try {
      return <pre>{JSON.stringify(JSON.parse(text), null, 2)}</pre>;
    } catch {
      /* fall through */
    }
  }
  if (/\.(csv|tsv)$/i.test(path))
    return <Csv text={text} sep={/\.tsv$/i.test(path) ? "\t" : ","} />;
  return <pre>{text}</pre>;
}

export function Csv({ text, sep }: { text: string; sep: string }) {
  const [head = [], ...body] = parseDelimited(text, sep);
  // Ragged rows are common in generated reports; padding keeps the columns under their headers.
  const rows = body.map((r) =>
    r.length < head.length ? [...r, ...head.slice(r.length).fill("")] : r,
  );
  return (
    <div style={{ overflow: "auto" }}>
      <table className="table compact csv">
        <thead>
          <tr>
            {head.map((h, i) => (
              <th key={String(i)}>{h}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={String(i)}>
              {r.map((c, j) => (
                <td key={String(j)}>{c}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
