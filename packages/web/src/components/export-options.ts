import type {
  BenchReport,
  TrajectoryExportInput,
  TrajectoryExportResult,
} from "@zjunlp/orbit/contracts";
import { HttpError } from "../lib/api.ts";

export type ExportSource =
  | { kind: "job"; id: string; report?: BenchReport; methods?: readonly string[] }
  | { kind: "runs"; ids: ReadonlySet<string> }
  | { kind: "trial" | "run"; id: string };

const RUN_LIMIT = 1000;

export interface ExportOptions {
  out: string;
  format: "atif" | "chat-jsonl";
  validOnly: boolean;
  method: string;
  reasoning: "summary" | "none";
  sensitiveText: "reject" | "redact";
}

export function sourceError(source: ExportSource) {
  if (source.kind === "runs") {
    if (!source.ids.size) return "Select at least one Run.";
    if (source.ids.size > RUN_LIMIT) return "Select up to 1,000 Runs per export.";
  }
  if (source.kind !== "job" || !source.report) return;
  if (source.report.jobId !== source.id) return "The report belongs to a different evaluation.";
  if (!Number.isSafeInteger(source.report.revision) || source.report.revision < 1)
    return "The saved report has no valid revision.";
}

export function exportRequest(source: ExportSource, options: ExportOptions): TrajectoryExportInput {
  const { out, format, reasoning, sensitiveText, method, validOnly } = options;
  const common = { out, format, reasoning, sensitiveText };
  const error = sourceError(source);
  if (error) throw new Error(error);
  if (source.kind === "runs") return { ...common, runs: [...source.ids] };
  if (source.kind !== "job") {
    return source.kind === "run"
      ? { ...common, runs: [source.id] }
      : { ...common, trials: [source.id] };
  }
  return {
    ...common,
    jobs: [source.id],
    ...(source.report && { reportRevision: source.report.revision }),
    ...(method && { methods: [method] }),
    validOnly,
  };
}

/** Only the daemon can check retained verdicts, batch ownership, cleanup and actual files. */
export function reportSelection(report: BenchReport, method: string, validOnly: boolean) {
  const included = new Set<string>();
  const excluded = new Set<string>();
  let matches = 0;
  for (const group of report.methods) {
    for (const entry of group.entries) {
      if (!entry.solveRunId) continue;
      if ((method && group.method !== method) || (validOnly && entry.evaluation !== "valid")) {
        excluded.add(entry.solveRunId);
      } else {
        included.add(entry.solveRunId);
        matches++;
      }
    }
  }
  let blocked: string | undefined;
  if (!matches) blocked = "No matching trials have a solve Run in this report.";
  else if (included.size > RUN_LIMIT) blocked = "More than 1,000 Runs match. Narrow the selection.";
  else if ([...included].some((run) => excluded.has(run)))
    blocked = "This selection splits a shared Run. Select the entire batch to export it.";
  return { matches, blocked };
}

export type ExportResponse =
  | { status: "saved"; receipt: TrajectoryExportResult }
  | { status: "unknown" | "rejected"; message: string };

export function exportFailure(error: unknown): ExportResponse {
  if (error instanceof HttpError) {
    if (/already exists|EEXIST/i.test(error.message)) {
      return {
        status: "unknown",
        message: "The folder already exists. Its presence alone cannot confirm a previous export.",
      };
    }
    if ([400, 401, 403, 404, 409, 413, 422].includes(error.status)) {
      return { status: "rejected", message: error.message };
    }
  }
  return {
    status: "unknown",
    message:
      "The connection ended without a confirmed receipt. The export may already have finished.",
  };
}

export function exportReceipt(receipt: TrajectoryExportResult): ExportResponse {
  if (
    !receipt ||
    typeof receipt.out !== "string" ||
    !receipt.out ||
    typeof receipt.manifest !== "string" ||
    !receipt.manifest ||
    !Number.isSafeInteger(receipt.runs) ||
    receipt.runs < 1 ||
    !Number.isSafeInteger(receipt.files) ||
    receipt.files < 1
  ) {
    return { status: "unknown", message: "The server returned an incomplete receipt." };
  }
  return { status: "saved", receipt };
}
