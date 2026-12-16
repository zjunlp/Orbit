import type { DoctorReport, Run } from "@zjunlp/orbit/contracts";
import { useEffect, useId, useRef, useState } from "react";
import { IconCopy } from "../../components/icons.tsx";
import { CopyButton, Link } from "../../components/ui.tsx";
import { api } from "../../lib/api.ts";
import { cliCommand, launchJson, shellQuote } from "../../lib/format.ts";
import "./launch-export.css";

export function LaunchExport({ run }: { run: Run }) {
  const [opened, setOpened] = useState(false);
  return (
    <>
      <button type="button" className="btn sm" onClick={() => setOpened(true)}>
        <IconCopy size={13} /> Reuse setup
      </button>
      {opened && <LaunchExportDialog key={run.id} run={run} onClose={() => setOpened(false)} />}
    </>
  );
}

function LaunchExportDialog({ run, onClose }: { run: Run; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const label = useId();
  const [check, setCheck] = useState(true);
  const [snapshot] = useState(() => structuredClone(run));
  const json = launchJson(snapshot);
  const command = cliCommand(snapshot, check);
  const filename = `orbit-${snapshot.id}.json`;
  const [download, setDownload] = useState("");
  useEffect(() => {
    const url = URL.createObjectURL(new Blob([`${json}\n`], { type: "application/json" }));
    setDownload(url);
    return () => URL.revokeObjectURL(url);
  }, [json]);
  useEffect(() => {
    const previous = document.activeElement;
    const element = dialog.current;
    element?.showModal();
    return () => {
      element?.close();
      if (previous instanceof HTMLElement) previous.focus();
    };
  }, []);
  const oversized = new TextEncoder().encode(json).length + 1 > 1024 * 1024;
  const shorten = (value: string) =>
    value.length > 24000 ? `${value.slice(0, 24000)}\n… Preview shortened.` : value;
  const spec = snapshot.spec;
  const fileCommand = shellQuote([
    "orbit",
    "submit",
    filename,
    ...(snapshot.folder ? ["--folder", snapshot.folder] : []),
    "--check",
  ]);
  return (
    <dialog
      ref={dialog}
      className="dialog launch-export"
      aria-labelledby={label}
      onCancel={onClose}
      onKeyDown={(event) => event.stopPropagation()}
    >
      <div className="dialog-h" id={label}>
        Reuse this Run's setup
      </div>
      <div className="dialog-b">
        <p>Keep the full saved configuration, including services and resource requests.</p>
        {spec.warm !== undefined && (
          <p className="callout warn">
            Warm has been retired. This historical configuration can be exported for inspection, but
            cannot be resubmitted.
          </p>
        )}
        <div className="launch-export-summary">
          <span className="badge">{spec.backend === "process" ? "Native process" : "Docker"}</span>
          <span>
            {spec.services.length} service container{spec.services.length === 1 ? "" : "s"}
          </span>
          <span>Folder: {snapshot.folder || "Unfiled"}</span>
        </div>
        <p className="muted">
          Paths and credential profiles refer to the destination daemon. A new Run uses the current
          project and mounted files; this does not restore the previous container or its outputs.
          Pass-through credentials are referenced by name only.
        </p>
        {spec.tags.job && spec.tags.trial && spec.tags.phase && (
          <p className="callout">
            This creates a standalone Run, not a new benchmark evaluation.{" "}
            <Link href={`/bench/new?from=${encodeURIComponent(spec.tags.job)}`}>
              Copy evaluation setup
            </Link>
          </p>
        )}
        {spec.warm === undefined && !oversized && <RunChecks run={snapshot} />}
        <label className="launch-export-field">
          Command action
          <select
            className="input"
            data-native-select="true"
            value={check ? "check" : "launch"}
            onChange={(event) => setCheck(event.target.value === "check")}
          >
            <option value="check">Check setup without starting</option>
            <option value="launch" disabled={spec.warm !== undefined}>
              Create a new Run
            </option>
          </select>
        </label>
        <p className="muted">
          Copying or downloading does not start work. Run the command in a POSIX shell with an Orbit
          CLI that supports <code>orbit submit</code>.
        </p>
        {oversized ? (
          <p className="callout" role="alert">
            This configuration exceeds the CLI's 1 MiB input limit. Download the JSON to review and
            reduce it before submitting.
          </p>
        ) : (
          <>
            <label className="launch-export-field">
              {check ? "Check command" : "Launch command"}
              <textarea
                className="input mono launch-export-preview"
                aria-label="Reusable setup command"
                readOnly
                spellCheck={false}
                value={shorten(command)}
              />
            </label>
            <CopyButton
              text={command}
              label={check ? "Copy check command" : "Copy launch command"}
            />
            {command.length > 24000 && (
              <p className="faint">Preview shortened. Copy includes the full command.</p>
            )}
          </>
        )}
        <details>
          <summary>Review configuration JSON</summary>
          <textarea
            className="input mono launch-export-preview"
            aria-label="Run configuration JSON"
            readOnly
            spellCheck={false}
            value={shorten(json)}
          />
          <CopyButton text={json} label="Copy configuration JSON" />
          {json.length > 24000 && (
            <p className="faint">Preview shortened. Copy and download include the full JSON.</p>
          )}
        </details>
        <div className="launch-export-download">
          {download && (
            <a className="btn sm" href={download} download={filename}>
              Download JSON
            </a>
          )}
          <span className="muted">For editing or reuse from a file:</span>
          <code>{fileCommand}</code>
        </div>
      </div>
      <div className="dialog-f">
        <button type="button" className="btn" onClick={onClose}>
          Close
        </button>
      </div>
    </dialog>
  );
}

function RunChecks({ run }: { run: Run }) {
  const pending = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<DoctorReport>();
  const [error, setError] = useState("");
  useEffect(() => () => pending.current?.abort(), []);
  async function check() {
    if (pending.current) return;
    pending.current = new AbortController();
    setBusy(true);
    setError("");
    try {
      setResult(await api.checkRun(run.spec, pending.current.signal));
    } catch (error) {
      setError((error as Error).message);
    } finally {
      pending.current = null;
      setBusy(false);
    }
  }
  return (
    <section className="run-preflight" aria-label="Run preflight">
      <div>
        <button className="btn sm" type="button" aria-disabled={busy} onClick={check}>
          {busy ? "Checking…" : "Check setup"}
        </button>
        <span className="muted">Check the saved spec on this server without starting a Run.</span>
      </div>
      <div aria-live="polite">
        {error && (
          <div role="alert" className="errbox">
            {error}
          </div>
        )}
        {result && (
          <details open={!result.ok || result.checks.some((entry) => entry.warn)}>
            <summary>
              {error ? "Previous check" : "Server checks"} · {result.ok ? "Passed" : "Blocked"} ·{" "}
              {result.checks.length} checks
              {result.checks.some((entry) => entry.warn) && " · Warnings"}
            </summary>
            <ul>
              {result.checks.map((entry) => (
                <li key={`${entry.name}-${entry.detail}`}>
                  <b className={!entry.ok ? "check-failed" : entry.warn ? "warn-text" : ""}>
                    {!entry.ok ? "Failed" : entry.warn ? "Warning" : "Passed"}
                  </b>{" "}
                  {entry.name} · {entry.detail}
                </li>
              ))}
            </ul>
          </details>
        )}
      </div>
    </section>
  );
}
