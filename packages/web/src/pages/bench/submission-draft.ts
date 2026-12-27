import type { BenchJobSubmissionInput, CalibrationRequestInput } from "@zjunlp/orbit/contracts";

const requestPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const jobPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const key = (id: string) => `orbit.evaluation-submission.v1:${id}`;

/** Create a recoverable request ID in browsers that expose Web Crypto without randomUUID. */
export function createSubmissionRequestId(): string {
  const cryptoApi = globalThis.crypto;
  if (cryptoApi?.randomUUID) return cryptoApi.randomUUID();
  const getRandomValues = cryptoApi?.getRandomValues;
  if (!getRandomValues)
    throw new Error("This browser cannot create a recoverable evaluation request ID.");
  const bytes = new Uint8Array(16);
  getRandomValues.call(cryptoApi, bytes);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export interface SubmissionDraft {
  version: 1;
  requestId: string;
  createdAt: string;
  returnHref: string;
  snapshot?: string;
  jobId?: string;
  conflict?: true;
}

export function submissionQuery(query: URLSearchParams): {
  requestId?: string;
  jobId?: string;
  conflict?: true;
  error?: string;
} {
  const conflict = query.get("requestConflict");
  if (!query.has("requestId") && !query.has("requestJob") && conflict === null) return {};
  const requestId = query.get("requestId")?.toLowerCase() ?? "";
  const jobId = query.get("requestJob") ?? undefined;
  if (
    query.getAll("requestId").length !== 1 ||
    !requestPattern.test(requestId) ||
    query.getAll("requestJob").length > 1 ||
    (conflict !== null &&
      (conflict !== "1" || query.getAll("requestConflict").length > 1 || jobId !== undefined)) ||
    (jobId !== undefined && !jobPattern.test(jobId))
  )
    return {
      error: "This evaluation request link is invalid. Open its original link to check the result.",
    };
  return conflict ? { requestId, conflict: true } : { requestId, jobId };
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
      typeof request.benchmark !== "string" ||
      (request.rescore !== undefined && typeof request.rescore !== "boolean")
    )
      return;
    if ("policyRef" in request) {
      if (
        typeof request.policyRef !== "string" ||
        !Array.isArray(request.samplePlan?.items) ||
        (request.budgetMin !== undefined && !Number.isFinite(request.budgetMin))
      )
        return;
    } else if (
      (request.sample !== undefined && !Number.isInteger(request.sample)) ||
      (request.seeds !== undefined && !Number.isInteger(request.seeds)) ||
      (request.suite !== undefined && typeof request.suite !== "string") ||
      (request.oracle !== undefined && typeof request.oracle !== "boolean") ||
      (request.tasks !== undefined &&
        (!Array.isArray(request.tasks) ||
          !request.tasks.every((task: unknown) => typeof task === "string")))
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
      ...(value.conflict === true ? { conflict: true } : {}),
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
  if (previous?.conflict || (previous?.jobId && previous.jobId !== jobId)) return;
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
