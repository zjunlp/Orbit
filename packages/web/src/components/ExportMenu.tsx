import type { BenchReport } from "@zjunlp/orbit/contracts";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api } from "../lib/api.ts";
import {
  type ExportOptions,
  type ExportResponse,
  type ExportSource,
  exportFailure,
  exportReceipt,
  exportRequest,
  reportSelection,
  sourceError,
} from "./export-options.ts";
import { IconAlert, IconCheck, IconDownload, IconX } from "./icons.tsx";
import { CopyButton } from "./ui.tsx";
import "./export-menu.css";

export function ExportMenu({
  source,
  disabled,
  reason,
  primary = true,
}: {
  source: ExportSource;
  disabled?: boolean;
  reason?: string;
  primary?: boolean;
}) {
  const [snapshot, setSnapshot] = useState<ExportSource | null>(null);
  const error = sourceError(source);
  return (
    <>
      <button
        type="button"
        aria-haspopup="dialog"
        className={primary ? "btn primary" : "btn sm"}
        disabled={disabled || !!error}
        title={error ?? reason}
        onClick={() => setSnapshot(source)}
      >
        <IconDownload size={15} /> Export
      </button>
      {snapshot &&
        createPortal(
          <ExportDrawer source={snapshot} close={() => setSnapshot(null)} />,
          document.body,
        )}
    </>
  );
}

