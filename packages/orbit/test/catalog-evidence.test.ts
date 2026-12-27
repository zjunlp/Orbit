// Pure catalog builders with explicit stored-job fixtures; no execution or calibration claims.
import { expect, it } from "vitest";
import { catalogEntry, catalogHistory } from "../src/bench/catalog.ts";
import { compatibility } from "../src/bench/hub.ts";
import type { Listing } from "../src/bench/library/index.ts";
import {
  AdapterTasksResponse,
  AuthProfile,
  BenchCapabilities,
  BenchJob,
  Benchmark,
  CalibrationReport,
  MethodSummary,
} from "../src/contracts/index.ts";
import { builtinRegistry } from "../src/harness/registry.ts";

const at = "2026-12-02T00:00:00Z";
const benchmark = Benchmark.parse({
  name: "fixture",
  path: "/fixture",
  adapter: "harbor",
  createdAt: at,
  updatedAt: at,
});
const caps = BenchCapabilities.parse({
  methods: ["cli", "empty", "oracle"],
  scoreKind: "binary",
  rescore: "score",
  conditions: {},
  identity: { id: "old-family", name: "Old family" },
});
const listing: Listing = { at: null, data: null, error: null, refreshing: true };
function buildEntry(
  benchmark: Benchmark,
  listing: Listing,
  jobs: (BenchJob & { summary: MethodSummary[] })[],
  checks: CalibrationReport[],
) {
  const history = catalogHistory(benchmark, listing, jobs);
  return catalogEntry(history, new Map(jobs.map((j) => [j.id, j.summary])), checks);
}

const job = (id: string, snapshot: Benchmark | undefined, calibration = false) => ({
  ...BenchJob.parse({
    id,
    state: "done",
    createdAt: at,
    endedAt: at,
    benchmarkSnapshot: snapshot,
    capabilities: caps,
    spec: {
      benchmark: "fixture",
      methods: [
        {
          name: "method",
          agent: calibration ? "empty" : "codex",
          ...(calibration ? {} : { auth: "fixture" }),
        },
      ],
      ...(calibration ? { calibration: {} } : {}),
    },
  }),
  summary: [
    MethodSummary.parse({
      method: "method",
      trials: 1,
      valid: 1,
      invalid: 0,
      unknown: 0,
      pending: 0,
      metrics: {},
    }),
  ],
});
const report = (id: string) =>
  CalibrationReport.parse({
    benchmark: "fixture",
    job: id,
    tasks: ["task"],
    methods: ["empty"],
    seeds: 1,
    phase: "done",
    checks: [],
    calibrated: true,
    createdAt: at,
    endedAt: at,
    source: null,
  });

it("does not attach another configuration's calibration, methods or identity to the current setup", () => {
  const changed = { ...benchmark, config: { version: "replacement" } };
  const entry = buildEntry(
    changed,
    listing,
    [job("old-agent", benchmark), job("old-check", benchmark, true)],
    [report("old-check")],
  );
  expect(entry.calibrations).toEqual([]);
  expect(entry.methods).toEqual([]);
  expect(entry.capabilities).toBeNull();
  expect(entry.identitySource).toBe("derived");
  expect(entry.jobs).toBe(2);
  expect(entry.setupEvidence).toEqual({ matchingJobs: 0, otherJobs: 2, unknownJobs: 0 });
});

it("reports legacy jobs without a registration snapshot as unknown, preserving their history count", () => {
  const entry = buildEntry(
    benchmark,
    listing,
    [job("legacy", undefined, true)],
    [report("legacy")],
  );
  expect(entry.calibrations).toEqual([]);
  expect(entry.capabilities).toBeNull();
  expect(entry.setupEvidence).toEqual({ matchingJobs: 0, otherJobs: 0, unknownJobs: 1 });
  expect(entry.jobs).toBe(1);
});

it("keeps matching calibration and method evidence across label or timestamp edits", () => {
  const relabeled = {
    ...benchmark,
    labels: { identity: { id: "new-label", name: "New label" } },
    updatedAt: "2026-12-03T00:00:00Z",
  };
  const entry = buildEntry(
    relabeled,
    listing,
    [job("agent", benchmark), job("check", benchmark, true)],
    [report("check")],
  );
  expect(entry.calibrations.map((r) => r.job)).toEqual(["check"]);
  expect(entry.methods.map((m) => m.latest.job)).toEqual(["agent"]);
  expect(entry.identity.name).toBe("New label");
  expect(entry.capabilities).toEqual(caps);
});

it("keeps a current listing's unknown capabilities instead of filling them from a past job", () => {
  const entry = buildEntry(
    benchmark,
    { ...listing, at, refreshing: false, data: AdapterTasksResponse.parse({ tasks: [] }) },
    [job("agent", benchmark)],
    [],
  );
  expect(entry.capabilities).toBeNull();
  expect(entry.identitySource).toBe("derived");
});

it("uses only matching registration snapshots for Agent compatibility execution evidence", () => {
  const current = { ...benchmark, config: { version: "current" } };
  const entry = {
    benchmark: current,
    listing: {
      ...listing,
      at,
      data: AdapterTasksResponse.parse({
        tasks: [{ id: "a", supported: true, title: null, reason: null }],
        capabilities: caps,
      }),
    },
  };
  const definition = builtinRegistry().get("codex");
  if (!definition) throw new Error("missing built-in Codex definition");
  const profile = AuthProfile.parse({
    name: "fixture",
    harness: "codex",
    kind: "api-key",
    secretHint: "explicit fixture",
    createdAt: at,
    updatedAt: at,
  });
  const old = [job("other-setup", benchmark), job("unknown-setup", undefined)];
  const cell = (jobs: ReturnType<typeof job>[]) =>
    compatibility([definition], [entry], jobs, [profile]).rows[0]?.cells.codex;
  expect(cell(old)).toEqual({ state: "allowed", eligibleTasks: 1, totalTasks: 1 });
  expect(cell([...old, job("matching", current)])).toMatchObject({
    state: "ran",
    job: "matching",
    valid: 1,
    trials: 1,
  });
});

it.each([true, false])(
  "counts a method version once per Job across aliases (first summary: %s)",
  (firstSummary) => {
    const saved = job("latest", benchmark);
    const method = saved.spec.methods[0];
    if (!method) throw new Error("missing fixture method");
    const methods = [
      { ...method, name: "first" },
      { ...method, name: "second" },
      { ...method, name: "different", model: "different-model" },
    ];
    const latest = {
      ...BenchJob.parse({ ...saved, spec: { ...saved.spec, methods } }),
      summary: methods
        .filter((m) => firstSummary || m.name !== "first")
        .map((m) => MethodSummary.parse({ ...saved.summary[0], method: m.name })),
    };
    const earlier = job("earlier", benchmark);
    const entry = buildEntry(benchmark, listing, [latest, earlier], []);
    expect(entry.jobs).toBe(2);
    expect(entry.methods).toHaveLength(2);
    const repeated = entry.methods.find((m) => m.model === null);
    expect(repeated?.jobs).toBe(2);
    expect(repeated?.latest).toMatchObject({
      job: "latest",
      method: firstSummary ? "first" : "second",
    });
    expect(entry.methods.find((m) => m.model === "different-model")?.jobs).toBe(1);
  },
);
