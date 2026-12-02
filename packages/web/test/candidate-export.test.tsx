import type { WarmBundleExportResult } from "@zjunlp/orbit/contracts";
import { expect, it, vi } from "vitest";
import {
  persistCaptureCompletion,
  restoreCaptureDraft,
} from "../src/pages/evolution/CandidateExport.tsx";

vi.mock("../src/lib/router.ts", () => ({ onLinkClick: vi.fn() }));

const result: WarmBundleExportResult = {
  version: 1,
  runId: "fixture-run",
  requestId: "candidate",
  path: "bundle",
  out: "/synthetic/candidate",
  directory: "/synthetic/candidate/bundle",
  manifest: "/synthetic/candidate/export.json",
  bundleDigest: "a".repeat(64),
  files: 1,
  bytes: 12,
  capturedAt: "2026-12-01T00:00:00Z",
};
const submitted = { path: "bundle", out: result.out, expectedDigest: "" };
const key = `orbit:warm:capture:${result.runId}:${result.requestId}`;
it("handles blocked sessionStorage access without turning a saved capture into an error", () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
  Object.defineProperty(globalThis, "sessionStorage", {
    configurable: true,
    get: () => {
      throw new DOMException("Storage access denied", "SecurityError");
    },
  });
  try {
    expect(restoreCaptureDraft(key)).toEqual({ path: "bundle", out: "", expectedDigest: "" });
    expect(persistCaptureCompletion(key, submitted, result)).toBe(false);
  } finally {
    if (original) Object.defineProperty(globalThis, "sessionStorage", original);
    else Reflect.deleteProperty(globalThis, "sessionStorage");
  }
});
it("restores a valid canonical receipt without replacing the user's original destination", () => {
  const draft = { ...submitted, path: " bundle ", out: "/synthetic/alias/candidate" };
  expect(restoreCaptureDraft(key, { getItem: () => JSON.stringify({ ...draft, result }) })).toEqual(
    { ...draft, result },
  );
});
it.each([
  ["different Run", { runId: "another-run" }],
  ["different source", { path: "other-bundle" }],
  ["missing destination", { out: undefined }],
  ["relative destination", { out: "candidate" }],
  ["noncanonical destination", { out: "/synthetic/../candidate" }],
  ["different bundle directory", { directory: "/other/bundle" }],
  ["different manifest", { manifest: "/other/export.json" }],
  ["invalid capture date", { capturedAt: "not-a-date" }],
])("discards a %s receipt while retaining its editable draft", (_label, change) => {
  expect(
    restoreCaptureDraft(key, {
      getItem: () => JSON.stringify({ ...submitted, result: { ...result, ...change } }),
    }),
  ).toEqual({ ...submitted, result: undefined });
});
it("discards a receipt that disagrees with the requested digest", () => {
  const draft = { ...submitted, expectedDigest: "b".repeat(64) };
  expect(restoreCaptureDraft(key, { getItem: () => JSON.stringify({ ...draft, result }) })).toEqual(
    { ...draft, result: undefined },
  );
});
it("restores the receipt when capture completes after navigating away", () => {
  let saved = JSON.stringify(submitted);
  const storage = {
    getItem: () => saved,
    setItem: (_key: string, value: string) => {
      saved = value;
    },
  };
  expect(persistCaptureCompletion("fixture", submitted, result, storage)).toBe(true);
  expect(JSON.parse(saved)).toEqual({ ...submitted, result });
});
it("does not overwrite a newer destination or fail the completed capture when storage is unavailable", () => {
  const newer = { ...submitted, out: "/synthetic/newer" };
  let saved = JSON.stringify(newer);
  const storage = {
    getItem: () => saved,
    setItem: (_key: string, value: string) => {
      saved = value;
    },
  };
  expect(persistCaptureCompletion("fixture", submitted, result, storage)).toBe(false);
  expect(JSON.parse(saved)).toEqual(newer);
  expect(
    persistCaptureCompletion("fixture", submitted, result, {
      getItem: () => JSON.stringify(submitted),
      setItem: () => {
        throw new Error("storage unavailable");
      },
    }),
  ).toBe(false);
});
