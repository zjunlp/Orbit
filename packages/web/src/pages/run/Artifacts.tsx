import { memo, useContext, useMemo, useState } from "react";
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
import { readRunFile } from "../../lib/run-file.ts";
import { useAsync } from "../../lib/use.ts";
import { RunReportQuery } from "./ReportLink.tsx";
import "./artifacts.css";

const IMG = /\.(png|jpe?g|gif|svg|webp)$/i;
const TEXT = /\.(txt|log|json|jsonl|csv|tsv|md|py|sh|ya?ml|toml|cfg|ini|out|err|html|xml)$/i;
const MAX_PREVIEW = 2 * 1024 * 1024;

// A capped ancestor listing may not contain any entries from the linked file's directory.
function linkedDirectory(path: string): string | null {
  const parts = path.split("/");
  if (
    parts.length < 2 ||
    path.includes("\\") ||
    path.includes("\0") ||
    /^[a-z]:/i.test(path) ||
    parts.some((part) => !part || part === "." || part === "..")
  )
    return null;
  const directory = parts.slice(0, -1).join("/");
  return directory.length <= 4096 ? directory : null;
}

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

export const ArtifactsTab = memo(function ArtifactsTab({
  run,
  artifacts,
  error,
  reload,
  loading,
}: {
  run: Run;
  artifacts: Artifacts | undefined;
  error?: string | null;
  reload?: () => void;
  loading?: boolean;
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
  const target = !file && sel && loc.hash && artifacts?.truncated ? linkedDirectory(sel) : null;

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
            <button
              type="button"
              className="btn sm"
              disabled={loading}
              aria-busy={loading}
              onClick={reload}
            >
              {loading ? "Retrying…" : "Retry listing"}
            </button>
          )}
        </div>
      )}
      {artifacts?.truncated && (
        <p className="artifact-notice">
          This listing reached a file or traversal limit, so a file missing here may still exist.
          Open a narrower directory to see its outputs.
          {target && target !== scope && (
            <Link href={artifactDirectoryHref(run.id, directoryQuery, target, loc.hash)}>
              Open containing directory
            </Link>
          )}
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
                  <a
                    className="btn sm"
                    href={fileUrl(run.id, file.path, true)}
                    download={file.path.split(/[\\/]/).at(-1)}
                  >
                    <IconDownload size={13} /> Download
                  </a>
                </div>
                <Preview
                  key={JSON.stringify([run.id, file.path, file.bytes, file.mtime])}
                  runId={run.id}
                  path={file.path}
                  size={file.bytes}
                />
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
});

const Preview = memo(function Preview({
  runId,
  path,
  size,
}: {
  runId: string;
  path: string;
  size: number;
}) {
  const [failed, setFailed] = useState(false);
  if (IMG.test(path)) {
    return failed ? (
      <PreviewError message="Could not load the image." retry={() => setFailed(false)} />
    ) : (
      <img src={fileUrl(runId, path)} alt={path} onError={() => setFailed(true)} />
    );
  }
  const isText = TEXT.test(path) || !/\.[a-z0-9]+$/i.test(path);
  if (!isText) return <Empty title="No preview for this file type">Use Open or Download.</Empty>;
  if (size > MAX_PREVIEW)
    return <Empty title="File too large to preview">{bytes(size)} — use Download.</Empty>;
  return <TextPreview runId={runId} path={path} />;
});

function PreviewError({ message, retry }: { message: string; retry: () => void }) {
  return (
    <Empty title="Could not load the file">
      <p role="alert">{message}</p>
      <button type="button" className="btn sm" onClick={retry}>
        Retry preview
      </button>
    </Empty>
  );
}

function TextPreview({ runId, path }: { runId: string; path: string }) {
  const {
    data: text,
    error,
    reload,
    loading,
  } = useAsync(
    (signal) => readRunFile(runId, path, "the file", MAX_PREVIEW, signal),
    [runId, path],
  );
  if (loading) return <Loading />;
  if (error || text === undefined)
    return <PreviewError message={error || "Preview unavailable."} retry={reload} />;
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
  // A very wide header can turn a few kilobytes of short rows into millions of padded cells.
  const cells = body.reduce((count, row) => count + Math.max(head.length, row.length), head.length);
  if (cells > 25_000) {
    return (
      <div>
        <p className="artifact-notice">Large table. Showing the file as plain text.</p>
        <pre>{text}</pre>
      </div>
    );
  }
  // Ragged rows are common in generated reports; padding keeps the columns under their headers.
  const rows = body.map((r) =>
    r.length < head.length ? [...r, ...head.slice(r.length).fill("")] : r,
  );
  return (
    <div style={{ overflow: "auto" }}>
      {body.length === 1000 && (
        <p className="artifact-notice">Table preview is limited to the first 1,000 rows.</p>
      )}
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
