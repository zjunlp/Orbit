import { useEffect } from "react";
import type { BenchJob, CatalogEntry, MethodSummary } from "../../lib/api.ts";

// First-time setup may finish in the CLI or another tab.
export function useRegistrationRefreshOnFocus(needed: boolean, reload: () => void) {
  useEffect(() => {
    if (!needed) return;
    window.addEventListener("focus", reload);
    return () => window.removeEventListener("focus", reload);
  }, [needed, reload]);
}

type CalState = "passed" | "failed" | "running" | "none";

export function calState(e: CatalogEntry): CalState {
  const r = e.calibrations[0];
  if (!r) return "none";
  if (r.phase !== "done") return "running";
  return r.calibrated ? "passed" : "failed";
}

export const jobLabel = (j: { id: string; spec: { name?: string } }) => j.spec.name ?? j.id;

const JOB_STATE: Record<BenchJob["state"], { label: string; color: string }> = {
  running: { label: "Running", color: "var(--st-running)" },
  done: { label: "Done", color: "var(--st-succeeded)" },
  cancelled: { label: "Cancelled", color: "var(--st-cancelled)" },
};

export function JobState({ state }: { state: BenchJob["state"] }) {
  const s = JOB_STATE[state];
  return (
    <span className="badge" style={{ "--c": s.color } as React.CSSProperties}>
      {state === "running" && <span className="dot pulse" />}
      {s.label}
    </span>
  );
}

/** Stacked valid / invalid / unknown / pending bar. */
export function EvalBar({ s }: { s: MethodSummary }) {
  const part = (n: number, c: string, label: string) =>
    n > 0 && (
      <span title={`${n} ${label}`} style={{ width: `${(100 * n) / s.trials}%`, background: c }} />
    );
  return (
    <div className="evalbar">
      {part(s.valid, "var(--st-succeeded)", "valid")}
      {part(s.invalid, "var(--st-failed)", "invalid")}
      {part(s.unknown, "var(--st-cancelled)", "unknown")}
      {part(s.pending, "var(--st-queued)", "pending")}
    </div>
  );
}

export const summaryTitle = (s: MethodSummary) =>
  `${s.valid} valid · ${s.invalid} invalid · ${s.unknown} unknown · ${s.pending} pending`;
