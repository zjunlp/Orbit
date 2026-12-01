import type { Method, TaskFileInput } from "@zjunlp/orbit/contracts";
import { expect, it } from "vitest";
import {
  type CandidateEvaluationDraft,
  candidateHref,
  candidateIdentity,
  candidateMethodDigests,
  candidateQuery,
  candidateTasksError,
  type EvaluationCandidate,
  persistCandidateEvaluation,
  restoreCandidateEvaluation,
} from "../src/pages/bench/candidate-draft.ts";

const candidate: EvaluationCandidate = {
  directory: "/synthetic/候选 & files/bundle",
  digest: "a".repeat(64),
  runId: "warm-run",
  requestId: "initial",
  capturedAt: "2026-12-01T00:00:00.000Z",
};
const query = () => new URL(candidateHref(candidate), "http://localhost").searchParams;
it("encodes the complete capture as an untrusted draft seed without adding lineage", () => {
  expect(candidateQuery(query())).toEqual({ candidate, originalHref: "/bench/new" });
  expect(query().has("parent")).toBe(false);
});
it.each([
  ["candidateBundle", "/synthetic/../bundle"],
  ["candidateBundle", "relative/bundle"],
  ["candidateBundle", "/synthetic//bundle"],
  ["candidateBundle", "/synthetic/\nbundle"],
  ["candidateDigest", "bad-digest"],
  ["candidateRun", "run/path"],
  ["candidateCapturedAt", "invalid-time"],
])("blocks a malformed %s instead of reverting to an empty baseline", (key, value) => {
  const params = query();
  params.set(key, value);
  expect(candidateQuery(params).error).toMatch(/incomplete or invalid/);
  expect(candidateQuery(params).candidate).toBeUndefined();
});
it("rejects missing and repeated capture fields", () => {
  const params = query();
  params.delete("candidateDigest");
  expect(candidateQuery(params).error).toBeTruthy();
  params.set("candidateDigest", candidate.digest);
  params.append("candidateDigest", candidate.digest);
  expect(candidateQuery(params).error).toBeTruthy();
});
it("keeps copied evaluation and lineage parameters intact in the conflict recovery link", () => {
  const params = query();
  for (const [key, value] of Object.entries({
    from: "original",
    parent: "123456789012",
    method: "agent",
    informedBy: "trial.0001",
  }))
    params.set(key, value);
  const result = candidateQuery(params);
  expect(result.candidate).toEqual(candidate);
  expect(result.error).toMatch(/cannot be combined/);
  expect(result.originalHref).toBe(
    "/bench/new?from=original&parent=123456789012&method=agent&informedBy=trial.0001",
  );
});

const draft: CandidateEvaluationDraft = {
  benchmark: "scenario",
  method: { name: "candidate", agent: "custom", auth: "profile", model: "model", effort: "high" },
  name: "Candidate evaluation",
  seeds: "2",
  timeout: "10",
  folder: "development",
  options: "{}",
};
it("restores settings only for the same capture identity and strips extra method fields", () => {
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
  };
  expect(
    persistCandidateEvaluation(
      candidate,
      { ...draft, method: { ...draft.method, bundle: "/other" } } as CandidateEvaluationDraft,
      storage,
    ),
  ).toBe(true);
  expect(restoreCandidateEvaluation(candidate, storage)).toEqual(draft);
  for (const changed of [
    { ...candidate, digest: "b".repeat(64) },
    { ...candidate, requestId: "second" },
    { ...candidate, directory: "/another/bundle" },
    { ...candidate, capturedAt: "2026-12-02T00:00:00.000Z" },
  ]) {
    expect(candidateIdentity(changed)).not.toBe(candidateIdentity(candidate));
    expect(restoreCandidateEvaluation(changed, storage)).toBeUndefined();
  }
});
it("handles unavailable storage and rejects restored non-CLI methods", () => {
  const blocked = {
    getItem: () => {
      throw new Error("blocked");
    },
    setItem: () => {
      throw new Error("blocked");
    },
  };
  expect(restoreCandidateEvaluation(candidate, blocked)).toBeUndefined();
  expect(persistCandidateEvaluation(candidate, draft, blocked)).toBe(false);
  expect(
    restoreCandidateEvaluation(candidate, {
      getItem: () => JSON.stringify({ ...draft, method: { ...draft.method, agent: "empty" } }),
    }),
  ).toBeUndefined();
});
it("does not reuse an unrestricted or different-scenario candidate draft for a pinned version", () => {
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
  };
  const first = JSON.stringify(["scenario", "a".repeat(64)]);
  const second = JSON.stringify(["scenario", "b".repeat(64)]);
  persistCandidateEvaluation(candidate, draft, storage);
  expect(restoreCandidateEvaluation(candidate, storage, first)).toBeUndefined();
  persistCandidateEvaluation(candidate, { ...draft, name: "Pinned evaluation" }, storage, first);
  expect(restoreCandidateEvaluation(candidate, storage, first)?.name).toBe("Pinned evaluation");
  expect(restoreCandidateEvaluation(candidate, storage, second)).toBeUndefined();
  expect(restoreCandidateEvaluation(candidate, storage)?.name).toBe(draft.name);
});
it("requires a frozen partition for the chosen benchmark", () => {
  const input = {
    frozen: { partition: "gate", manifest: { benchmark: { registration: "scenario" } } },
  } as TaskFileInput;
  expect(candidateTasksError({ required: true }, "scenario")).toMatch(/frozen/);
  expect(candidateTasksError({ required: true, input }, "other")).toMatch(/different benchmark/);
  expect(candidateTasksError({ required: true, input }, "scenario")).toBeNull();
});
it("sends only the capture expectation for one explicit CLI method using the captured path", () => {
  const method: Method = {
    name: "reviewed-name",
    agent: "custom",
    auth: "profile",
    bundle: candidate.directory,
  };
  expect(candidateMethodDigests(candidate, [method])).toEqual({
    "reviewed-name": candidate.digest,
  });
  for (const methods of [
    [],
    [method, { ...method, name: "second" }],
    [{ ...method, bundle: "/changed" }],
    ...["", "empty", "oracle", "external", "policy"].map((agent) => [{ ...method, agent }]),
  ])
    expect(() => candidateMethodDigests(candidate, methods)).toThrow(/one CLI Agent/);
});
