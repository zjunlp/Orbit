import type { EnvironmentKind, Outcome, ReviewFile } from "../../contracts/index.ts";
import { captureFeedback } from "../../records/index.ts";

const REPLAY_KINDS = new Map<string, EnvironmentKind>([
  ["trajectory", "gui"],
  ["episode", "episode"],
  ["conversation", "conversation"],
]);

export const replayKind = (file: ReviewFile) =>
  REPLAY_KINDS.get(file.kind ?? "") ?? REPLAY_KINDS.get(file.fallback ?? "");

export const replayLimit = (kind: EnvironmentKind) =>
  (kind === "conversation" ? 16 : 2) * 1024 * 1024;

export class EnvironmentFileChanged extends Error {}

/** Capture only the replay files declared by this scoring. Missing evidence never changes a grade. */
export async function pinEnvironment(outcome: Outcome, solve: string, verify: string) {
  const files = outcome.review?.files;
  if (!files?.some(replayKind)) return;
  const digests = [];
  for (const file of files) {
    const kind = replayKind(file);
    const dir = file.phase === "verify" ? verify : solve;
    const ref = kind
      ? await captureFeedback(dir, file.path, replayLimit(kind)).catch(() => null)
      : null;
    digests.push(ref?.digest ?? null);
  }
  outcome.environmentDigests = digests;
}
