import type { BenchJob, ScenarioCreated } from "@zjunlp/orbit/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import { CopyButton, Link } from "../../components/ui.tsx";
import { api, HttpError } from "../../lib/api.ts";
import { dateTime, jobPath } from "../../lib/format.ts";
import { setQuery, useLocation } from "../../lib/router.ts";
import { scenariosApi } from "../../lib/scenarios.ts";
import { useAsync } from "../../lib/use.ts";
import {
  type CalibrationDraft,
  calibrationJobError,
  calibrationQuery,
  freezeCalibration,
  persistCalibration,
  rememberCalibrationJob,
  restoreCalibration,
} from "./scenario-calibration-draft.ts";

interface Progress {
  draft: CalibrationDraft;
  saved: boolean;
  pending: boolean;
  error?: string;
  conflict?: boolean;
}
function currentRequest(id: string): boolean {
  const query = new URLSearchParams(location.search);
  return (
    location.pathname === "/evolution" &&
    query.get("tab") === "scenarios" &&
    calibrationQuery(query).requestId === id
  );
}

export function useCalibrationRequest(
  onAccepted: (job: BenchJob) => void,
  onUncertain: () => void,
) {
  const loc = useLocation();
  const request = calibrationQuery(loc.query);
  const [progress, setProgress] = useState<Progress | null>(null);
  const pending = useRef(new Set<string>());
  const mounted = useRef(true);
  const callback = useRef(onAccepted);
  callback.current = onAccepted;
  const uncertain = useRef(onUncertain);
  uncertain.current = onUncertain;
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const accept = useCallback((job: BenchJob) => callback.current(job), []);
  const send = async (draft: CalibrationDraft, saved: boolean) => {
    const { requestId, body } = draft;
    if (
      !body ||
      pending.current.has(requestId) ||
      draft.jobId ||
      restoreCalibration(requestId)?.jobId
    )
      return;
    pending.current.add(requestId);
    setProgress({ draft, saved, pending: true });
    let observedJobId: string | undefined;
    try {
      const job = await scenariosApi.calibrate(body.name, {
        sample: body.sample,
        expectedDigest: body.expectedDigest,
        requestId,
      });
      observedJobId = job.id;
      rememberCalibrationJob(requestId, job.id, draft);
      if (mounted.current && currentRequest(requestId)) setQuery({ calibrationJob: job.id });
      const problem = calibrationJobError(job, requestId, body);
      if (problem) throw new Error(problem);
      if (mounted.current)
        setProgress((previous) =>
          previous?.draft.requestId === requestId
            ? { ...previous, draft: { ...previous.draft, jobId: job.id }, pending: false }
            : previous,
        );
      if (mounted.current && currentRequest(requestId)) {
        setQuery({ calibrationJob: job.id });
        accept(job);
      }
    } catch (cause) {
      if (mounted.current && currentRequest(requestId)) uncertain.current();
      if (mounted.current)
        setProgress((previous) =>
          previous?.draft.requestId === requestId
            ? {
                draft: { ...draft, jobId: observedJobId ?? restoreCalibration(requestId)?.jobId },
                saved,
                pending: false,
                error: cause instanceof Error ? cause.message : String(cause),
                conflict: cause instanceof HttpError && cause.status === 409,
              }
            : previous,
        );
    } finally {
      pending.current.delete(requestId);
    }
  };
  const begin = (scenario: ScenarioCreated, sample: number) => {
    if (calibrationQuery(new URLSearchParams(location.search)).requestId)
      throw new Error("Check the existing calibration request before starting another.");
    if (!globalThis.crypto?.randomUUID)
      throw new Error("Open Orbit using HTTPS or localhost to start a recoverable calibration.");
    const draft = freezeCalibration(crypto.randomUUID(), scenario, sample);
    setQuery({ calibrationRequest: draft.requestId, calibrationJob: null });
    void send(draft, persistCalibration(draft));
  };
  return {
    request,
    progress,
    begin,
    accept,
    retry: (draft: CalibrationDraft) =>
      send(draft, Boolean(restoreCalibration(draft.requestId)?.body)),
    clear: () => setQuery({ calibrationRequest: null, calibrationJob: null }, { replace: false }),
  };
}

