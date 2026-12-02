import type { BenchJobSubmissionInput, BenchTaskList } from "@zjunlp/orbit/contracts";
import { expect, it } from "vitest";
import {
  scenarioEvaluationHref,
  scenarioEvaluationIdentity,
  scenarioEvaluationIssue,
  scenarioEvaluationQuery,
} from "../src/pages/bench/scenario-evaluation-context.ts";
import { freezeSubmission, frozenSubmission } from "../src/pages/bench/submission-draft.ts";

const context = { benchmark: "practice-scenario", digest: "a".repeat(64) };
const query = () => new URL(scenarioEvaluationHref(context), "http://localhost").searchParams;
const info: BenchTaskList = {
  registration: {
    name: context.benchmark,
    adapter: "scenario",
    path: "/synthetic/scenario",
    config: { digest: context.digest },
    env: {},
    passEnv: [],
    createdAt: "2026-12-01T00:00:00Z",
    updatedAt: "2026-12-01T00:00:00Z",
  },
  tasks: [],
  metrics: [],
  benchmarkDigest: `sha256:${"b".repeat(64)}`,
  capabilities: {
    methods: ["empty", "cli"],
    conditions: { scenarioDigest: context.digest },
    requires: [],
    scoreKind: "binary",
    rescore: "evidence",
  },
};

it("carries both registration name and frozen scenario digest without changing candidate context", () => {
  const href = scenarioEvaluationHref(
    context,
    "/bench/new?candidateBundle=%2Fcaptured%2Fbundle&candidateDigest=candidate",
  );
  const params = new URL(href, "http://localhost").searchParams;
  expect(params.get("candidateBundle")).toBe("/captured/bundle");
  expect(scenarioEvaluationQuery(params).context).toEqual(context);
  expect(scenarioEvaluationQuery(params).ordinaryHref).toContain("candidateDigest=candidate");
  expect(scenarioEvaluationQuery(params).ordinaryHref).not.toContain("scenarioDigest");
});

it.each([
  `scenarioDigest=${context.digest}`,
  "benchmark=practice-scenario&scenarioDigest=",
  "benchmark=practice-scenario&scenarioDigest=invalid",
  `benchmark=practice-scenario&scenarioDigest=${context.digest}&scenarioDigest=${context.digest}`,
  `benchmark=practice-scenario&benchmark=other&scenarioDigest=${context.digest}`,
  `benchmark=unsafe/name&scenarioDigest=${context.digest}`,
])("blocks malformed pinned context without silently making it ordinary (%s)", (value) => {
  expect(scenarioEvaluationQuery(new URLSearchParams(value)).error).toBeTruthy();
  expect(scenarioEvaluationQuery(new URLSearchParams(value)).context).toBeUndefined();
});

it("leaves an ordinary benchmark URL unrestricted", () => {
  expect(scenarioEvaluationQuery(new URLSearchParams("benchmark=practice-scenario"))).toEqual({
    ordinaryHref: "/bench/new?benchmark=practice-scenario",
  });
  expect(scenarioEvaluationIssue(undefined, context.benchmark, undefined)).toBeNull();
});

it("requires exact scenario identity and a separate environment review digest", () => {
  expect(scenarioEvaluationIssue(context, context.benchmark, info)).toBeNull();
  expect(scenarioEvaluationIssue(context, "same-digest-different-name", info)).toMatch(
    /named in the scenario link/,
  );
  expect(scenarioEvaluationIssue(context, context.benchmark, undefined)).toMatch(/Load/);
  expect(
    scenarioEvaluationIssue(context, context.benchmark, { ...info, registration: undefined }),
  ).toMatch(/cannot be verified/);
  const registration = info.registration;
  if (!registration) throw new Error("Missing fixture registration");
  expect(
    scenarioEvaluationIssue(context, context.benchmark, {
      ...info,
      registration: { ...registration, adapter: "native" },
    }),
  ).toMatch(/cannot be verified/);
  expect(
    scenarioEvaluationIssue(context, context.benchmark, {
      ...info,
      registration: { ...registration, config: { digest: "c".repeat(64) } },
    }),
  ).toMatch(/cannot be verified/);
  expect(
    scenarioEvaluationIssue(context, context.benchmark, { ...info, capabilities: undefined }),
  ).toMatch(/does not match/);
  expect(
    scenarioEvaluationIssue({ ...context, digest: "c".repeat(64) }, context.benchmark, info),
  ).toMatch(/cannot be verified/);
  expect(
    scenarioEvaluationIssue(context, context.benchmark, { ...info, benchmarkDigest: undefined }),
  ).toMatch(/digest is unavailable/);
  expect(
    scenarioEvaluationIssue(context, context.benchmark, {
      ...info,
      benchmarkDigest: context.digest,
    }),
  ).toMatch(/digest is unavailable/);
});

it("isolates scenario draft scopes by both name and content digest", () => {
  expect(scenarioEvaluationIdentity({ ...context, benchmark: "alias" })).not.toBe(
    scenarioEvaluationIdentity(context),
  );
  expect(scenarioEvaluationIdentity({ ...context, digest: "c".repeat(64) })).not.toBe(
    scenarioEvaluationIdentity(context),
  );
  expect(scenarioEvaluationIdentity()).toBe("");
});

it("keeps the reviewed environment guard and original scenario link in uncertain request snapshots", () => {
  const spec: BenchJobSubmissionInput = {
    benchmark: context.benchmark,
    methods: [{ name: "empty", agent: "empty" }],
    expectedBenchmarkDigest: info.benchmarkDigest,
  };
  const draft = freezeSubmission(
    "00000000-0000-4000-8000-000000000001",
    spec,
    "reviewed",
    scenarioEvaluationHref(context),
  );
  spec.expectedBenchmarkDigest = `sha256:${"c".repeat(64)}`;
  expect(frozenSubmission(draft)?.spec.expectedBenchmarkDigest).toBe(info.benchmarkDigest);
  expect(
    scenarioEvaluationQuery(new URL(draft.returnHref, "http://localhost").searchParams).context,
  ).toEqual(context);
  expect(query().get("scenarioDigest")).toBe(context.digest);
});
