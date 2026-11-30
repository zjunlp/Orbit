import { expect, it, vi } from "vitest";
import { currentWarmDraft, persistWarmCompletion } from "../src/pages/evolution/Environments.tsx";

vi.mock("../src/lib/router.ts", () => ({ onLinkClick: vi.fn() }));

it("retires an accepted request after unmount and resumes a remounted draft with its new ID", () => {
  const key = "orbit:warm:command:environment";
  const draft = {
    name: "candidate",
    command: "echo next",
    resetWorkspace: false,
    timeoutMin: 10,
    requestId: "submitted",
  };
  const values = new Map([[key, JSON.stringify(draft)]]);
  const storage = {
    getItem: (name: string) => values.get(name) ?? null,
    setItem: (name: string, value: string) => {
      values.set(name, value);
    },
  };
  expect(persistWarmCompletion(key, "submitted", "next-request", storage)).toBe(true);
  expect(currentWarmDraft(key, draft, storage)).toEqual({ ...draft, requestId: "next-request" });
  expect(persistWarmCompletion(key, "submitted", "stale-response", storage)).toBe(false);
  expect(currentWarmDraft(key, draft, storage).requestId).toBe("next-request");
});

it("keeps a newer draft when an older request completes and preserves IDs after failed requests", () => {
  const key = "orbit:warm:command:environment";
  const draft = {
    name: "candidate",
    command: "echo next",
    resetWorkspace: false,
    timeoutMin: 10,
    requestId: "submitted",
  };
  const newer = { ...draft, command: "echo newer", requestId: "newer" };
  let saved = JSON.stringify(newer);
  const storage = {
    getItem: () => saved,
    setItem: (_key: string, value: string) => {
      saved = value;
    },
  };
  expect(persistWarmCompletion(key, "submitted", "next-request", storage)).toBe(false);
  expect(JSON.parse(saved)).toEqual(newer);
  expect(currentWarmDraft(key, draft, storage)).toEqual(draft);
  expect(currentWarmDraft(key, newer, storage)).toEqual(newer);
  saved = JSON.stringify(draft);
  expect(currentWarmDraft(key, draft, storage).requestId).toBe("submitted");
});