function ExportDrawer({ source, close }: { source: ExportSource; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const label = useId();
  const report = source.kind === "job" ? source.report : undefined;
  const [json, setJson] = useState(false);
  const [busy, setBusy] = useState(false);
  const [response, setResponse] = useState<ExportResponse>();
  const finished = response && response.status !== "rejected" ? response : undefined;
  const [options, setOptions] = useState<ExportOptions>({
    out: "",
    method: "",
    validOnly: true,
    format: "atif",
    reasoning: "summary",
    sensitiveText: "reject",
  });
  const { out, method, validOnly, format, reasoning, sensitiveText } = options;
  const methods =
    report?.methods.map((row) => row.method) ??
    (source.kind === "job" ? source.methods : undefined);
  const selection = useMemo(
    () => report && reportSelection(report, method, validOnly),
    [report, method, validOnly],
  );
  const tooLong = out.length > 4096;
  const invalidPath = out !== "" && (tooLong || !out.startsWith("/") || /^\/+$/u.test(out));
  function change(patch: Partial<ExportOptions>) {
    setOptions((previous) => ({ ...previous, ...patch }));
    setResponse(undefined);
  }
  useEffect(() => {
    const previous = document.activeElement;
    const element = dialog.current;
    element?.showModal();
    return () => {
      element?.close();
      if (previous instanceof HTMLElement) previous.focus({ preventScroll: true });
    };
  }, []);
  useEffect(() => {
    if (!busy) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [busy]);

  async function submit() {
    if (busy || json || finished || !out || invalidPath || selection?.blocked) return;
    // Disabling the focused submit button would hand keyboard shortcuts back to the page.
    dialog.current?.focus({ preventScroll: true });
    setBusy(true);
    setResponse(undefined);
    try {
      const result = await api.exportTrajectories(exportRequest(source, options));
      setResponse(exportReceipt(result));
    } catch (error) {
      setResponse(exportFailure(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <dialog
      ref={dialog}
      className="export-drawer"
      aria-labelledby={label}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) close();
      }}
      onKeyDown={(event) => event.stopPropagation()}
    >
      <header>
        <h2 id={label}>Export</h2>
        <button
          type="button"
          className="btn ghost icon"
          onClick={close}
          disabled={busy}
          aria-label="Close export"
        >
          <IconX />
        </button>
      </header>
      <div className="export-body">
        <ExportIdentity source={source} />
        {finished ? (
          <Receipt response={finished} out={out} />
        ) : (
          <>
            {report && (
              <div className="export-modes">
                <button
                  type="button"
                  aria-pressed={!json}
                  disabled={busy}
                  onClick={() => setJson(false)}
                >
                  Trajectories
                </button>
                <button
                  type="button"
                  aria-pressed={json}
                  disabled={busy}
                  onClick={() => setJson(true)}
                >
                  Report JSON
                </button>
              </div>
            )}
            {json && report ? (
              <ReportDownload report={report} />
            ) : (
              <form
                id={`${label}-export`}
                onSubmit={(event) => {
                  event.preventDefault();
                  void submit();
                }}
              >
                <fieldset disabled={busy}>
                  {source.kind === "job" && (
                    <>
                      {methods && methods.length > 1 && (
                        <label>
                          Method
                          <select
                            className="input"
                            data-native-select="true"
                            value={method}
                            onChange={(event) => change({ method: event.target.value })}
                          >
                            <option value="">All methods</option>
                            {methods.map((name) => (
                              <option value={name} key={name}>
                                {name}
                              </option>
                            ))}
                          </select>
                        </label>
                      )}
                      <label>
                        Scope
                        <select
                          className="input"
                          data-native-select="true"
                          value={validOnly ? "valid" : "all"}
                          onChange={(event) =>
                            change({ validOnly: event.target.value === "valid" })
                          }
                        >
                          <option value="valid">Valid trials only</option>
                          <option value="all">
                            {report ? "All solves adopted by this report" : "All current solves"}
                          </option>
                        </select>
                      </label>
                      {selection &&
                        (selection.blocked ? (
                          <div role="alert" className="errbox">
                            {selection.blocked}
                          </div>
                        ) : (
                          <p>
                            {selection.matches} matching{" "}
                            {selection.matches === 1 ? "trial" : "trials"} with a recorded solve
                            Run.
                          </p>
                        ))}
                    </>
                  )}
                  <label>
                    Format
                    <select
                      className="input"
                      data-native-select="true"
                      value={format}
                      onChange={(event) =>
                        change({ format: event.target.value === "atif" ? "atif" : "chat-jsonl" })
                      }
                    >
                      <option value="atif">ATIF package</option>
                      <option value="chat-jsonl">Chat JSONL</option>
                    </select>
                  </label>
                  <label>
                    New folder on the Orbit server
                    <input
                      className="input"
                      required
                      autoComplete="off"
                      spellCheck={false}
                      value={out}
                      placeholder="/absolute/path/new-folder"
                      aria-invalid={invalidPath}
                      aria-describedby={`${label}-path`}
                      onChange={(event) => change({ out: event.target.value })}
                    />
                  </label>
                  <p id={`${label}-path`} className={invalidPath ? "export-invalid" : ""}>
                    {tooLong
                      ? "Use a path up to 4,096 characters long."
                      : "Use an absolute path outside Orbit’s home and data folders. The parent folder must exist and the new folder must be unused."}
                  </p>
                  <details>
                    <summary>
                      {reasoning === "summary" ? "Reasoning summaries" : "No reasoning"} ·{" "}
                      {sensitiveText === "reject"
                        ? "Reject sensitive text"
                        : "Redact sensitive text"}
                    </summary>
                    <label>
                      Reasoning
                      <select
                        className="input"
                        data-native-select="true"
                        value={reasoning}
                        onChange={(event) =>
                          change({
                            reasoning: event.target.value === "summary" ? "summary" : "none",
                          })
                        }
                      >
                        <option value="summary">Summaries only</option>
                        <option value="none">Exclude reasoning</option>
                      </select>
                    </label>
                    <label>
                      Sensitive text
                      <select
                        className="input"
                        data-native-select="true"
                        value={sensitiveText}
                        onChange={(event) =>
                          change({
                            sensitiveText: event.target.value === "reject" ? "reject" : "redact",
                          })
                        }
                      >
                        <option value="reject">Reject export on detection</option>
                        <option value="redact">Omit matching text values</option>
                      </select>
                    </label>
                    <p>
                      Review the files before sharing. Scans can miss confidential content,
                      including images and audio.
                    </p>
                  </details>
                </fieldset>
              </form>
            )}
          </>
        )}
      </div>
      <footer>
        {!json &&
          !finished &&
          (response?.status === "rejected" ? (
            <div role="alert" className="errbox">
              {response.message}
            </div>
          ) : (
            <p role="status">
              {busy
                ? "Exporting to the server. Keep this page open until you receive a receipt."
                : "Keep this page open during export. The server checks cleanup, evidence and shared batches."}
            </p>
          ))}
        <div className="export-actions">
          <button type="button" className="btn" disabled={busy} onClick={close}>
            {finished || json ? "Close" : "Cancel"}
          </button>
          {!json && !finished && (
            <button
              type="submit"
              form={`${label}-export`}
              className="btn primary"
              disabled={busy || !out || invalidPath || !!selection?.blocked}
            >
              {busy ? "Exporting…" : "Export trajectories"}
            </button>
          )}
        </div>
      </footer>
    </dialog>
  );
}

function ExportIdentity({ source }: { source: ExportSource }) {
  if (source.kind === "runs") {
    const count = source.ids.size;
    return (
      <div className="export-source">
        <strong>
          {count} {count === 1 ? "Run" : "Runs"} selected
        </strong>
        <textarea
          className="mono"
          aria-label="Selected Run IDs"
          value={[...source.ids].join("\n")}
          readOnly
          rows={Math.min(count, 5)}
        />
        <p>Every selected Run must have a saved Agent trajectory. None will be skipped.</p>
      </div>
    );
  }
  const scope =
    source.kind === "job"
      ? source.report
        ? `Evaluation · Report r${source.report.revision}`
        : "Evaluation · Current solves"
      : source.kind === "run"
        ? "Run · Full trajectory"
        : "Trial · Current solve";
  return (
    <div className="export-source">
      <strong>{scope}</strong>
      <span className="mono">{source.id}</span>
    </div>
  );
}

function ReportDownload({ report }: { report: BenchReport }) {
  const [href, setHref] = useState("");
  useEffect(() => {
    const url = URL.createObjectURL(
      new Blob([JSON.stringify(report)], { type: "application/json" }),
    );
    setHref(url);
    return () => URL.revokeObjectURL(url);
  }, [report]);
  const name = `orbit-${report.jobId.replace(/[^\w.-]/g, "_")}-report-r${report.revision}.json`;
  return (
    <div className="export-result">
      <strong>Browser download</strong>
      <p>
        The complete report includes scores, trial verdicts and Run IDs for all methods. Trajectory
        filters do not apply.
      </p>
      <code>{name}</code>
      {href && (
        <a className="btn primary" download={name} href={href}>
          <IconDownload size={15} /> Download report JSON
        </a>
      )}
    </div>
  );
}

function Receipt({ response, out }: { response: ExportResponse; out: string }) {
  const saved = response.status === "saved" ? response.receipt : undefined;
  const manifest = saved?.manifest ?? `${out.replace(/\/+$/, "")}/manifest.json`;
  return (
    <div className="export-result" role="status">
      {response.status === "saved" ? (
        <>
          <strong>
            <IconCheck /> Saved to the Orbit server
          </strong>
          <p>
            {response.receipt.runs} {response.receipt.runs === 1 ? "Run" : "Runs"} ·{" "}
            {response.receipt.files} {response.receipt.files === 1 ? "file" : "files"}
            {response.receipt.redactions !== undefined &&
              ` · ${response.receipt.redactions} text omissions`}
          </p>
          <code>{response.receipt.out}</code>
        </>
      ) : (
        <>
          <strong>
            <IconAlert /> Result unknown
          </strong>
          <p>{response.message}</p>
          <p>
            Use a terminal on the Orbit server to check the manifest and confirm the source and
            filters before retrying. Orbit will not retry or overwrite the folder.
          </p>
        </>
      )}
      <code>{manifest}</code>
      <CopyButton text={manifest} label="Copy manifest path" />
    </div>
  );
}
