import type { Method, WarmBundleExportResult } from "@zjunlp/orbit/contracts";
import { isCliAgent } from "./new-job.ts";
import type { TaskFileSelection } from "./task-file.ts";

const keys = [
  "candidateBundle",
  "candidateDigest",
  "candidateRun",
  "candidateStep",
  "candidateCapturedAt",
] as const;
export interface EvaluationCandidate {
  directory: string;
  digest: string;
  runId: string;
  requestId: string;
  capturedAt: string;
}
export function candidateIdentity(candidate: EvaluationCandidate): string {
  return JSON.stringify([
    candidate.directory,
    candidate.digest,
    candidate.runId,
    candidate.requestId,
    candidate.capturedAt,
  ]);
}
export function candidateHref(candidate: EvaluationCandidate): string {
  return `/bench/new?${new URLSearchParams({
    candidateBundle: candidate.directory,
    candidateDigest: candidate.digest,
    candidateRun: candidate.runId,
    candidateStep: candidate.requestId,
    candidateCapturedAt: candidate.capturedAt,
  })}`;
}
export function capturedCandidateHref(result: WarmBundleExportResult): string {
  return candidateHref({ ...result, digest: result.bundleDigest });
}
export function candidateQuery(query: URLSearchParams): {
  candidate?: EvaluationCandidate;
  error?: string;
  originalHref: string;
} {
  const original = new URLSearchParams(query);
  for (const key of keys) original.delete(key);
  const originalHref = `/bench/new${original.size ? `?${original}` : ""}`;
  if (!keys.some((key) => query.has(key))) return { originalHref };
  const values = keys.map((key) => query.get(key) ?? "");
  const [directory = "", digest = "", runId = "", requestId = "", capturedAt = ""] = values;
  if (
    keys.some((key) => query.getAll(key).length !== 1) ||
    !directory.startsWith("/") ||
    directory.length > 4096 ||
    Array.from(directory).some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127) ||
    directory
      .split("/")
      .slice(1)
      .some((part) => !part || part === "." || part === "..") ||
    !/^[a-f0-9]{64}$/.test(digest) ||
    ![runId, requestId].every((id) => /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id)) ||
    capturedAt.length > 40 ||
    !Number.isFinite(Date.parse(capturedAt))
  )
    return {
      originalHref,
      error:
        "This candidate link is incomplete or invalid. Open it again from the saved candidate.",
    };
  const candidate = { directory, digest, runId, requestId, capturedAt };
  if (["from", "parent", "method", "informedBy", "task", "tasks"].some((key) => query.has(key)))
    return {
      candidate,
      originalHref,
      error:
        "A captured candidate and a copied evaluation or task subset cannot be combined in this setup. Choose which draft to open; neither source will be overwritten.",
    };
  return { candidate, originalHref };
}

export interface CandidateEvaluationDraft {
  benchmark: string;
  method: Pick<Method, "name" | "agent"> & { auth: string; model: string; effort: string };
  name: string;
  seeds: string;
  timeout: string;
  folder: string;
  options: string;
}
const draftKey = (candidate: EvaluationCandidate, context = "") =>
  `orbit.candidate-evaluation.v1:${candidateIdentity(candidate)}${context ? `:${context}` : ""}`;
export function restoreCandidateEvaluation(
  candidate: EvaluationCandidate,
  storage?: Pick<Storage, "getItem">,
  context = "",
): CandidateEvaluationDraft | undefined {
  try {
    const raw = (storage ?? sessionStorage).getItem(draftKey(candidate, context));
    if (!raw) return;
    const value = JSON.parse(raw) as CandidateEvaluationDraft;
    if (
      [
        value.benchmark,
        value.name,
        value.seeds,
        value.timeout,
        value.folder,
        value.options,
        value.method?.name,
        value.method?.agent,
        value.method?.auth,
        value.method?.model,
        value.method?.effort,
      ].every((field) => typeof field === "string" && field.length <= 100_000) &&
      (!value.method.agent || isCliAgent(value.method.agent))
    )
      return {
        benchmark: value.benchmark,
        method: {
          name: value.method.name,
          agent: value.method.agent,
          auth: value.method.auth,
          model: value.method.model,
          effort: value.method.effort,
        },
        name: value.name,
        seeds: value.seeds,
        timeout: value.timeout,
        folder: value.folder,
        options: value.options,
      };
  } catch {
    // The URL retains the candidate when browser draft storage is unavailable.
  }
}
export function persistCandidateEvaluation(
  candidate: EvaluationCandidate,
  draft: CandidateEvaluationDraft,
  storage?: Pick<Storage, "setItem">,
  context = "",
): boolean {
  try {
    (storage ?? sessionStorage).setItem(draftKey(candidate, context), JSON.stringify(draft));
    return true;
  } catch {
    return false;
  }
}
export function candidateTasksError(
  selection: TaskFileSelection,
  benchmark: string,
): string | null {
  if (!selection.required || !selection.input?.frozen)
    return "Choose a frozen task partition with its split manifest before evaluating this candidate.";
  if (selection.input.frozen.manifest.benchmark.registration !== benchmark)
    return "This frozen partition belongs to a different benchmark. Select tasks for this environment.";
  return null;
}
export function candidateMethodDigests(
  candidate: EvaluationCandidate,
  methods: Method[],
): Record<string, string> {
  const method = methods[0];
  if (
    methods.length !== 1 ||
    !method ||
    !isCliAgent(method.agent) ||
    method.bundle !== candidate.directory
  )
    throw new Error("Choose one CLI Agent configuration using this candidate directory.");
  return { [method.name]: candidate.digest };
}