export function ScenarioRequestRecovery({
  requestId,
  knownJobId,
  progress,
  current,
  onRetry,
  onAccepted,
  onClear,
}: {
  requestId: string;
  knownJobId?: string;
  progress: Progress | null;
  current: ScenarioCreated | null;
  onRetry: (draft: CalibrationDraft) => Promise<void>;
  onAccepted: (job: BenchJob) => void;
  onClear: () => void;
}) {
  const [restored] = useState(() => restoreCalibration(requestId));
  const active = progress?.draft.requestId === requestId ? progress : null;
  const draft = active?.draft ?? restored;
  const [observed, setObserved] = useState(knownJobId ?? restored?.jobId);
  const jobId = knownJobId ?? observed ?? draft?.jobId;
  const lookup = useAsync((signal) => api.benchSubmission(requestId, signal), [requestId, jobId], {
    resetKey: `${requestId}:${jobId ?? ""}`,
  });
  const found = lookup.error ? undefined : lookup.data?.job;
  const problem = found
    ? jobId && found.id !== jobId
      ? "This request now points to a different calibration. The confirmed result will not be retried."
      : calibrationJobError(found, requestId, draft?.body)
    : null;
  useEffect(() => {
    if (!found) return;
    if (!jobId || jobId === found.id) {
      rememberCalibrationJob(requestId, found.id, draft);
      setObserved(found.id);
      if (currentRequest(requestId)) setQuery({ calibrationJob: found.id });
    }
    if (!problem && currentRequest(requestId)) onAccepted(found);
  }, [requestId, jobId, found, problem, draft, onAccepted]);
  const missing = Boolean(jobId && lookup.data && !found && !lookup.loading && !lookup.error);
  const canRetry = Boolean(draft?.body && !jobId && !found && !active?.conflict);
  const name = draft?.body?.name ?? found?.spec.benchmark;
  const digest = draft?.body?.expectedDigest ?? found?.benchmarkSnapshot?.config.digest;
  const different = name && (name !== current?.name || digest !== current?.digest);
  return (
    <section className="scenario-card scenario-request" aria-label="Calibration request recovery">
      <h3>
        {problem
          ? "Calibration result does not match"
          : missing
            ? "Calibration no longer available"
            : found
              ? "Calibration found"
              : active?.pending
                ? "Starting calibration"
                : "Calibration result not confirmed"}
      </h3>
      <div className="scenario-request-id">
        <span>
          Request <code>{requestId}</code>
        </span>
        <CopyButton text={requestId} label="calibration request ID" />
      </div>
      {name && (
        <p>
          Scenario <strong>{name}</strong>
          {draft?.body ? ` · up to ${draft.body.sample} tasks` : ""}
        </p>
      )}
      {typeof digest === "string" && (
        <details>
          <summary>Requested scenario version</summary>
          <code>{digest}</code>
        </details>
      )}
      {draft && <p className="muted">Requested {dateTime(draft.createdAt)}</p>}
      {problem ? (
        <p role="alert">{problem}</p>
      ) : missing ? (
        <p>
          The confirmed calibration {jobId} is no longer retained. This request will not be
          submitted again.
        </p>
      ) : found ? (
        <p>
          The daemon found this request. The latest calibration for the selected version still
          determines its current readiness.
        </p>
      ) : (
        <p>
          Check whether the daemon accepted this calibration. No retained result does not prove the
          request failed; it may still be in progress.
        </p>
      )}
      {different && (
        <p role="status">
          This request belongs to another scenario version. Its result will not change the selected
          scenario.
        </p>
      )}
      {active?.error && (
        <p className="callout" role="alert">
          {active.error}
        </p>
      )}
      {lookup.error && (
        <p className="callout" role="alert">
          Could not check the request: {lookup.error}
        </p>
      )}
      {active && !active.saved && draft?.body && !jobId && (
        <p role="status">
          This browser could not save the original inputs. Retry is available while this page
          remains open; after refresh, only lookup is available.
        </p>
      )}
      {!draft?.body && !jobId && !found && (
        <p role="status">
          The original inputs are unavailable. Only result lookup is available; the current scenario
          will not be used to recreate this request.
        </p>
      )}
      {active?.conflict && (
        <p role="status">
          This request ID was rejected because its inputs differ. Check its result before starting a
          separate calibration.
        </p>
      )}
      {canRetry && (
        <p className="muted">
          Retry uses the saved scenario version and sample size with the same request ID. It does
          not use later edits.
        </p>
      )}
      <div className="scenario-choice">
        {found && !problem && (
          <Link className="btn" href={jobPath(found.id)}>
            Open requested calibration
          </Link>
        )}
        <button type="button" className="btn" disabled={lookup.loading} onClick={lookup.reload}>
          {lookup.loading ? "Checking request…" : "Check calibration result"}
        </button>
        {canRetry && draft && (
          <button
            type="button"
            className="btn primary"
            disabled={Boolean(active?.pending) || lookup.loading}
            onClick={() => void onRetry(draft)}
          >
            {active?.pending ? "Starting checks…" : "Retry same calibration request"}
          </button>
        )}
        <button type="button" className="btn" disabled={Boolean(active?.pending)} onClick={onClear}>
          Return to scenario
        </button>
      </div>
      {!jobId && !found && (
        <p className="muted">
          Use browser Back to reopen this request after returning. Check it before deliberately
          starting another calibration to avoid duplicate checks.
        </p>
      )}
    </section>
  );
}
