import type {
  BenchJob,
  BenchJobSubmissionInput,
  CalibrationRequestInput,
} from "@zjunlp/orbit/contracts";
import { useEffect, useRef, useState } from "react";
import { CopyButton, Link } from "../../components/ui.tsx";
import { api, HttpError } from "../../lib/api.ts";
import { dateTime, jobPath } from "../../lib/format.ts";
import { navigate, setQuery } from "../../lib/router.ts";
import { useAsync } from "../../lib/use.ts";
import {
  freezeCalibrationSubmission,
  freezeSubmission,
  frozenCalibrationSubmission,
  frozenSubmission,
  persistSubmission,
  rememberSubmissionJob,
  restoreSubmission,
  type SubmissionDraft,
  submissionQuery,
} from "./submission-draft.ts";

interface SubmissionProgress {
  draft: SubmissionDraft;
  saved: boolean;
  pending: boolean;
  error?: string;
  conflict?: boolean;
}

function currentRequest(requestId: string): boolean {
  return (
    ["/bench/new", "/benchmarks"].includes(location.pathname) &&
    submissionQuery(new URLSearchParams(location.search)).requestId === requestId
  );
}

function matchesCalibration(job: BenchJob, request: CalibrationRequestInput, id: string): boolean {
  return (
    job.submission?.requestId === id.toLowerCase() &&
    job.spec.benchmark === request.benchmark &&
    Boolean(job.spec.calibration) &&
    ("policyRef" in request
      ? job.spec.calibration?.mode === "policy" &&
        job.spec.methods.some((method) => method.policyRef === request.policyRef)
      : job.spec.calibration?.mode !== "policy")
  );
}

export function useSubmissionFlow() {
  const [progress, setProgress] = useState<SubmissionProgress | null>(null);
  const pending = useRef(new Set<string>());
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const send = async (draft: SubmissionDraft, stored?: SubmissionDraft) => {
    const requestId = draft.requestId;
    if (draft.jobId || stored?.jobId || pending.current.has(requestId)) return;
    const body = frozenSubmission(draft);
    const calibration = body ? undefined : frozenCalibrationSubmission(draft);
    if (!body && !calibration) return;
    const saved = stored?.snapshot === draft.snapshot;
    pending.current.add(requestId);
    setProgress({ draft, saved, pending: true });
    let observedJobId: string | undefined;
    try {
      const job = calibration
        ? await api.benchCalibrate(calibration)
        : body && (await api.benchSubmit(body.spec, body.folder));
      if (!job) return;
      observedJobId = job.id;
      rememberSubmissionJob(requestId, job.id, draft);
      if (mounted.current && currentRequest(requestId)) setQuery({ requestJob: job.id });
      if (calibration && !matchesCalibration(job, calibration, requestId))
        throw new Error(
          "The returned Job does not match this calibration request. Check the saved result before proceeding.",
        );
      if (mounted.current)
        setProgress((current) =>
          current?.draft.requestId === requestId
            ? {
                ...current,
                draft: { ...current.draft, jobId: job.id },
                pending: false,
              }
            : current,
        );
      if (mounted.current && currentRequest(requestId)) navigate(jobPath(job.id));
    } catch (error) {
      if (mounted.current)
        setProgress((current) =>
          current?.draft.requestId === requestId
            ? {
                draft: { ...draft, jobId: observedJobId ?? restoreSubmission(requestId)?.jobId },
                saved,
                pending: false,
                error: error instanceof Error ? error.message : String(error),
                conflict: error instanceof HttpError && error.status === 409,
              }
            : current,
        );
    } finally {
      pending.current.delete(requestId);
    }
  };
  const beginDraft = (freeze: (id: string, href: string) => SubmissionDraft) => {
    if (new URLSearchParams(location.search).has("requestId"))
      throw new Error("Check the existing evaluation request before starting another.");
    if (!globalThis.crypto?.randomUUID)
      throw new Error("Open Orbit using HTTPS or localhost to create a recoverable request.");
    const requestId = crypto.randomUUID();
    const returnHref = location.pathname + location.search + location.hash;
    const draft = freeze(requestId, returnHref);
    const saved = persistSubmission(draft);
    setQuery({ requestId, requestJob: null });
    void send(draft, saved ? draft : undefined);
  };
  return {
    progress,
    begin: (spec: BenchJobSubmissionInput, folder: string) =>
      beginDraft((id, href) => freezeSubmission(id, spec, folder, href)),
    beginCalibration: (request: CalibrationRequestInput) =>
      beginDraft((id, href) => freezeCalibrationSubmission(id, request, href)),
    retry: (draft: SubmissionDraft) => send(draft, restoreSubmission(draft.requestId)),
  };
}

