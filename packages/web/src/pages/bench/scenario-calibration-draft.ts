import type { BenchJob, ScenarioCalibration, ScenarioCreated } from "@zjunlp/orbit/contracts";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const identifier = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const digest = /^[a-f0-9]{64}$/;
const key = (id: string) => `orbit.scenario-calibration.v1:${id}`;

export interface CalibrationDraft {
  version: 1;
  requestId: string;
  createdAt: string;
  body?: { name: string; expectedDigest: string; sample: number };
  jobId?: string;
}

export function calibrationQuery(query: URLSearchParams): {
  requestId?: string;
  jobId?: string;
  error?: string;
} {
  if (!query.has("calibrationRequest") && !query.has("calibrationJob")) return {};
  const requestId = query.get("calibrationRequest") ?? "";
  const jobId = query.get("calibrationJob") ?? undefined;
  if (
    query.getAll("calibrationRequest").length !== 1 ||
    !uuid.test(requestId) ||
    query.getAll("calibrationJob").length > 1 ||
    (jobId !== undefined && !identifier.test(jobId))
  )
    return {
      error: "This calibration request link is invalid. Use its original link to check the result.",
    };
  return { requestId, jobId };
}

export function freezeCalibration(
  requestId: string,
  scenario: Pick<ScenarioCreated, "name" | "digest">,
  sample: number,
): CalibrationDraft {
  if (
    !uuid.test(requestId) ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(scenario.name) ||
    !digest.test(scenario.digest) ||
    !Number.isInteger(sample) ||
    sample < 1 ||
    sample > 10
  )
    throw new Error(
      "A calibration requires a request ID, frozen scenario version and sample size.",
    );
  return {
    version: 1,
    requestId,
    createdAt: new Date().toISOString(),
    body: { name: scenario.name, expectedDigest: scenario.digest, sample },
  };
}

export function restoreCalibration(
  requestId: string,
  storage?: Pick<Storage, "getItem">,
): CalibrationDraft | undefined {
  try {
    const value = JSON.parse(
      (storage ?? sessionStorage).getItem(key(requestId)) ?? "null",
    ) as CalibrationDraft | null;
    if (
      value?.version !== 1 ||
      value.requestId !== requestId ||
      !uuid.test(requestId) ||
      typeof value.createdAt !== "string" ||
      !Number.isFinite(Date.parse(value.createdAt)) ||
      (value.jobId !== undefined && !identifier.test(value.jobId))
    )
      return;
    const result: CalibrationDraft = {
      version: 1,
      requestId,
      createdAt: value.createdAt,
      ...(value.jobId ? { jobId: value.jobId } : {}),
    };
    if (value.body) {
      try {
        result.body = freezeCalibration(
          requestId,
          { name: value.body.name, digest: value.body.expectedDigest },
          value.body.sample,
        ).body;
      } catch {
        // A missing or corrupt body permits lookup, never reconstruction from the current form.
      }
    }
    return result;
  } catch {
    return;
  }
}

export function persistCalibration(
  draft: CalibrationDraft,
  storage?: Pick<Storage, "setItem" | "removeItem">,
): boolean {
  let target: Pick<Storage, "setItem" | "removeItem"> | undefined;
  try {
    target = storage ?? sessionStorage;
    target.setItem(key(draft.requestId), JSON.stringify(draft));
    return Boolean(draft.body);
  } catch {
    try {
      target?.removeItem(key(draft.requestId));
      target?.setItem(key(draft.requestId), JSON.stringify({ ...draft, body: undefined }));
    } catch {
      /* The URL retains the lookup identity when storage is unavailable. */
    }
    return false;
  }
}

export function rememberCalibrationJob(
  requestId: string,
  jobId: string,
  draft?: CalibrationDraft,
): void {
  const previous = restoreCalibration(requestId) ?? draft;
  if (previous?.jobId && previous.jobId !== jobId) return;
  persistCalibration({
    ...(previous ?? { version: 1, requestId, createdAt: new Date().toISOString() }),
    jobId,
  });
}

export function calibrationJobError(
  job: BenchJob,
  requestId: string,
  body?: CalibrationDraft["body"],
): string | null {
  if (job.submission?.requestId !== requestId.toLowerCase())
    return "This result belongs to a different request. It cannot be used for this calibration.";
  const snapshot = job.benchmarkSnapshot;
  if (
    snapshot?.adapter !== "scenario" ||
    snapshot.name !== job.spec.benchmark ||
    typeof snapshot.config.digest !== "string" ||
    !digest.test(snapshot.config.digest) ||
    job.spec.options.scenarioControl !== "v1" ||
    !job.spec.calibration?.rescore ||
    job.spec.seeds !== 2 ||
    job.spec.methods.length !== 3 ||
    ![
      ["empty", "empty"],
      ["wrong", "empty"],
      ["oracle", "oracle"],
    ].every(([name, agent]) =>
      job.spec.methods.some((method) => method.name === name && method.agent === agent),
    )
  )
    return "This request does not identify a frozen scenario control calibration.";
  if (body && (job.spec.benchmark !== body.name || snapshot.config.digest !== body.expectedDigest))
    return "This calibration used a different scenario version. Reopen the registered scenario before starting new checks.";
  return null;
}

export function calibrationMatches(
  result: ScenarioCalibration | null | undefined,
  scenario: Pick<ScenarioCreated, "name" | "digest"> | null,
  job: string,
): boolean {
  return Boolean(
    result &&
      scenario &&
      result.job === job &&
      result.benchmark === scenario.name &&
      result.digest === scenario.digest,
  );
}
