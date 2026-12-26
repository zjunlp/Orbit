import { createHash } from "node:crypto";
import type { BenchSplitManifest } from "@zjunlp/orbit/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { TaskFileSummary } from "../src/pages/bench/TaskFilePicker.tsx";
import {
  persistTaskFileDraft,
  restoreTaskFileDraft,
  TASK_FILE_LIMIT,
  taskFileInput,
  taskSelectionError,
} from "../src/pages/bench/task-file.ts";

const bytes = (text: string) => new TextEncoder().encode(text);
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const manifest = (content: string): BenchSplitManifest => ({
  version: 1,
  algorithm: "sha256-stratified-v1",
  seed: 42,
  stratify: null,
  benchmark: {
    registration: "fixture",
    identity: { id: "fixture", version: "1", variant: null },
    source: null,
    settingsSha256: "a".repeat(64),
  },
  proportions: { evolve: 0.6, gate: 0.2, final: 0.2 },
  population: { count: 3, taskSet: "a".repeat(12), listingSha256: "b".repeat(64) },
  unsupported: 0,
  files: {
    evolve: { path: "evolve.txt", sha256: sha("evolve\n"), taskSet: "c".repeat(12), count: 1 },
    gate: { path: "gate.txt", sha256: sha(content), taskSet: "d".repeat(12), count: 1 },
    final: { path: "final.txt", sha256: sha("final\n"), taskSet: "e".repeat(12), count: 1 },
  },
});

it("hashes exact imported UTF-8 bytes while parsing BOM, CRLF and whitespace only for selection", async () => {
  const content = "\uFEFF  click  \r\n\r\n";
  const { input, tasks } = await taskFileInput(bytes(content));
  expect(input).toEqual({ content, sha256: sha(content) });
  expect(tasks).toEqual(["click"]);
  expect(input.sha256).not.toBe(sha("click\n"));
});

it("preserves imported frozen provenance and refuses hash or count mismatches", async () => {
  const content = "click\n";
  const frozen = manifest(content);
  const { input } = await taskFileInput(bytes(content), JSON.stringify(frozen));
  expect(input.frozen).toEqual({ partition: "gate", manifest: frozen });
  await expect(taskFileInput(bytes("click\r\n"), JSON.stringify(frozen))).rejects.toThrow(
    /SHA-256/,
  );
  await expect(taskFileInput(bytes(content), JSON.stringify(frozen), "final")).rejects.toThrow(
    /SHA-256/,
  );
  frozen.files.gate.count = 2;
  await expect(taskFileInput(bytes(content), JSON.stringify(frozen))).rejects.toThrow(/task count/);
  await expect(taskFileInput(bytes(content), "")).rejects.toThrow(/valid JSON/);
  await expect(taskFileInput(bytes(content), "{}")).rejects.toThrow(/version 1/);
});

it("rejects invalid UTF-8, oversized files, duplicate task IDs and empty selections", async () => {
  await expect(taskFileInput(new Uint8Array([0xff]))).rejects.toThrow(/UTF-8/);
  await expect(taskFileInput(new Uint8Array(TASK_FILE_LIMIT + 1))).rejects.toThrow(/8 MiB/);
  await expect(taskFileInput(bytes("click\n click\n"))).rejects.toThrow(/duplicate/);
  await expect(taskFileInput(bytes("\r\n"))).rejects.toThrow(/empty/);
  expect(taskSelectionError({ required: true })).toMatch(/Choose a task file/);
  expect(taskSelectionError({ required: false })).toBeUndefined();
  expect(taskSelectionError({ required: true, pending: true })).toMatch(/finish loading/);
});

it("explains frozen partition purpose and distinguishes a plain imported task file", async () => {
  const { input } = await taskFileInput(bytes("click\n"), JSON.stringify(manifest("click\n")));
  const html = renderToStaticMarkup(<TaskFileSummary selection={{ required: true, input }} />);
  expect(html).toContain("Frozen gate partition");
  expect(html).toContain("Held-out tasks");
  expect(html).toContain(input.sha256);
  expect(
    renderToStaticMarkup(
      <TaskFileSummary selection={{ required: true, input: { ...input, frozen: undefined } }} />,
    ),
  ).toContain("not a frozen split");
});

it("restores exact frozen drafts and requires reimport when storage cannot hold their content", async () => {
  const saved = new Map<string, string>();
  let quota = false;
  const storage = {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (quota && value.includes('"content"')) throw new Error("quota");
      saved.set(key, value);
    },
    removeItem: (key: string) => {
      saved.delete(key);
    },
  };
  const { input } = await taskFileInput(bytes("\uFEFFclick\r\n"));
  const draft = { benchmark: "fixture", selection: { required: true, input } };
  const fallback = { benchmark: "", selection: { required: false } };
  expect(persistTaskFileDraft("draft", draft, storage)).toBe(true);
  expect(restoreTaskFileDraft("draft", fallback, storage)).toEqual({
    ...draft,
    selection: { ...draft.selection, tasks: ["click"] },
  });
  quota = true;
  expect(persistTaskFileDraft("draft", draft, storage)).toBe(false);
  expect(restoreTaskFileDraft("draft", fallback, storage)).toMatchObject({
    benchmark: "fixture",
    selection: { required: true, error: expect.stringContaining("could not be restored") },
  });
  expect(restoreTaskFileDraft("draft", fallback, storage).selection.input).toBeUndefined();
  expect(persistTaskFileDraft("draft", { ...draft, selection: { required: false } }, storage)).toBe(
    true,
  );
  expect(restoreTaskFileDraft("draft", fallback, storage).selection.required).toBe(false);
});

it("explains the secure-context requirement when browser SHA-256 is unavailable", async () => {
  vi.stubGlobal("crypto", {});
  try {
    await expect(taskFileInput(bytes("click\n"))).rejects.toThrow(/HTTPS or localhost/);
  } finally {
    vi.unstubAllGlobals();
  }
});
