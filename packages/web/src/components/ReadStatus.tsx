import { dateTime } from "../lib/format.ts";
import type { Async } from "../lib/use.ts";
import { IconLoader } from "./icons.tsx";

export function ReadStatus({
  state,
  label,
}: {
  state: Async<{ receivedAt: string }>;
  label: string;
}) {
  return (
    <section className="read-status" aria-label={`${label} read status`}>
      <div className="read-status-toolbar">
        <span className="sub" role="status">
          {state.loading ? (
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
          disabled={state.loading}
        >
          <IconLoader size={13} className={state.loading ? "spin" : ""} />
          {state.error ? "Retry" : "Refresh"} {label}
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
