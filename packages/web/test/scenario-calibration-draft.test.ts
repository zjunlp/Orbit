import type { BenchJob, ScenarioCalibration } from "@zjunlp/orbit/contracts";
import { expect, it } from "vitest";
import {
  calibrationJobError,
  calibrationMatches,
  calibrationQuery,
  freezeCalibration,
  persistCalibration,
  restoreCalibration,
} from "../src/pages/bench/scenario-calibration-draft.ts";

const id = "00000000-0000-4000-8000-000000000001";
const other = "00000000-0000-4000-8000-000000000002";
const scenario = { name: "practice", digest: "a".repeat(64) };
function storage() {
  const values = new Map<string, string>();
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
    removeItem: (key: string) => {
      values.delete(key);
    },
  };
}
function accepted(): BenchJob {
  return {
    id: "calibration",
    submission: { requestId: id, payloadDigest: `sha256:${"a".repeat(64)}` },
    spec: {
      benchmark: scenario.name,
      seeds: 2,
      methods: [
        { name: "empty", agent: "empty" },
        { name: "wrong", agent: "empty" },
        { name: "oracle", agent: "oracle" },
      ],
      calibration: { rescore: true },
      options: { scenarioControl: "v1" },
    },
    benchmarkSnapshot: {
      name: scenario.name,
      adapter: "scenario",
      config: { digest: scenario.digest },
    },
  } as unknown as BenchJob;
}

it("freezes scenario name, version and sample separately from later inputs", () => {
  const source = { ...scenario };
  const frozen = freezeCalibration(id, source, 2);
  source.digest = "b".repeat(64);
  source.name = "later";
  expect(frozen.body).toEqual({ name: scenario.name, expectedDigest: scenario.digest, sample: 2 });
  const saved = storage();
  expect(persistCalibration(frozen, saved)).toBe(true);
  expect(restoreCalibration(id, saved)).toEqual(frozen);
  expect(restoreCalibration(other, saved)).toBeUndefined();
});

it("retains known Job identity without inventing a missing request body", () => {
  const saved = storage();
  const draft = { ...freezeCalibration(id, scenario, 3), body: undefined, jobId: "known" };
  persistCalibration(draft, saved);
  expect(restoreCalibration(id, saved)).toEqual(draft);
  expect(
    calibrationQuery(new URLSearchParams(`calibrationRequest=${id}&calibrationJob=known`)),
  ).toEqual({ requestId: id, jobId: "known" });
});

it("falls back to lookup-only after quota failure", () => {
  const saved = storage();
  const quota = {
    ...saved,
    setItem: (key: string, value: string) => {
      if (JSON.parse(value).body) throw new Error("Synthetic quota failure");
      saved.setItem(key, value);
    },
  };
  expect(persistCalibration(freezeCalibration(id, scenario, 3), quota)).toBe(false);
  expect(restoreCalibration(id, saved)?.body).toBeUndefined();
  const blocked = {
    getItem: () => {
      throw new Error("Synthetic blocked storage");
    },
    setItem: () => {
      throw new Error("Synthetic blocked storage");
    },
    removeItem: () => {
      throw new Error("Synthetic blocked storage");
    },
  };
  expect(persistCalibration(freezeCalibration(id, scenario, 3), blocked)).toBe(false);
  expect(restoreCalibration(id, blocked)).toBeUndefined();
});

it.each([
  null,
  { name: "practice", expectedDigest: "bad", sample: 3 },
  { name: "other", expectedDigest: scenario.digest, sample: 0 },
])("does not reconstruct corrupt saved inputs (%j)", (body) => {
  const saved = storage();
  saved.setItem(
    `orbit.scenario-calibration.v1:${id}`,
    JSON.stringify({ ...freezeCalibration(id, scenario, 3), body }),
  );
  expect(restoreCalibration(id, saved)?.body).toBeUndefined();
});

it.each([
  "calibrationRequest=",
  "calibrationRequest=invalid",
  `calibrationRequest=${id}&calibrationRequest=${other}`,
  `calibrationRequest=${id}&calibrationJob=a&calibrationJob=b`,
  "calibrationJob=known",
])("rejects malformed recovery query %s", (query) => {
  expect(calibrationQuery(new URLSearchParams(query)).error).toBeTruthy();
});

it("checks exact request and frozen version before adopting a control calibration", () => {
  const job = accepted();
  const body = freezeCalibration(id, scenario, 3).body;
  if (!body) throw new Error("Missing fixture body");
  expect(calibrationJobError(job, id, body)).toBeNull();
  expect(calibrationJobError(job, id)).toBeNull();
  expect(calibrationJobError(job, other, body)).toMatch(/different request/);
  expect(calibrationJobError(job, id, { ...body, expectedDigest: "b".repeat(64) })).toMatch(
    /different scenario version/,
  );
  expect(calibrationJobError(job, id, { ...body, name: "other" })).toMatch(
    /different scenario version/,
  );
});

it.each(["ordinary", "legacy", "no-rescore", "missing-control", "wrong-snapshot", "not-repeated"])(
  "does not adopt a %s evaluation as scenario calibration",
  (kind) => {
    const job = accepted();
    if (kind === "ordinary") job.spec.options = {};
    if (kind === "legacy") job.benchmarkSnapshot = undefined;
    if (kind === "no-rescore") job.spec.calibration = undefined;
    if (kind === "missing-control") job.spec.methods.pop();
    if (kind === "wrong-snapshot" && job.benchmarkSnapshot) job.benchmarkSnapshot.name = "other";
    if (kind === "not-repeated") job.spec.seeds = 1;
    expect(calibrationJobError(job, id)).toMatch(/control calibration/);
  },
);

it("never marks D1 ready from a D2, legacy or different Job response", () => {
  const result: ScenarioCalibration = {
    job: "job",
    benchmark: scenario.name,
    digest: scenario.digest,
    phase: "done",
    checks: [],
    passed: true,
  };
  expect(calibrationMatches(result, scenario, "job")).toBe(true);
  for (const changed of [
    { digest: "b".repeat(64) },
    { digest: null },
    { benchmark: "other" },
    { job: "other" },
  ])
    expect(calibrationMatches({ ...result, ...changed }, scenario, "job")).toBe(false);
  expect(calibrationMatches(result, null, "job")).toBe(false);
});
