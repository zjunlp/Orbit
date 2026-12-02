import type { Run, WarmBundleExportResult, WarmStep } from "@zjunlp/orbit/contracts";
import { useEffect, useRef, useState } from "react";
import { IconDownload } from "../../components/icons.tsx";
import { CopyButton, Link, toast } from "../../components/ui.tsx";
import { api } from "../../lib/api.ts";
import { bytes, dateTime } from "../../lib/format.ts";
import { capturedCandidateHref } from "../bench/candidate-draft.ts";

interface CaptureDraft {
  path: string;
  out: string;
  expectedDigest: string;
  result?: WarmBundleExportResult;
}
const fresh: CaptureDraft = { path: "bundle", out: "", expectedDigest: "" };
export function restoreCaptureDraft(key: string, storage?: Pick<Storage, "getItem">): CaptureDraft {
  try {
    const value = JSON.parse(
      (storage ?? sessionStorage).getItem(key) ?? "null",
    ) as CaptureDraft | null;
    if (
      value &&
      [value.path, value.out, value.expectedDigest].every((v) => typeof v === "string")
    ) {
      const result = value.result;
      const valid =
        result?.version === 1 &&
        key === `orbit:warm:capture:${result.runId}:${result.requestId}` &&
        [result.path, result.out, result.directory, result.manifest, result.capturedAt].every(
          (v) => typeof v === "string",
        ) &&
        result.path === (value.path.trim() || "bundle") &&
        result.out.startsWith("/") &&
        result.out
          .split("/")
          .slice(1)
          .every((part) => part && part !== "." && part !== "..") &&
        result.directory === `${result.out}/bundle` &&
        result.manifest === `${result.out}/export.json` &&
        Number.isFinite(Date.parse(result.capturedAt)) &&
        /^[a-f0-9]{64}$/.test(result.bundleDigest) &&
        (!value.expectedDigest.trim() || result.bundleDigest === value.expectedDigest.trim()) &&
        Number.isSafeInteger(result.files) &&
        result.files > 0 &&
        Number.isSafeInteger(result.bytes) &&
        result.bytes >= 0;
      return { ...value, result: valid ? result : undefined };
    }
  } catch {
    // A capture remains recorded by the daemon when browser storage is unavailable.
  }
  return { ...fresh };
}
function sameDraft(a: CaptureDraft, b: CaptureDraft): boolean {
  return a.path === b.path && a.out === b.out && a.expectedDigest === b.expectedDigest;
}
export function persistCaptureCompletion(
  key: string,
  submitted: CaptureDraft,
  result: WarmBundleExportResult,
  storage?: Pick<Storage, "getItem" | "setItem">,
): boolean {
  try {
    const target = storage ?? sessionStorage;
    const current = JSON.parse(target.getItem(key) ?? "null") as CaptureDraft | null;
    if (!current || !sameDraft(current, submitted)) return false;
    target.setItem(key, JSON.stringify({ ...current, result }));
    return true;
  } catch {
    return false;
  }
}

