import type { BenchJobSubmissionInput, CalibrationRequestInput } from "@zjunlp/orbit/contracts";

const requestPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const jobPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const key = (id: string) => `orbit.evaluation-submission.v1:${id}`;

export interface SubmissionDraft {
  version: 1;
  requestId: string;
  createdAt: string;
  returnHref: string;
  snapshot?: string;
  jobId?: string;
}

export function submissionQuery(query: URLSearchParams): {
  requestId?: string;
  jobId?: string;
  error?: string;
} {
  if (!query.has("requestId") && !query.has("requestJob")) return {};
  const requestId = query.get("requestId") ?? "";
  const jobId = query.get("requestJob") ?? undefined;
  if (
    query.getAll("requestId").length !== 1 ||
    !requestPattern.test(requestId) ||
    query.getAll("requestJob").length > 1 ||
    (jobId !== undefined && !jobPattern.test(jobId))
  )
    return {
      error: "This evaluation request link is invalid. Open its original link to check the result.",
    };
  return { requestId, jobId };
}

export function freezeSubmission(
  requestId: string,
  spec: BenchJobSubmissionInput,
  folder: string,
  returnHref: string,
): SubmissionDraft {
  if (!requestPattern.test(requestId)) throw new Error("A valid request ID is required.");
  return {
    version: 1,
    requestId,
    createdAt: new Date().toISOString(),
    returnHref,
    snapshot: JSON.stringify({ spec: { ...spec, requestId }, folder }),
  };
}

/** Only restore the saved bytes; the daemon still validates the complete submission schema. */
export function frozenSubmission(draft: SubmissionDraft):
  | {
      spec: BenchJobSubmissionInput;
      folder: string;
    }
  | undefined {
  if (!draft.snapshot) return;
  try {
    const body = JSON.parse(draft.snapshot);
    if (
      body &&
      body.calibration === undefined &&
      typeof body.folder === "string" &&
      body.spec?.requestId === draft.requestId &&
      typeof body.spec.benchmark === "string" &&
      Array.isArray(body.spec.methods) &&
      body.spec.methods.length > 0 &&
      body.spec.methods.every(
        (method: unknown) =>
          method &&
          typeof method === "object" &&
          "name" in method &&
          typeof method.name === "string" &&
          "agent" in method &&
          typeof method.agent === "string",
      )
    )
      return body;
  } catch {
    // An incomplete or corrupt browser snapshot permits lookup, never reconstruction from a form.
  }
}

export function freezeCalibrationSubmission(
  requestId: string,
  request: CalibrationRequestInput,
  returnHref: string,
): SubmissionDraft {
  if (!requestPattern.test(requestId)) throw new Error("A valid request ID is required.");
  return {
    version: 1,
    requestId,
    createdAt: new Date().toISOString(),
    returnHref,
    snapshot: JSON.stringify({ calibration: { ...request, requestId } }),
  };
}

export function frozenCalibrationSubmission(
  draft: SubmissionDraft,
): CalibrationRequestInput | undefined {
  if (!draft.snapshot) return;
  try {
    const body = JSON.parse(draft.snapshot);
    const request = body?.calibration;
    if (
      body.spec !== undefined ||
      !request ||
      request.requestId !== draft.requestId ||
      typeof request.benchmark !== "string"
    )
      return;
    if ("policyRef" in request) {
      if (typeof request.policyRef !== "string" || !Array.isArray(request.samplePlan?.items))
        return;
    } else if (
      request.tasks !== undefined &&
      (!Array.isArray(request.tasks) ||
        !request.tasks.every((task: unknown) => typeof task === "string"))
    )
      return;
    return request;
  } catch {
    // A missing original body permits lookup only.
  }
}

export function restoreSubmission(
  requestId: string,
  storage?: Pick<Storage, "getItem">,
): SubmissionDraft | undefined {
  try {
    const raw = (storage ?? sessionStorage).getItem(key(requestId));
    if (!raw) return;
    const value = JSON.parse(raw) as SubmissionDraft;
    if (
      value?.version !== 1 ||
      value.requestId !== requestId ||
      !requestPattern.test(requestId) ||
      typeof value.createdAt !== "string" ||
      !Number.isFinite(Date.parse(value.createdAt)) ||
      typeof value.returnHref !== "string" ||
      !/^\/(?:bench\/new|benchmarks)(?:[?#]|$)/.test(value.returnHref) ||
      (value.jobId !== undefined && !jobPattern.test(value.jobId))
    )
      return;
    const result: SubmissionDraft = {
      version: 1,
      requestId,
      createdAt: value.createdAt,
      returnHref: value.returnHref,
      ...(value.jobId ? { jobId: value.jobId } : {}),
    };
    if (
      typeof value.snapshot === "string" &&
      (frozenSubmission(value) || frozenCalibrationSubmission(value))
    )
      result.snapshot = value.snapshot;
    return result;
  } catch {
    return;
  }
}

export function persistSubmission(
  draft: SubmissionDraft,
  storage?: Pick<Storage, "setItem" | "removeItem">,
): boolean {
  let target: Pick<Storage, "setItem" | "removeItem"> | undefined;
  try {
    target = storage ?? sessionStorage;
    target.setItem(key(draft.requestId), JSON.stringify(draft));
    return Boolean(draft.snapshot);
  } catch {
    try {
      target?.removeItem(key(draft.requestId));
      target?.setItem(key(draft.requestId), JSON.stringify({ ...draft, snapshot: undefined }));
    } catch {
      // The request ID in the URL remains sufficient for an exact lookup.
    }
    return false;
  }
}

export function rememberSubmissionJob(
  requestId: string,
  jobId: string,
  draft?: SubmissionDraft,
): void {
  const previous = restoreSubmission(requestId) ?? draft;
  if (previous?.jobId && previous.jobId !== jobId) return;
  persistSubmission({
    ...(previous ?? {
      version: 1,
      requestId,
      createdAt: new Date().toISOString(),
      returnHref: "/bench/new",
    }),
    jobId,
  });
}
