import type { BenchSplitManifest, TaskFileInput, TaskPartition } from "@zjunlp/orbit/contracts";
import { hasAsciiControl } from "@zjunlp/orbit/naming";

export const TASK_FILE_LIMIT = 8 * 1024 * 1024;
export const PARTITIONS: TaskPartition[] = ["evolve", "gate", "final"];
export const PARTITION_HELP: Record<TaskPartition, string> = {
  evolve: "Development tasks for iteration and debugging.",
  gate: "Held-out tasks for selecting a candidate against its parent.",
  final: "Final evaluation tasks. Keep these out of iteration and candidate selection.",
};

export interface TaskFileSelection {
  required: boolean;
  input?: TaskFileInput;
  tasks?: string[];
  pending?: boolean;
  error?: string;
}

export function taskFileTasks(content: string): string[] {
  const tasks = content
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (!tasks.length) throw new Error("The task file is empty.");
  if (tasks.length > 100_000) throw new Error("The task file has more than 100,000 task IDs.");
  if (tasks.some((id) => id.length > 4096 || hasAsciiControl(id)))
    throw new Error("Each task ID must fit on one line without control characters.");
  if (new Set(tasks).size !== tasks.length)
    throw new Error("The task file contains duplicate task IDs.");
  return tasks;
}

export async function taskFileInput(
  bytes: Uint8Array,
  manifestText?: string,
  partition?: TaskPartition,
): Promise<{ input: TaskFileInput; tasks: string[] }> {
  if (bytes.byteLength > TASK_FILE_LIMIT) throw new Error("The task file exceeds 8 MiB.");
  let content: string;
  try {
    content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Error("The task file must be valid UTF-8.");
  }
  const tasks = taskFileTasks(content);
  if (!globalThis.crypto?.subtle)
    throw new Error(
      "Task-file integrity checks require a secure browser context. Open Orbit using HTTPS or localhost, then import the file again.",
    );
  const sha256 = Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(bytes))),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
  const input: TaskFileInput = { content, sha256 };
  if (manifestText === undefined) return { input, tasks };
  let value: unknown;
  try {
    value = JSON.parse(manifestText);
  } catch {
    throw new Error("The split manifest must be valid JSON.");
  }
  const manifest = value as BenchSplitManifest | null;
  if (
    manifest?.version !== 1 ||
    manifest.algorithm !== "sha256-stratified-v1" ||
    !manifest.files ||
    !manifest.benchmark ||
    !manifest.population
  )
    throw new Error("Choose a version 1 Orbit split.json manifest.");
  const matches = PARTITIONS.filter((p) => manifest.files[p]?.sha256 === sha256);
  const selected = partition ?? (matches.length === 1 ? matches[0] : undefined);
  if (!selected || !matches.includes(selected))
    throw new Error("The task file SHA-256 does not match the selected frozen partition.");
  if (manifest.files[selected].count !== tasks.length)
    throw new Error("The task count does not match the frozen partition.");
  // The daemon checks the complete schema, population, benchmark and split algorithm on submission.
  input.frozen = { partition: selected, manifest };
  return { input, tasks };
}

export function taskSelectionError(selection: TaskFileSelection): string | undefined {
  if (selection.pending) return "Wait for the task file to finish loading.";
  if (selection.error) return selection.error;
  if (selection.required && !selection.input)
    return "Choose a task file or explicitly switch to manual task selection.";
  return undefined;
}

export interface TaskFileDraft {
  benchmark: string;
  selection: TaskFileSelection;
}
const restoreNotice =
  "The selected task file could not be restored. Import it again, or explicitly switch to manual task selection.";

export function restoreTaskFileDraft(
  key: string,
  fallback: TaskFileDraft,
  storage?: Pick<Storage, "getItem">,
): TaskFileDraft {
  try {
    const raw = (storage ?? globalThis.sessionStorage)?.getItem(key);
    if (!raw) return fallback;
    const saved = JSON.parse(raw) as TaskFileDraft;
    if (typeof saved?.benchmark !== "string" || typeof saved.selection?.required !== "boolean")
      return fallback;
    if (!saved.selection.required)
      return { benchmark: saved.benchmark, selection: { required: false } };
    const input = saved.selection.input;
    if (
      input &&
      typeof input.content === "string" &&
      /^[a-f0-9]{64}$/.test(input.sha256) &&
      (!input.frozen ||
        (PARTITIONS.includes(input.frozen.partition) &&
          input.frozen.manifest?.files &&
          typeof input.frozen.manifest.benchmark?.registration === "string" &&
          Number.isSafeInteger(input.frozen.manifest.seed)))
    )
      return {
        benchmark: saved.benchmark,
        selection: { required: true, input, tasks: taskFileTasks(input.content) },
      };
    return { benchmark: saved.benchmark, selection: { required: true, error: restoreNotice } };
  } catch {
    return fallback;
  }
}

export function persistTaskFileDraft(
  key: string,
  draft: TaskFileDraft,
  storage?: Pick<Storage, "setItem" | "removeItem">,
): boolean {
  let target: Pick<Storage, "setItem" | "removeItem"> | undefined;
  try {
    target = storage ?? globalThis.sessionStorage;
    target?.setItem(
      key,
      JSON.stringify({
        benchmark: draft.benchmark,
        selection: {
          required: draft.selection.required,
          ...(draft.selection.input ? { input: draft.selection.input } : {}),
        },
      }),
    );
    return Boolean(target);
  } catch {
    try {
      target?.removeItem(key);
      target?.setItem(
        key,
        JSON.stringify({
          benchmark: draft.benchmark,
          selection: { required: draft.selection.required },
        }),
      );
    } catch {
      /* The URL also retains the required-file marker when browser storage is unavailable. */
    }
    return false;
  }
}