export function CandidateExport({
  run,
  step,
  disabled,
  statusUnavailable = false,
}: {
  run: Run;
  step: WarmStep;
  disabled: boolean;
  statusUnavailable?: boolean;
}) {
  const key = `orbit:warm:capture:${run.id}:${step.requestId}`;
  const [draft, setDraft] = useState<CaptureDraft>(() => restoreCaptureDraft(key));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submitting = useRef(false);
  const mounted = useRef(true);
  const current = useRef(draft);
  current.current = draft;
  useEffect(() => {
    mounted.current = true;
    const completion = () => {
      const saved = restoreCaptureDraft(key);
      if (sameDraft(current.current, saved)) setDraft(saved);
    };
    window.addEventListener("orbit-warm-capture", completion);
    return () => {
      mounted.current = false;
      window.removeEventListener("orbit-warm-capture", completion);
    };
  }, [key]);
  useEffect(() => {
    try {
      sessionStorage.setItem(key, JSON.stringify(draft));
    } catch {
      // The exported directory and daemon event are the durable receipt.
    }
  }, [key, draft]);
  const update = (field: "path" | "out" | "expectedDigest", value: string) => {
    setDraft({ ...draft, [field]: value, result: undefined });
    setError(null);
  };
  const terminal = ["succeeded", "failed", "cancelled", "lost"].includes(run.state);
  const blocked = statusUnavailable
    ? "Refresh the environment status before saving a candidate."
    : run.remote
      ? "Candidate capture is available for local warm environments."
      : run.state === "lost" || run.warm?.steps.some((item) => item.state === "lost")
        ? "This environment has an uncertain command outcome and cannot capture bundles."
        : run.warm?.steps.some((item) => item.state === "pending" || item.state === "running")
          ? "Wait for the current command to finish before saving."
          : terminal && run.cleanup !== "done"
            ? "Wait until container cleanup is confirmed before saving."
            : !terminal &&
                (run.state !== "running" ||
                  !run.warm?.readyAt ||
                  !run.containerId ||
                  run.stopRequested ||
                  run.warm?.closing)
              ? "Wait for the environment to become idle, or finish closing with cleanup confirmed."
              : disabled
                ? "Wait for the current operation to finish."
                : null;
  const result = draft.result;
  return (
    <details className="warm-capture">
      <summary>
        <IconDownload size={14} /> Save candidate bundle
      </summary>
      <div className="warm-capture-body">
        <p>
          Save a separate copy of an instruction bundle from this command's output. Later commands
          in this environment can continue without changing that copy.
        </p>
        {result ? (
          <CandidateReceipt
            result={result}
            onAnother={() => setDraft({ ...draft, out: "", result: undefined })}
          />
        ) : (
          <form
            onSubmit={async (event) => {
              event.preventDefault();
              if (blocked || submitting.current) return;
              submitting.current = true;
              setBusy(true);
              setError(null);
              const submitted = { ...draft };
              try {
                const captured = await api.exportWarmBundle(run.id, step.requestId, {
                  path: submitted.path.trim() || "bundle",
                  out: submitted.out.trim(),
                  ...(submitted.expectedDigest.trim()
                    ? { expectedDigest: submitted.expectedDigest.trim() }
                    : {}),
                });
                persistCaptureCompletion(key, submitted, captured);
                window.dispatchEvent(new Event("orbit-warm-capture"));
                if (mounted.current)
                  setDraft((value) =>
                    sameDraft(value, submitted) ? { ...value, result: captured } : value,
                  );
                else toast(`Candidate saved to ${captured.directory}`);
              } catch (cause) {
                if (mounted.current) setError((cause as Error).message);
                else toast(`Candidate capture was not confirmed: ${(cause as Error).message}`);
              } finally {
                submitting.current = false;
                if (mounted.current) setBusy(false);
              }
            }}
          >
            <fieldset disabled={busy} className="warm-capture-fields">
              <label>
                Bundle folder within this command's output
                <input
                  className="input"
                  aria-label="Candidate bundle folder"
                  value={draft.path}
                  onChange={(event) => update("path", event.target.value)}
                  placeholder="bundle"
                />
              </label>
              <label>
                New directory on the daemon machine
                <input
                  className="input"
                  aria-label="Candidate destination directory"
                  required
                  value={draft.out}
                  onChange={(event) => update("out", event.target.value)}
                  placeholder="/data/candidates/candidate-a"
                />
              </label>
              <small>
                The parent directory must exist. Orbit creates a new directory outside its home and
                data directories; existing files are never overwritten.
              </small>
              <details>
                <summary>Expected digest</summary>
                <label>
                  Require a known method bundle digest (optional)
                  <input
                    className="input mono"
                    aria-label="Expected candidate digest"
                    pattern="[a-f0-9]{64}"
                    maxLength={64}
                    value={draft.expectedDigest}
                    onChange={(event) => update("expectedDigest", event.target.value)}
                  />
                </label>
              </details>
              {blocked && <p role="status">{blocked}</p>}
              {error && (
                <div className="callout" role="alert">
                  {error}
                  <p>
                    A copy may already exist if the response was interrupted. Use Recover saved copy
                    to check that directory before trying to save again.
                  </p>
                </div>
              )}
              <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
                <button
                  className="btn primary"
                  type="submit"
                  disabled={Boolean(blocked) || busy || !draft.out.trim()}
                >
                  {busy ? "Saving candidate…" : "Save independent copy"}
                </button>
                <button
                  className="btn"
                  type="button"
                  disabled={busy || !draft.out.trim()}
                  onClick={() =>
                    window.dispatchEvent(
                      new CustomEvent("orbit-warm-recover", {
                        detail: { runId: run.id, requestId: step.requestId, out: draft.out.trim() },
                      }),
                    )
                  }
                >
                  Recover saved copy
                </button>
              </div>
            </fieldset>
          </form>
        )}
        <small>
          Earlier step files can change during later commands. Save each candidate after its command
          finishes; Orbit reads and checks the current content when saving.
        </small>
      </div>
    </details>
  );
}

export function CandidateReceipt({
  result,
  title = "Candidate saved",
  onAnother,
}: {
  result: WarmBundleExportResult;
  title?: string;
  onAnother?: () => void;
}) {
  return (
    <section className="warm-capture-result" aria-label="Saved candidate bundle">
      <strong>{title}</strong>
      <span>
        {result.files} files · {bytes(result.bytes)} · captured {dateTime(result.capturedAt)}
      </span>
      <div className="warm-capture-value">
        <span>Bundle directory for evaluation</span>
        <span className="warm-capture-copy">
          <code>{result.directory}</code>
          <CopyButton text={result.directory} label="bundle directory" />
        </span>
      </div>
      <div className="warm-capture-value">
        <span>Method bundle digest</span>
        <span className="warm-capture-copy">
          <code>{result.bundleDigest}</code>
          <CopyButton text={result.bundleDigest} label="bundle digest" />
        </span>
      </div>
      <p>
        Configure an independent evaluation using this directory. Choose a CLI Agent, benchmark and
        frozen task partition, then review before starting.
      </p>
      <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
        <Link className="btn primary" href={capturedCandidateHref(result)}>
          Open evaluation setup
        </Link>
        {onAnother && (
          <button className="btn" type="button" onClick={onAnother}>
            Save another copy
          </button>
        )}
      </div>
      <small>
        Receipt: <code>{result.manifest}</code>. This capture records the content at the displayed
        time; it is not an independent evaluation or promotion decision.
      </small>
    </section>
  );
}
