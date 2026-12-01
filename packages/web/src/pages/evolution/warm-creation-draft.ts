import type { Run, RunSpecInput, RunSubmissionLookup } from "@zjunlp/orbit/contracts";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const runId = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const key = (id: string) => `orbit.warm-creation.v1:${id}`;
// A browser-only retry guard survives component remounts when optional storage is unavailable.
const observedRuns = new Map<string, string>();

export interface WarmCreationDraft {
  version: 1;
  requestId: string;
  createdAt: string;
  snapshot?: string;
  runId?: string;
}

export function warmCreationQuery(query: URLSearchParams): {
  requestId?: string;
  runId?: string;
  error?: string;
} {
  if (!query.has("warmRequest") && !query.has("warmRun")) return {};
  const requestId = query.get("warmRequest") ?? "";
  const knownRun = query.get("warmRun") ?? undefined;
  if (
    query.getAll("warmRequest").length !== 1 ||
    !uuid.test(requestId) ||
    query.getAll("warmRun").length > 1 ||
    (knownRun !== undefined && !runId.test(knownRun))
  )
    return {
      error:
        "This environment request link is invalid. Use the original recovery link to check its result.",
    };
  return { requestId: requestId.toLowerCase(), runId: knownRun };
}

export function warmCreationHref(requestId: string, knownRun?: string): string {
  const query = new URLSearchParams({ tab: "environments", warmRequest: requestId });
  if (knownRun) query.set("warmRun", knownRun);
  return `/evolution?${query}`;
}

export function freezeWarmCreation(
  requestId: string,
  spec: RunSpecInput,
  folder = "",
): WarmCreationDraft {
  if (!uuid.test(requestId) || !spec.warm)
    throw new Error("A warm environment and valid request ID are required.");
  return {
    version: 1,
    requestId,
    createdAt: new Date().toISOString(),
    snapshot: JSON.stringify({ input: { requestId, spec }, folder }),
  };
}

export function frozenWarmCreation(
  draft: WarmCreationDraft,
): { input: { requestId: string; spec: RunSpecInput }; folder: string } | undefined {
  try {
    const value = JSON.parse(draft.snapshot ?? "null");
    const spec = value?.input?.spec;
    if (
      value?.input?.requestId === draft.requestId &&
      typeof value.folder === "string" &&
      spec &&
      typeof spec === "object" &&
      spec.warm &&
      typeof spec.warm === "object" &&
      !Array.isArray(spec.warm) &&
      Array.isArray(spec.command) &&
      spec.command.length &&
      spec.command.every((part: unknown) => typeof part === "string") &&
      typeof spec.timeoutMin === "number" &&
      spec.timeoutMin > 0
    )
      return value;
  } catch {}
}

export function restoreWarmCreation(
  requestId: string,
  storage?: Pick<Storage, "getItem">,
): WarmCreationDraft | undefined {
  try {
    const value = JSON.parse(
      (storage ?? sessionStorage).getItem(key(requestId)) ?? "null",
    ) as WarmCreationDraft | null;
    if (
      value?.version !== 1 ||
      value.requestId !== requestId ||
      !uuid.test(requestId) ||
      typeof value.createdAt !== "string" ||
      !Number.isFinite(Date.parse(value.createdAt)) ||
      (value.runId !== undefined && (typeof value.runId !== "string" || !runId.test(value.runId)))
    )
      return;
    return {
      version: 1,
      requestId,
      createdAt: value.createdAt,
      ...(value.runId ? { runId: value.runId } : {}),
      ...(typeof value.snapshot === "string" && frozenWarmCreation(value)
        ? { snapshot: value.snapshot }
        : {}),
    };
  } catch {
    return;
  }
}

export function persistWarmCreation(
  draft: WarmCreationDraft,
  storage?: Pick<Storage, "setItem" | "removeItem">,
): boolean {
  let target: Pick<Storage, "setItem" | "removeItem"> | undefined;
  try {
    target = storage ?? sessionStorage;
    target.setItem(key(draft.requestId), JSON.stringify(draft));
    return Boolean(draft.snapshot);
  } catch {
    try {
      target?.removeItem(key(draft.requestId));
      target?.setItem(key(draft.requestId), JSON.stringify({ ...draft, snapshot: undefined }));
    } catch {}
    return false;
  }
}

export function rememberWarmRun(draft: WarmCreationDraft, id: string): WarmCreationDraft {
  const next = { ...draft, runId: knownWarmRun(draft.requestId) ?? draft.runId ?? id };
  observedRuns.set(draft.requestId, next.runId);
  persistWarmCreation(next);
  return next;
}

export function knownWarmRun(requestId: string): string | undefined {
  return observedRuns.get(requestId) ?? restoreWarmCreation(requestId)?.runId;
}

export function observedRunId(value: unknown): string | undefined {
  if (
    value &&
    typeof value === "object" &&
    "id" in value &&
    typeof value.id === "string" &&
    runId.test(value.id)
  )
    return value.id;
}

export async function warmCreationDigest(draft: WarmCreationDraft): Promise<string> {
  const body = frozenWarmCreation(draft);
  if (!body) throw new Error("The original request body is unavailable.");
  const ordered = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(ordered);
    if (value && typeof value === "object")
      return Object.fromEntries(
        Object.entries(value)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([key, item]) => [key, ordered(item)]),
      );
    return value;
  };
  const bytes = new TextEncoder().encode(
    JSON.stringify(ordered({ spec: body.input.spec, folder: body.folder })),
  );
  return `sha256:${Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

export function warmCreationRunIssue(
  run: Run,
  requestId: string,
  knownRun?: string,
  expectedDigest?: string,
): string | null {
  if (knownRun && run.id !== knownRun)
    return "This request points to a different Run than the previously observed result. It will not be resubmitted.";
  if (
    !run.spec?.warm ||
    run.submission?.requestId !== requestId ||
    !/^sha256:[a-f0-9]{64}$/.test(run.submission?.payloadDigest ?? "")
  )
    return "The returned Run does not confirm this warm creation request. Keep its Run ID for inspection; this request will not be resubmitted.";
  if (expectedDigest && run.submission?.payloadDigest !== expectedDigest)
    return "The Run receipt does not match the frozen inputs and original folder. Inspect the observed Run; this request will not be resubmitted.";
  return null;
}

export function checkedWarmLookup(value: RunSubmissionLookup): Run | null {
  if (
    !value ||
    typeof value !== "object" ||
    !("run" in value) ||
    (value.run !== null && !observedRunId(value.run))
  )
    throw new Error(
      "The daemon did not return a supported request lookup. Check again after updating the daemon; this lookup does not retry creation.",
    );
  return value.run;
}
