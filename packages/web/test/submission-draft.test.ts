import type { BenchJobSubmissionInput } from "@zjunlp/orbit/contracts";
import { expect, it, vi } from "vitest";
import {
  createSubmissionRequestId,
  freezeCalibrationSubmission,
  freezeSubmission,
  frozenCalibrationSubmission,
  frozenSubmission,
  persistSubmission,
  rememberSubmissionJob,
  restoreSubmission,
  submissionQuery,
} from "../src/pages/bench/submission-draft.ts";

const id = "00000000-0000-4000-8000-000000000001";
const other = "00000000-0000-4000-8000-000000000002";
function body(): BenchJobSubmissionInput {
  return {
    benchmark: "fixture",
    methods: [{ name: "candidate", agent: "codex", auth: "fixture", bundle: "/captured/bundle" }],
    tasks: ["task-a", "task-b"],
    tasksFile: { content: "task-a\r\ntask-b\r\n", sha256: "b".repeat(64) },
    expectedBundleDigests: { candidate: "a".repeat(64) },
    options: { mode: "original" },
    seeds: 2,
  };
}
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

it("creates a UUID fallback when Web Crypto lacks randomUUID", () => {
  vi.stubGlobal("crypto", {
    getRandomValues: (target: Uint8Array) => {
      target.fill(0);
      return target;
    },
  });
  try {
    expect(createSubmissionRequestId()).toBe("00000000-0000-4000-8000-000000000000");
  } finally {
    vi.unstubAllGlobals();
  }
});

it("freezes exact task bytes, guards and folder independently of later form edits", () => {
  const spec = body();
  const draft = freezeSubmission(id, spec, "original/folder", "/bench/new?benchmark=fixture");
  const method = spec.methods[0];
  if (!method || !spec.tasksFile || !spec.options) throw new Error("Missing fixture fields");
  method.name = "later-name";
  spec.tasksFile.content = "changed\n";
  spec.options.mode = "later";
  const frozen = frozenSubmission(draft);
  expect(frozen).toEqual({ spec: { ...body(), requestId: id }, folder: "original/folder" });
  const frozenMethod = frozen?.spec.methods[0];
  if (!frozenMethod) throw new Error("Missing frozen method");
  frozenMethod.name = "mutated-reader";
  expect(frozenSubmission(draft)?.spec.methods[0]?.name).toBe("candidate");
});

it("restores only the matching request and keeps a known job after deletion from the daemon", () => {
  const saved = storage();
  const draft = { ...freezeSubmission(id, body(), "", "/bench/new"), jobId: "known-job" };
  expect(persistSubmission(draft, saved)).toBe(true);
  expect(restoreSubmission(id, saved)).toEqual(draft);
  expect(restoreSubmission(other, saved)).toBeUndefined();
  expect(submissionQuery(new URLSearchParams(`requestId=${id}&requestJob=known-job`))).toEqual({
    requestId: id,
    jobId: "known-job",
  });
});

it("uses the daemon's lowercase request UUID for recovery but preserves Job ID case", () => {
  const requestId = "abcdef12-1234-4567-89ab-cdef01234567";
  const query = new URLSearchParams({ requestId: requestId.toUpperCase(), requestJob: "Job-A" });
  expect(submissionQuery(query)).toEqual({ requestId, jobId: "Job-A" });
});

it("keeps a conflicting request separate from a late result for other inputs", () => {
  const saved = storage();
  const draft = { ...freezeSubmission(id, body(), "", "/bench/new"), conflict: true as const };
  vi.stubGlobal("sessionStorage", saved);
  try {
    expect(persistSubmission(draft)).toBe(true);
    rememberSubmissionJob(id, "unrelated-job");
    expect(restoreSubmission(id)).toEqual(draft);
    expect(submissionQuery(new URLSearchParams(`requestId=${id}&requestConflict=1`))).toEqual({
      requestId: id,
      conflict: true,
    });
  } finally {
    vi.unstubAllGlobals();
  }
});

it("preserves task selections and anchors on local setup recovery links", () => {
  const saved = storage();
  for (const href of [
    "/bench/new?from=demo&taskSubset=1#task=one&source=demo",
    "/benchmarks#catalog",
  ]) {
    expect(persistSubmission(freezeSubmission(id, body(), "", href), saved)).toBe(true);
    expect(restoreSubmission(id, saved)?.returnHref).toBe(href);
  }
});

