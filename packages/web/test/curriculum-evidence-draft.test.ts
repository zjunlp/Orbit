import type { CurriculumEvidence } from "@zjunlp/orbit/contracts";
import { expect, it } from "vitest";
import {
  clearEvidenceDraft,
  type EvidenceDraft,
  type EvidenceDraftCache,
  evidenceDraftScope,
  loadEvidenceDraft,
  saveEvidenceDraft,
} from "../src/pages/curriculum-evidence-draft.ts";
import { curriculumViewFixture } from "./fixtures/curriculum.ts";

const initial: EvidenceDraft = {
  rounds: [{ key: "round-1", training: "evolve@1:candidate", editorRun: "editor", gate: "gate" }],
  dataset: "final-a",
  report: "final@2:candidate",
  stop: "user-stop",
  extraRuns: "run-a, run-b",
  extraJobs: "job-a\njob-b",
};
const view = curriculumViewFixture();
const chain = view.next[0];
if (!chain) throw new Error("Missing fixture chain");
const scope = evidenceDraftScope(view.plan.id, chain);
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

it("restores all evidence fields together after a new page cache is created", () => {
  const saved = storage();
  saveEvidenceDraft(scope, initial, new Map(), saved);
  const restored = loadEvidenceDraft(
    scope,
    { ...initial, rounds: [], extraRuns: "" },
    new Map(),
    saved,
  );
  expect(restored.entry.value).toEqual(initial);
  expect(restored.storageAvailable).toBe(true);
});

it.each([
  ["plan", evidenceDraftScope("another-plan", chain)],
  ["order", evidenceDraftScope(view.plan.id, { ...chain, order: "ba" })],
  ["replicate", evidenceDraftScope(view.plan.id, { ...chain, replicate: 2 })],
  ["stage", evidenceDraftScope(view.plan.id, { ...chain, stage: 1 })],
  ["kind", evidenceDraftScope(view.plan.id, { ...chain, status: "final", stage: null })],
  [
    "endpoint",
    evidenceDraftScope(view.plan.id, {
      ...chain,
      parent: { ...chain.parent, revision: "new-endpoint" },
    }),
  ],
])("does not restore one chain's evidence into a different %s", (_dimension, changed) => {
  const saved = storage();
  const cache: EvidenceDraftCache = new Map();
  saveEvidenceDraft(scope, initial, cache, saved);
  const blank = { ...initial, extraRuns: "", extraJobs: "" };
  expect(loadEvidenceDraft(changed, blank, cache, saved).entry.value).toEqual(blank);
});

it("isolates correction records and their recorded parent and endpoint", () => {
  const record: Pick<CurriculumEvidence, "id" | "input" | "parent" | "endpoint"> = {
    id: "previous",
    parent: "before",
    endpoint: "after",
    input: {
      kind: "stage",
      order: chain.order,
      replicate: chain.replicate,
      stage: 0,
      rounds: [],
      stop: "user-stop",
      extraRuns: [],
      extraJobs: [],
    },
  };
  const one = evidenceDraftScope(view.plan.id, chain, record);
  expect(evidenceDraftScope(view.plan.id, chain, { ...record, id: "new-correction" })).not.toBe(
    one,
  );
  expect(evidenceDraftScope(view.plan.id, chain, { ...record, parent: "another-parent" })).not.toBe(
    one,
  );
  expect(
    evidenceDraftScope(view.plan.id, chain, { ...record, endpoint: "another-endpoint" }),
  ).not.toBe(one);
});

it("does not clear a reopened and edited draft when an older request succeeds", () => {
  const saved = storage();
  const cache: EvidenceDraftCache = new Map();
  const submitted = saveEvidenceDraft(scope, initial, cache, saved);
  saveEvidenceDraft(scope, { ...initial, extraRuns: "new-attempt" }, cache, saved);
  saveEvidenceDraft(scope, initial, cache, saved);
  expect(clearEvidenceDraft(submitted, cache, saved)).toBe(false);
  expect(loadEvidenceDraft(scope, initial, new Map(), saved).entry.revision).not.toBe(
    submitted.entry.revision,
  );
});

it("clears only the successfully submitted version and preserves another chain", () => {
  const saved = storage();
  const cache: EvidenceDraftCache = new Map();
  const submitted = saveEvidenceDraft(scope, initial, cache, saved);
  saveEvidenceDraft("other-scope", { ...initial, extraRuns: "other" }, cache, saved);
  expect(clearEvidenceDraft(submitted, cache, saved)).toBe(true);
  expect(cache.has(scope)).toBe(false);
  expect(saved.values.size).toBe(1);
  expect(loadEvidenceDraft("other-scope", initial, new Map(), saved).entry.value.extraRuns).toBe(
    "other",
  );
});

it("keeps edits in the page cache when browser storage fails", () => {
  const blocked = {
    getItem: () => {
      throw new Error("Synthetic unavailable storage");
    },
    setItem: () => {
      throw new Error("Synthetic unavailable storage");
    },
    removeItem: () => {
      throw new Error("Synthetic unavailable storage");
    },
  };
  const cache: EvidenceDraftCache = new Map();
  const current = saveEvidenceDraft(scope, initial, cache, blocked);
  expect(current.storageAvailable).toBe(false);
  expect(loadEvidenceDraft(scope, { ...initial, extraJobs: "" }, cache, blocked)).toBe(current);
  expect(clearEvidenceDraft(current, cache, blocked)).toBe(true);
});

it("does not silently restore old cost IDs after a later write exceeds storage quota", () => {
  const saved = storage();
  const cache: EvidenceDraftCache = new Map();
  saveEvidenceDraft(scope, initial, cache, saved);
  const quota = {
    ...saved,
    setItem: (key: string, value: string) => {
      if (!JSON.parse(value).unsaved) throw new Error("Synthetic quota failure");
      saved.setItem(key, value);
    },
  };
  const latest = saveEvidenceDraft(
    scope,
    { ...initial, extraRuns: "additional-cost", extraJobs: "additional-job" },
    cache,
    quota,
  );
  expect(latest.storageAvailable).toBe(false);
  expect(loadEvidenceDraft(scope, initial, cache, saved).entry.value.extraRuns).toBe(
    "additional-cost",
  );
  const blank = { ...initial, rounds: [], report: "", extraRuns: "", extraJobs: "" };
  const refreshed = loadEvidenceDraft(scope, blank, new Map(), saved);
  expect(refreshed.entry.value).toEqual(blank);
  expect(refreshed.storageAvailable).toBe(false);
  expect(refreshed.lostEdits).toBe(true);
  expect(clearEvidenceDraft(latest, cache, saved)).toBe(true);
  expect(saved.values.size).toBe(0);
});

it.each([
  "not JSON",
  JSON.stringify({ version: 1, scope: "wrong", revision: "old", value: initial }),
  JSON.stringify({
    version: 1,
    scope,
    revision: "old",
    value: { ...initial, rounds: [{ key: "round" }] },
  }),
])("does not use a corrupt or mismatched saved draft", (raw) => {
  const saved = storage();
  const current = saveEvidenceDraft(scope, initial, new Map(), saved);
  const key = [...saved.values.keys()][0];
  if (!key) throw new Error("Missing fixture storage key");
  saved.setItem(key, raw);
  const blank = { ...initial, extraRuns: "new" };
  const restored = loadEvidenceDraft(scope, blank, new Map(), saved);
  expect(restored.entry.value).toEqual(blank);
  expect(restored.entry.revision).not.toBe(current.entry.revision);
});
