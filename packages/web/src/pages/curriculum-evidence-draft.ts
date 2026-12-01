import type { CurriculumEvidence, CurriculumNext } from "@zjunlp/orbit/contracts";

export type EvidenceRound = { key: string; editorRun: string; training: string; gate: string };
export interface EvidenceDraft {
  rounds: EvidenceRound[];
  dataset: string;
  report: string;
  stop: "rounds-complete" | "budget" | "editor-failed" | "no-change" | "user-stop";
  extraRuns: string;
  extraJobs: string;
}
interface DraftEntry {
  version: 1;
  scope: string;
  revision: string;
  value: EvidenceDraft;
}
export interface EvidenceDraftSnapshot {
  entry: DraftEntry;
  storageAvailable: boolean;
  lostEdits?: boolean;
}
export type EvidenceDraftCache = Map<string, EvidenceDraftSnapshot>;
type DraftStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;
const prefix = "orbit.curriculum-evidence.v1:";
const activePrefix = "orbit.curriculum-evidence-active.v1:";
let revision = 0;

export function evidenceDraftScope(
  plan: string,
  chain: CurriculumNext,
  repair?: Pick<CurriculumEvidence, "id" | "input" | "parent" | "endpoint">,
): string {
  return JSON.stringify([
    plan,
    chain.order,
    chain.replicate,
    repair?.input.kind ?? chain.status,
    chain.stage,
    repair?.parent ?? chain.parent.revision,
    repair?.endpoint ?? chain.parent.revision,
    repair?.id ?? null,
  ]);
}

function validValue(value: unknown): value is EvidenceDraft {
  if (!value || typeof value !== "object") return false;
  const item = value as Partial<EvidenceDraft>;
  return (
    Array.isArray(item.rounds) &&
    item.rounds.length <= 100 &&
    item.rounds.every(
      (round) =>
        round &&
        [round.key, round.editorRun, round.training, round.gate].every(
          (field) => typeof field === "string",
        ),
    ) &&
    new Set(item.rounds.map((round) => round.key)).size === item.rounds.length &&
    [item.dataset, item.report, item.extraRuns, item.extraJobs].every(
      (field) => typeof field === "string",
    ) &&
    ["rounds-complete", "budget", "editor-failed", "no-change", "user-stop"].includes(
      item.stop ?? "",
    )
  );
}

function entry(scope: string, value: EvidenceDraft): DraftEntry {
  return { version: 1, scope, revision: `${Date.now()}-${++revision}`, value };
}
function unsaved(entry: DraftEntry): string {
  return JSON.stringify({
    version: 1,
    scope: entry.scope,
    revision: entry.revision,
    unsaved: true,
  });
}

export function loadEvidenceDraft(
  scope: string,
  initial: EvidenceDraft,
  cache: EvidenceDraftCache,
  storage?: DraftStorage,
): EvidenceDraftSnapshot {
  const cached = cache.get(scope);
  if (cached) return cached;
  let storageAvailable = true;
  let lostEdits = false;
  try {
    const raw = (storage ?? sessionStorage).getItem(prefix + scope);
    if (raw && raw.length <= 2_000_000) {
      const saved = JSON.parse(raw) as DraftEntry & { unsaved?: boolean };
      if (saved?.version === 1 && saved.scope === scope && saved.unsaved === true) {
        storageAvailable = false;
        lostEdits = true;
      }
      if (
        !lostEdits &&
        saved?.version === 1 &&
        saved.scope === scope &&
        typeof saved.revision === "string" &&
        validValue(saved.value)
      ) {
        const result = { entry: saved, storageAvailable: true };
        cache.set(scope, result);
        return result;
      }
    }
  } catch {
    storageAvailable = false;
  }
  const result = {
    entry: entry(scope, initial),
    storageAvailable,
    ...(lostEdits ? { lostEdits } : {}),
  };
  cache.set(scope, result);
  return result;
}

export function saveEvidenceDraft(
  scope: string,
  value: EvidenceDraft,
  cache: EvidenceDraftCache,
  storage?: DraftStorage,
): EvidenceDraftSnapshot {
  const result = { entry: entry(scope, value), storageAvailable: true };
  let target: DraftStorage | undefined;
  try {
    target = storage ?? sessionStorage;
    target.setItem(prefix + scope, JSON.stringify(result.entry));
  } catch {
    result.storageAvailable = false;
    try {
      target?.removeItem(prefix + scope);
    } catch {
      /* A blocked storage provider may reject removals too. */
    }
    try {
      target?.setItem(prefix + scope, unsaved(result.entry));
    } catch {
      /* Never keep an older draft merely because the new value exceeded quota. */
    }
  }
  cache.set(scope, result);
  return result;
}

export function clearEvidenceDraft(
  submitted: EvidenceDraftSnapshot,
  cache: EvidenceDraftCache,
  storage?: DraftStorage,
): boolean {
  const scope = submitted.entry.scope;
  const raw = JSON.stringify(submitted.entry);
  if (JSON.stringify(cache.get(scope)?.entry) !== raw) return false;
  cache.delete(scope);
  try {
    const target = storage ?? sessionStorage;
    const saved = target.getItem(prefix + scope);
    if (saved === raw || saved === unsaved(submitted.entry)) target.removeItem(prefix + scope);
  } catch {
    // Browser persistence is optional; successful evidence remains in the daemon.
  }
  return true;
}

export function activeEvidenceDraft(
  plan: string,
  storage?: Pick<Storage, "getItem">,
): string | null {
  try {
    return (storage ?? sessionStorage).getItem(activePrefix + plan);
  } catch {
    return null;
  }
}

export function rememberActiveEvidenceDraft(plan: string, scope: string | null): void {
  try {
    if (scope) sessionStorage.setItem(activePrefix + plan, scope);
    else sessionStorage.removeItem(activePrefix + plan);
  } catch {
    // The currently open form is still usable without browser storage.
  }
}
