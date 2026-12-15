import { dateTime } from "../lib/format.ts";
import type { Async } from "../lib/use.ts";
import { IconRefresh } from "./icons.tsx";

export function ReadStatus({
  state,
  label,
  compact = false,
}: {
  state: Async<{ receivedAt: string }>;
  label: string;
  compact?: boolean;
}) {
  const action = `${state.error ? "Retry" : "Refresh"} ${label}`;
  return (
    <section
      className={compact ? "read-status is-compact" : "read-status"}
      aria-label={`${label} read status`}
    >
      <div className="read-status-toolbar">
        <span className="sub" role="status">
          {state.loading && !state.data ? (
            `Loading ${label}…`
          ) : state.data ? (
            <>
              Loaded <time dateTime={state.data.receivedAt}>{dateTime(state.data.receivedAt)}</time>
            </>
          ) : (
            `No ${label} loaded`
          )}
        </span>
        <button
          type="button"
          className={state.error ? "btn sm" : "btn ghost sm"}
          onClick={state.reload}
          aria-label={action}
          title={compact ? action : undefined}
          disabled={state.loading}
        >
          <IconRefresh size={13} className={state.loading ? "spin" : ""} />
          {action}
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
