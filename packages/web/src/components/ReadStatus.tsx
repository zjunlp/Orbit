import { dateTime } from "../lib/format.ts";
import type { Async } from "../lib/use.ts";
import { IconRefresh } from "./icons.tsx";

/**
 * Freshness of one read. A healthy read stays quiet (receipt time and an icon refresh); a failed
 * read shows a labelled retry and explains what is still on screen.
 */
export function ReadStatus({
  state,
  label,
  compact = false,
}: {
  state: Async<{ receivedAt: string } | null>;
  label: string;
  compact?: boolean;
}) {
  const action = `${state.error ? "Retry" : "Refresh"} ${label}`;
  const quiet = !state.error;
  return (
    <section
      className={`read-status${compact ? " is-compact" : ""}${quiet ? " is-quiet" : ""}`}
      aria-label={`${label} read status`}
    >
      <div className="read-status-toolbar">
        <span className="sub" role="status">
          {state.loading && !state.data ? (
            `Loading ${label}…`
          ) : state.data ? (
            <>
              {quiet ? "Updated" : "Loaded"}{" "}
              <time dateTime={state.data.receivedAt}>{dateTime(state.data.receivedAt)}</time>
            </>
          ) : (
            `No ${label} loaded`
          )}
        </span>
        <button
          type="button"
          className={quiet ? "btn ghost sm icon" : "btn sm"}
          onClick={state.reload}
          aria-label={action}
          title={quiet || compact ? action : undefined}
          disabled={state.loading}
          aria-busy={state.loading}
        >
          <IconRefresh size={13} className={state.loading ? "spin" : ""} />
          {!quiet && action}
        </button>
      </div>
      {state.error && (
        <div className="callout" role="alert">
          {state.data ? `Showing the last loaded ${label}. ` : ""}
          {state.error}
        </div>
      )}
    </section>
  );
}