it("keeps a lookup receipt without a retry body after quota failure", () => {
  const saved = storage();
  const quota = {
    ...saved,
    setItem: (key: string, value: string) => {
      if (JSON.parse(value).snapshot) throw new Error("Synthetic quota failure");
      saved.setItem(key, value);
    },
  };
  const draft = freezeSubmission(id, body(), "", "/bench/new");
  expect(persistSubmission(draft, quota)).toBe(false);
  const restored = restoreSubmission(id, saved);
  expect(restored?.requestId).toBe(id);
  expect(restored?.snapshot).toBeUndefined();
  expect(restored && frozenSubmission(restored)).toBeUndefined();
  expect(frozenSubmission(draft)).toBeDefined();
});

it("permits lookup after unavailable storage without inventing a request body", () => {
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
  expect(persistSubmission(freezeSubmission(id, body(), "", "/bench/new"), blocked)).toBe(false);
  expect(restoreSubmission(id, blocked)).toBeUndefined();
  expect(submissionQuery(new URLSearchParams(`requestId=${id}`))).toEqual({
    requestId: id,
    jobId: undefined,
  });
});

it.each([
  "not-json",
  JSON.stringify({ spec: { ...body(), requestId: other }, folder: "" }),
  JSON.stringify({ spec: { ...body(), requestId: id, methods: [] }, folder: "" }),
  JSON.stringify({ spec: { ...body(), requestId: id, methods: [{ name: {} }] }, folder: "" }),
])("does not recreate a missing or corrupt frozen payload (%s)", (snapshot) => {
  const saved = storage();
  const draft = { ...freezeSubmission(id, body(), "", "/bench/new"), snapshot };
  persistSubmission(draft, saved);
  expect(restoreSubmission(id, saved)?.snapshot).toBeUndefined();
});

it.each([
  "requestId=",
  "requestId=invalid",
  `requestId=${id}&requestId=${other}`,
  `requestId=${id}&requestJob=a&requestJob=b`,
  "requestJob=known-job",
  "requestConflict=1",
  `requestId=${id}&requestConflict=false`,
  `requestId=${id}&requestConflict=1&requestJob=claimed`,
  `requestId=${id}&requestConflict=1&requestConflict=1`,
])("blocks an invalid recovery link instead of opening a fresh setup (%s)", (query) => {
  expect(submissionQuery(new URLSearchParams(query)).error).toBeTruthy();
});

it("leaves ordinary setup URLs untouched", () => {
  expect(submissionQuery(new URLSearchParams("benchmark=fixture"))).toEqual({});
});

it.each([{ seeds: {} }, { suite: [] }, { sample: {} }, { rescore: "no" }])(
  "drops damaged calibration fields from a saved retry (%j)",
  (bad) => {
    const memory = storage();
    const draft = freezeCalibrationSubmission(id, { benchmark: "fixture" }, "/benchmarks");
    draft.snapshot = JSON.stringify({
      calibration: { benchmark: "fixture", requestId: id, ...bad },
    });
    persistSubmission(draft, memory);
    const restored = restoreSubmission(id, memory);
    expect(restored?.requestId).toBe(id);
    expect(restored?.snapshot).toBeUndefined();
  },
);

it("retains original calibration inputs using the existing submission store", () => {
  const request = {
    benchmark: "fixture",
    tasks: ["original"],
    sample: 2,
    seeds: 3,
    oracle: false,
    rescore: true,
  };
  const draft = freezeCalibrationSubmission(id, request, "/benchmarks?mode=local&open=fixture");
  request.tasks[0] = "changed";
  const memory = storage();
  expect(persistSubmission(draft, memory)).toBe(true);
  const restored = restoreSubmission(id, memory);
  expect(restored).toEqual(draft);
  expect(restored && frozenCalibrationSubmission(restored)).toEqual({
    ...request,
    tasks: ["original"],
    requestId: id,
  });
  expect(frozenSubmission(draft)).toBeUndefined();
  const malformed = {
    ...draft,
    snapshot: JSON.stringify({ calibration: { benchmark: "fixture", requestId: other } }),
  };
  expect(frozenCalibrationSubmission(malformed)).toBeUndefined();
  const ambiguous = {
    ...draft,
    snapshot: JSON.stringify({
      spec: { ...body(), requestId: id },
      folder: "",
      calibration: { ...request, requestId: id },
    }),
  };
  expect(frozenCalibrationSubmission(ambiguous)).toBeUndefined();
  expect(frozenSubmission(ambiguous)).toBeUndefined();
});
