import type { Run, RunSpecInput } from "@zjunlp/orbit/contracts";
import { expect, it } from "vitest";
import {
  checkedWarmLookup,
  freezeWarmCreation,
  frozenWarmCreation,
  observedRunId,
  persistWarmCreation,
  restoreWarmCreation,
  warmCreationDigest,
  warmCreationQuery,
  warmCreationRunIssue,
} from "../src/pages/evolution/warm-creation-draft.ts";

const id = "69fa1909-ce5e-46e4-b223-f7fbf17021bd";
const spec: RunSpecInput = {
  image: "fixture",
  command: ["sh", "-c", "echo original"],
  timeoutMin: 120,
  warm: { maxSteps: 2 },
  resources: { cpus: 1, memGB: 2 },
};
const storage = () => {
  const data = new Map<string, string>();
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
    removeItem: (key: string) => {
      data.delete(key);
    },
  };
};

it("freezes the actual keyed envelope and original folder independently from later form edits", () => {
  const input = structuredClone(spec);
  const draft = freezeWarmCreation(id, input, "original/folder");
  input.command[2] = "echo changed";
  expect(frozenWarmCreation(draft)).toEqual({
    input: { requestId: id, spec },
    folder: "original/folder",
  });
  expect(frozenWarmCreation(draft)?.input).not.toHaveProperty("command");
});

it("matches daemon canonical digest vectors for original fields, key ordering, numeric keys and UTF-8", async () => {
  const expected = "sha256:bbd3954140e91080debade35a835a8e6d22fc21832c11b3c25942ee3b747f288";
  expect(await warmCreationDigest(freezeWarmCreation(id, spec, "original/folder"))).toBe(expected);
  expect(
    await warmCreationDigest(
      freezeWarmCreation(id, { ...spec, resources: { memGB: 2, cpus: 1 } }, "original/folder"),
    ),
  ).toBe(expected);
  expect(
    await warmCreationDigest(
      freezeWarmCreation(id, {
        image: "fixture",
        command: ["sh", "-c", "α\ntext"],
        timeoutMin: 120,
        warm: {},
        env: { "10": "ten", "2": "two", z: "last", a: "first" },
      }),
    ),
  ).toBe("sha256:9f2ada56e8e101ae569fb1be51e33aba4bdc83d82eb51e8601451ca99ea146ce");
  expect(await warmCreationDigest(freezeWarmCreation(id, spec))).not.toBe(expected);
  expect(
    await warmCreationDigest(
      freezeWarmCreation(id, { ...spec, command: [...spec.command].reverse() }, "original/folder"),
    ),
  ).not.toBe(expected);
});

it("rejects malformed or ambiguous URL identities instead of opening a new empty creation", () => {
  expect(warmCreationQuery(new URLSearchParams())).toEqual({});
  expect(warmCreationQuery(new URLSearchParams(`warmRequest=${id}&warmRun=known-run`))).toEqual({
    requestId: id,
    runId: "known-run",
  });
  for (const query of [
    "warmRequest=bad",
    "warmRun=run",
    `warmRequest=${id}&warmRequest=${id}`,
    `warmRequest=${id}&warmRun=../bad`,
  ])
    expect(warmCreationQuery(new URLSearchParams(query)).error).toBeTruthy();
});

it("restores only the original body and retains a known Run even when that body is corrupted", () => {
  const saved = storage();
  const draft = { ...freezeWarmCreation(id, spec), runId: "accepted-run" };
  expect(persistWarmCreation(draft, saved)).toBe(true);
  expect(restoreWarmCreation(id, saved)).toEqual(draft);
  persistWarmCreation({ ...draft, snapshot: '{"input":{"requestId":"wrong","spec":{}}}' }, saved);
  expect(restoreWarmCreation(id, saved)).toEqual({
    version: 1,
    requestId: id,
    createdAt: draft.createdAt,
    runId: "accepted-run",
  });
});

it("removes stale saved bytes after quota failure while keeping the exact live body usable", () => {
  const saved = storage();
  const original = freezeWarmCreation(id, spec);
  persistWarmCreation(original, saved);
  const latest = {
    ...original,
    runId: "known-run",
    snapshot: JSON.stringify({
      input: { requestId: id, spec: { ...spec, command: ["new"] } },
      folder: "",
    }),
  };
  const quota = {
    ...saved,
    setItem: (key: string, value: string) => {
      if (JSON.parse(value).snapshot) throw new DOMException("quota", "QuotaExceededError");
      saved.setItem(key, value);
    },
  };
  expect(persistWarmCreation(latest, quota)).toBe(false);
  expect(frozenWarmCreation(latest)?.input.spec.command).toEqual(["new"]);
  expect(restoreWarmCreation(id, saved)?.runId).toBe("known-run");
  expect(restoreWarmCreation(id, saved)?.snapshot).toBeUndefined();
});

it("does not interpret missing lookup support as an unaccepted request", () => {
  expect(checkedWarmLookup({ run: null })).toBeNull();
  for (const value of [null, {}, { run: {} }])
    expect(() => checkedWarmLookup(value as never)).toThrow("supported request lookup");
});

it("requires a warm Run receipt for this request and preserves IDs from untrusted receipts", () => {
  const run = {
    id: "observed",
    spec,
    submission: { requestId: id, payloadDigest: `sha256:${"a".repeat(64)}` },
  } as Run;
  expect(warmCreationRunIssue(run, id)).toBeNull();
  expect(warmCreationRunIssue(run, id, undefined, `sha256:${"b".repeat(64)}`)).toContain(
    "does not match the frozen inputs",
  );
  expect(warmCreationRunIssue(run, id, "another-run")).toContain("different Run");
  for (const invalid of [
    { ...run, submission: undefined },
    { ...run, spec: { ...spec, warm: undefined } },
    { ...run, submission: { ...run.submission, requestId: "wrong" } },
  ])
    expect(warmCreationRunIssue(invalid as Run, id)).toContain("does not confirm");
  expect(observedRunId({ id: "observed" })).toBe("observed");
  expect(observedRunId({ id: "../invalid" })).toBeUndefined();
});