export function SubmissionRecovery({
  requestId,
  knownJobId,
  progress,
  onRetry,
}: {
  requestId: string;
  knownJobId?: string;
  progress: SubmissionProgress | null;
  onRetry: (draft: SubmissionDraft) => Promise<void>;
}) {
  const [restored] = useState(() => restoreSubmission(requestId));
  const active = progress?.draft.requestId === requestId ? progress : null;
  const draft = active?.draft ?? restored;
  const frozen = draft && frozenSubmission(draft);
  const calibration = draft && !frozen ? frozenCalibrationSubmission(draft) : undefined;
  const original = Boolean(frozen || calibration);
  const [observedJobId, setObservedJobId] = useState(knownJobId ?? restored?.jobId);
  const jobId = knownJobId ?? observedJobId ?? draft?.jobId;
  const [manualCheck, setManualCheck] = useState(false);
  const waiting = active?.pending && !manualCheck;
  const lookup = useAsync((signal) => api.benchSubmission(requestId, signal), [requestId], {
    enabled: !waiting,
    resetKey: active?.pending,
  });
  const found = lookup.error ? undefined : lookup.data?.job;
  const mismatch = Boolean(
    found &&
      ((jobId && found.id !== jobId) ||
        (calibration && !matchesCalibration(found, calibration, requestId))),
  );
  useEffect(() => {
    if (!found || mismatch) return;
    rememberSubmissionJob(requestId, found.id);
    setObservedJobId(found.id);
    if (currentRequest(requestId)) setQuery({ requestJob: found.id });
  }, [requestId, found, mismatch]);
  const unavailable = Boolean(jobId && lookup.data && !found && !lookup.loading && !lookup.error);
  const canRetry = Boolean(draft && original && !jobId && !found && !active?.conflict);
  const candidate = draft?.returnHref.includes("candidateBundle=");
  const bundle = frozen?.spec.methods.length === 1 ? frozen.spec.methods[0]?.bundle : undefined;
  return (
    <section className="card bench-submission" aria-label="Evaluation request recovery">
      <div className="card-h">
        {mismatch
          ? "Request result changed"
          : unavailable
            ? "Evaluation no longer available"
            : found
              ? "Evaluation found"
              : active?.pending
                ? "Submitting evaluation"
                : "Result not confirmed"}
      </div>
      <div className="card-b col" style={{ gap: 14 }}>
        <div className="row bench-wrap">
          <span>
            Request <code>{requestId}</code>
          </span>
          <CopyButton text={requestId} label="request ID" />
        </div>
        {mismatch ? (
          <p role="alert">
            This result does not match the saved request
            {jobId ? ` or previously confirmed evaluation ${jobId}` : ""}. No retry is available.
          </p>
        ) : unavailable ? (
          <p>
            The evaluation {jobId} was created but is no longer available. It may have been deleted
            or replaced during consolidation. This request will not be resubmitted.
          </p>
        ) : found ? (
          <p>The daemon found the saved evaluation for this request.</p>
        ) : waiting ? null : (
          <p>
            Check whether the daemon created this evaluation. No saved result does not prove the
            original request failed; it may still be in progress.
          </p>
        )}
        {active?.error && (
          <p className="callout" role="alert">
            {active.error}
          </p>
        )}
        {lookup.error && (
          <p className="callout" role="alert">
            Could not check the result: {lookup.error}
          </p>
        )}
        {active && !active.saved && original && !jobId && (
          <p className="callout" role="status">
            This browser could not save the request body. You can retry the original inputs while
            this page remains open; after refresh, only result lookup will be available.
          </p>
        )}
        {!canRetry && !jobId && !found && !active?.conflict && (
          <p className="callout" role="status">
            The original request body is unavailable or could not be saved in this browser. Only
            result lookup is available; the current form will not be used to recreate it.
          </p>
        )}
        {active?.conflict && (
          <p role="status">
            The daemon rejected reuse of this request ID with different inputs. Check its result; do
            not replace the saved body.
          </p>
        )}
        {original && !waiting && (
          <details open>
            <summary>Original request · {draft && dateTime(draft.createdAt)}</summary>
            <dl className="kv" style={{ marginTop: 12 }}>
              <dt>Environment</dt>
              <dd>{frozen?.spec.benchmark ?? calibration?.benchmark}</dd>
              {frozen && (
                <>
                  <dt>Configurations</dt>
                  <dd>{frozen.spec.methods.map((method) => method.name).join(", ")}</dd>
                  <dt>Tasks</dt>
                  <dd>
                    {Array.isArray(frozen.spec.tasks) ? frozen.spec.tasks.length : "As submitted"}
                  </dd>
                  <dt>Folder</dt>
                  <dd>{frozen.folder || "None"}</dd>
                </>
              )}
              {calibration && (
                <>
                  <dt>Calibration</dt>
                  <dd>
                    {"policyRef" in calibration
                      ? `Policy ${calibration.policyRef}`
                      : calibration.oracle === false
                        ? "Empty control"
                        : "Empty and supported reference controls"}
                  </dd>
                  <dt>Sample</dt>
                  <dd>
                    {"policyRef" in calibration
                      ? `${calibration.samplePlan.items.length} frozen episodes`
                      : calibration.tasks?.length
                        ? `${calibration.tasks.length} selected tasks`
                        : `Up to ${calibration.sample ?? 3} sampled tasks`}
                  </dd>
                  {"policyRef" in calibration ? (
                    <>
                      <dt>Total budget</dt>
                      <dd>{calibration.budgetMin ?? 20} min</dd>
                    </>
                  ) : (
                    <>
                      <dt>Seeds</dt>
                      <dd>{calibration.seeds ?? 2}</dd>
                    </>
                  )}
                  <dt>Rescore</dt>
                  <dd>{calibration.rescore === false ? "No" : "Yes"}</dd>
                </>
              )}
            </dl>
            {bundle && (
              <label className="bench-field">
                {candidate ? "Candidate bundle directory" : "Bundle directory"}
                <input className="input mono" readOnly value={bundle} />
              </label>
            )}
            <p className="muted">
              {calibration
                ? "Retry sends these original calibration inputs. Once accepted, the daemon reuses its saved Job."
                : "Retry sends these saved inputs, including frozen task bytes and reviewed digests. It does not use later edits."}
            </p>
          </details>
        )}
        {original && draft && !jobId && !active?.pending && (
          <p className="muted">
            <Link href={draft.returnHref}>Review original setup</Link> to adjust inputs. This opens
            a separate setup; verify its inputs before starting a new request. Check this result
            first to avoid creating a duplicate evaluation.
          </p>
        )}
        <div className="row bench-wrap">
          {found && !mismatch && (
            <Link className="btn primary" href={jobPath(found.id)}>
              Open evaluation
            </Link>
          )}
          <button
            className="btn"
            type="button"
            disabled={lookup.loading}
            onClick={waiting ? () => setManualCheck(true) : lookup.reload}
          >
            {lookup.loading ? "Checking…" : "Check result"}
          </button>
          {canRetry && draft && (
            <button
              className="btn primary"
              type="button"
              disabled={Boolean(active?.pending) || lookup.loading}
              onClick={() => {
                setManualCheck(false);
                void onRetry(draft);
              }}
            >
              {active?.pending ? "Submitting…" : "Retry same request"}
            </button>
          )}
          <Link className="btn ghost" href="/bench">
            Back to evaluations
          </Link>
        </div>
      </div>
    </section>
  );
}
