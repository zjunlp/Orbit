import type { CompatibilityCell } from "@zjunlp/orbit/contracts";
import { IconExternal, IconRefresh } from "../../components/icons.tsx";
import { Link } from "../../components/ui.tsx";
import { isCliAgent, type MethodDraft } from "./new-job.ts";
import "./compatibility-status.css";

export function CompatibilityStatus({
  draft,
  cell,
  loading,
  error,
  blocker,
  registryNotice,
}: {
  draft: MethodDraft;
  cell?: CompatibilityCell;
  loading: boolean;
  error: string | null;
  blocker: string | null;
  registryNotice?: string;
}) {
  const cli = isCliAgent(draft.agent);
  let message: string;
  if (blocker) message = `Cannot submit this configuration: ${blocker}`;
  else if (!cli)
    message = draft.candidate
      ? "Candidate execution preserves its source snapshot and settings. The benchmark prepares the environment and grades the result; runtime dependencies must already be available."
      : draft.agent === "external"
        ? "External policies use an installed entrypoint. CLI Agent compatibility does not apply; environment and policy checks remain necessary."
        : draft.agent === "policy"
          ? "Native policies require a frozen sample plan and a registered policy."
          : "This baseline is a control, not a CLI Agent. Its admission follows the benchmark’s declared methods.";
  else if (loading)
    message = "Checking current Agent compatibility. No compatibility result is available yet.";
  else if (error)
    message = `Compatibility unavailable: ${error}. Submission still uses the daemon’s checks.`;
  else if (!cell || cell.state === "unknown")
    message = `Compatibility unknown${cell?.reason ? `: ${cell.reason}` : ". No current result for this Agent"}. Submission still uses the daemon’s checks.`;
  else if (cell.state === "needs-auth")
    message = `${cell.reason ?? "The compatibility check found no compatible auth profile"}. Review the selected profile or refresh after updating credentials.`;
  else
    message =
      "Declared configuration checks allow this Agent. Runtime resources, installation and model connectivity are checked separately.";
  return (
    <section
      className={`bench-compatibility${blocker ? " blocked" : ""}`}
      aria-label={`Compatibility for ${draft.name || draft.agent}`}
    >
      <p role={blocker ? "alert" : "status"}>{message}</p>
      {cli && cell?.eligibleTasks !== undefined && cell.totalTasks !== undefined && (
        <p>
          {cell.eligibleTasks} of {cell.totalTasks} listed tasks admit this Agent.
        </p>
      )}
      {cli && registryNotice && <p>{registryNotice}</p>}
      {cli && (
        <div className="bench-compatibility-links">
          <Link
            href={`/agents?open=${encodeURIComponent(draft.agent)}`}
            target="_blank"
            rel="noreferrer"
            title="Open in a new tab"
          >
            Agent details <IconExternal size={13} />
          </Link>
          <Link href="/settings" target="_blank" rel="noreferrer" title="Open in a new tab">
            Credential settings <IconExternal size={13} />
          </Link>
        </div>
      )}
    </section>
  );
}

export function CompatibilityRefresh({
  loading,
  onRefresh,
}: {
  loading: boolean;
  onRefresh: () => void;
}) {
  return (
    <div className="bench-compatibility-refresh">
      <button type="button" className="btn ghost sm" disabled={loading} onClick={onRefresh}>
        <IconRefresh size={13} className={loading ? "spin" : ""} />
        Refresh configuration checks
      </button>
      <p className="muted">Recheck tasks, Agents and profiles without losing edits.</p>
    </div>
  );
}
