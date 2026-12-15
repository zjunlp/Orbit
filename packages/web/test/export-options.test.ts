import assert from "node:assert/strict";
import { TrajectoryExportRequest } from "@zjunlp/orbit/contracts";
import { expect, it } from "vitest";
import {
  type ExportOptions,
  exportFailure,
  exportReceipt,
  exportRequest,
  reportSelection,
} from "../src/components/export-options.ts";
import { HttpError } from "../src/lib/api.ts";
import { exportReport } from "./fixtures/export-report.ts";

const options: ExportOptions = {
  out: "/synthetic/export",
  format: "atif",
  reasoning: "summary",
  sensitiveText: "reject",
  method: "empty",
  validOnly: true,
};

it("pins one report without replacing its adopted solve Runs with current Trial IDs", () => {
  const report = exportReport();
  const source = { kind: "job" as const, id: report.jobId, report };
  const input = TrajectoryExportRequest.parse(exportRequest(source, options));
  expect(input).toMatchObject({
    jobs: [report.jobId],
    methods: ["empty"],
    trials: [],
    runs: [],
    validOnly: true,
    reportRevision: 1,
    format: "atif",
    reasoning: "summary",
    sensitiveText: "reject",
  });
  expect(() => exportRequest({ ...source, id: "another" }, options)).toThrow(
    "different evaluation",
  );
  expect(() => exportRequest({ ...source, report: { ...report, revision: 0 } }, options)).toThrow(
    "valid revision",
  );
  expect(exportRequest({ kind: "job", id: report.jobId }, options)).not.toHaveProperty(
    "reportRevision",
  );
});

it("keeps standalone Runs and current Trial selectors independent from evaluation filters", () => {
  for (const kind of ["run", "trial"] as const) {
    const input = TrajectoryExportRequest.parse(exportRequest({ kind, id: "chosen" }, options));
    expect(input).toMatchObject({ jobs: [], methods: [], validOnly: false });
    expect(input).not.toHaveProperty("reportRevision");
    expect(input.runs).toEqual(kind === "run" ? ["chosen"] : []);
    expect(input.trials).toEqual(kind === "trial" ? ["chosen"] : []);
  }
});

it("exports exactly the selected Runs up to the daemon limit, with no implicit evaluation filters", () => {
  const ids = new Set<string>();
  const source = { kind: "runs" as const, ids };
  expect(() => exportRequest(source, options)).toThrow("at least one Run");
  for (let i = 0; i < 1000; i++) ids.add(`selected-${i}`);
  ids.add("selected-2");
  const input = TrajectoryExportRequest.parse(exportRequest(source, options));
  expect(input).toMatchObject({
    jobs: [],
    trials: [],
    methods: [],
    validOnly: false,
    runs: [...ids],
  });
  ids.add("extra");
  expect(() => exportRequest(source, options)).toThrow("1,000 Runs");
});

it("blocks known split batches, empty selections and excessive distinct Runs without widening scope", () => {
  const report = exportReport();
  const group = report.methods[0];
  const [first, second] = group?.entries ?? [];
  assert(group && first && second);
  second.solveRunId = first.solveRunId;
  second.evaluation = "invalid";
  expect(reportSelection(report, "", true).blocked).toMatch(/shared Run/);
  expect(reportSelection(report, "", false)).toEqual({ matches: 2 });
  expect(reportSelection(report, "other", false).blocked).toMatch(/No matching/);
  first.solveRunId = null;
  expect(reportSelection(report, "", true).blocked).toMatch(/No matching/);
  group.entries = Array.from({ length: 1001 }, (_, i) => ({ ...first, solveRunId: String(i) }));
  expect(reportSelection(report, "", true).blocked).toMatch(/1,000/);
});

it("treats interrupted or ambiguous server replies as unknown, including a pre-existing folder", () => {
  for (const error of [
    new TypeError("disconnect"),
    new HttpError(504, "timeout"),
    new HttpError(400, "export output already exists; choose a new directory"),
  ])
    expect(exportFailure(error).status).toBe("unknown");
  expect(exportFailure(new HttpError(400, "No Agent trajectory"))).toEqual({
    status: "rejected",
    message: "No Agent trajectory",
  });
  const receipt = {
    runs: 2,
    files: 3,
    out: "/synthetic/export",
    manifest: "/synthetic/export/manifest.json",
  };
  expect(exportReceipt({ ...receipt, manifest: "" }).status).toBe("unknown");
  expect(exportReceipt(receipt)).toEqual({ status: "saved", receipt });
});
