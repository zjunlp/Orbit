import type {
  BenchJob,
  BenchJobSubmissionInput,
  CalibrationRequestInput,
} from "@zjunlp/orbit/contracts";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { CopyButton, Link } from "../../components/ui.tsx";
import { api, HttpError } from "../../lib/api.ts";
import { amount, dateTime, jobPath } from "../../lib/format.ts";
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

// A POST can outlive its route. Keep its draft only while pending or on the recovery page.
const requests = new Map<string, SubmissionProgress | "conflict">();
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function release(requestId: string) {
  const progress = requests.get(requestId);
  if (!progress || progress === "conflict" || progress.pending || currentRequest(requestId)) return;
  // With storage denied, only retain the conflict receipt for Back/Forward.
  if (progress.draft.conflict && !progress.saved) requests.set(requestId, "conflict");
  else requests.delete(requestId);
}

function publish(progress: SubmissionProgress) {
  const id = progress.draft.requestId;
  requests.set(id, progress);
  release(id);
  for (const notify of listeners) notify();
}

export function useSubmissionFlow() {
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const send = async (draft: SubmissionDraft, stored?: SubmissionDraft) => {
    const requestId = draft.requestId;
    const current = requests.get(requestId);
    if (
      draft.conflict ||
      stored?.conflict ||
      draft.jobId ||
      stored?.jobId ||
      current === "conflict" ||
      current?.draft.conflict ||
      current?.draft.jobId ||
      current?.pending
    )
      return;
    const body = frozenSubmission(draft);
    const calibration = body ? undefined : frozenCalibrationSubmission(draft);
    if (!body && !calibration) return;
    const saved = stored?.snapshot === draft.snapshot;
    publish({ draft, saved, pending: true });
    let observedJobId: string | undefined;
    try {
      const job = calibration
        ? await api.benchCalibrate(calibration)
        : body && (await api.benchSubmit(body.spec, body.folder));
      if (!job) throw new Error("No evaluation was returned.");
      observedJobId = job.id;
      rememberSubmissionJob(requestId, job.id, draft);
      if (currentRequest(requestId)) setQuery({ requestJob: job.id });
      if (calibration && !matchesCalibration(job, calibration, requestId))
        throw new Error(
          "The returned Job does not match this calibration request. Check the saved result before proceeding.",
        );
      publish({ draft: { ...draft, jobId: job.id }, saved, pending: false });
      if (mounted.current && currentRequest(requestId)) navigate(jobPath(job.id));
    } catch (error) {
      // Older daemons returned this specific calibration conflict as a validation error.
      const conflict =
        error instanceof HttpError &&
        (error.status === 409 ||
          (calibration &&
            error.status === 400 &&
            error.message === "requestId already belongs to a different evaluation request"));
      const failed: SubmissionDraft = conflict
        ? { ...draft, conflict: true }
        : { ...draft, jobId: observedJobId ?? restoreSubmission(requestId)?.jobId };
      const retained = conflict ? persistSubmission(failed) : saved;
      if (conflict && currentRequest(requestId))
        setQuery({ requestJob: null, requestConflict: "1" });
      publish({
        draft: failed,
        saved: retained,
        pending: false,
        error: error instanceof Error ? error.message : String(error),
      });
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
    setQuery({ requestId, requestJob: null, requestConflict: null });
    void send(draft, saved ? draft : undefined);
  };
  return {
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
  knownConflict,
  onRetry,
}: {
  requestId: string;
  knownJobId?: string;
  knownConflict?: boolean;
  onRetry: (draft: SubmissionDraft) => Promise<void>;
}) {
  const [restored] = useState(() => restoreSubmission(requestId));
  const progress = useSyncExternalStore(subscribe, () => requests.get(requestId));
  const active = progress === "conflict" ? undefined : progress;
  useEffect(() => () => release(requestId), [requestId]);
  const draft = active?.draft ?? restored;
  const frozen = draft && frozenSubmission(draft);
  const calibration = draft && !frozen ? frozenCalibrationSubmission(draft) : undefined;
  const original = Boolean(frozen || calibration);
  const [observedJobId, setObservedJobId] = useState(knownJobId ?? restored?.jobId);
  const jobId = knownJobId ?? observedJobId ?? draft?.jobId;
  const [manualCheck, setManualCheck] = useState(false);
  const waiting = active?.pending && !manualCheck;
  const conflict = knownConflict || draft?.conflict || progress === "conflict";
  useEffect(() => {
    if (conflict && !knownConflict && currentRequest(requestId))
      setQuery({ requestJob: null, requestConflict: "1" });
  }, [requestId, conflict, knownConflict]);
  const lookup = useAsync((signal) => api.benchSubmission(requestId, signal), [requestId], {
    enabled: !waiting && !conflict,
    resetKey: active?.pending,
  });
  // Lookup by ID alone cannot prove that the inputs match until the POST settles.
  const provisional = active?.pending && !lookup.error && lookup.data?.job;
  const found = active?.pending || conflict || lookup.error ? undefined : lookup.data?.job;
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
  const canRetry = Boolean(draft && original && !jobId && !found && !conflict);
  const candidate = draft?.returnHref.includes("candidateBundle=");
  const bundle = frozen?.spec.methods.length === 1 ? frozen.spec.methods[0]?.bundle : undefined;
  return (
    <section className="card bench-submission" aria-label="Evaluation request recovery">
      <div className="card-h">
        {conflict
          ? "Request ID conflict"
          : mismatch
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
          <CopyButton text={requestId} label="Copy request ID" />
        </div>
        {conflict ? (
          <p role="alert">
            This request ID belongs to different inputs. Its result cannot be used for this request.
          </p>
        ) : mismatch ? (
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
        ) : provisional ? (
          <p>An evaluation has this request ID. Waiting for the daemon to confirm the inputs.</p>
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
        {lookup.error && !conflict && (
          <p className="callout" role="alert">
            Could not check the result: {lookup.error}
          </p>
        )}
        {active && !active.saved && original && !jobId && !conflict && (
          <p className="callout" role="status">
            This browser could not save the request body. You can retry the original inputs while
            this page remains open; after refresh, only result lookup will be available.
          </p>
        )}
        {!canRetry && !jobId && !found && !conflict && (
          <p className="callout" role="status">
            The original request body is unavailable or could not be saved in this browser. Only
            result lookup is available; the current form will not be used to recreate it.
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
                      ? amount(calibration.samplePlan.items.length, "frozen episode")
                      : calibration.tasks?.length
                        ? amount(calibration.tasks.length, "selected task")
                        : `Up to ${amount(calibration.sample ?? 3, "sampled task")}`}
                  </dd>
                  {"policyRef" in calibration ? (
                    <>
                      <dt>Total budget</dt>
                      <dd>{calibration.budgetMin ?? 20} min</dd>
                    </>
                  ) : (
                    <>
                      {calibration.suite && (
                        <>
                          <dt>Suite</dt>
                          <dd>{calibration.suite}</dd>
                        </>
                      )}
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
            {!conflict && (
              <p className="muted">
                {calibration
                  ? "Retry sends these original calibration inputs. Once accepted, the daemon reuses its saved Job."
                  : "Retry sends these saved inputs, including frozen task bytes and reviewed digests. It does not use later edits."}
              </p>
            )}
          </details>
        )}
        {original && draft && (conflict || !jobId) && !active?.pending && (
          <p className="muted">
            <Link href={draft.returnHref}>Review original setup</Link> to adjust inputs. This opens
            a separate setup; verify its inputs before starting a new request.
            {!conflict && " Check this result first to avoid creating a duplicate evaluation."}
          </p>
        )}
        <div className="row bench-wrap">
          {found && !mismatch && (
            <Link className="btn primary" href={jobPath(found.id)}>
              Open evaluation
            </Link>
          )}
          {!conflict && (
            <button
              className="btn"
              type="button"
              disabled={lookup.loading}
              onClick={waiting ? () => setManualCheck(true) : lookup.reload}
            >
              {lookup.loading ? "Checking…" : "Check result"}
            </button>
          )}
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
