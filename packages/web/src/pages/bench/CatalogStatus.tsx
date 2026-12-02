import { IconLoader } from "../../components/icons.tsx";
import { dateTime } from "../../lib/format.ts";
import type { Async } from "../../lib/use.ts";

export function CatalogStatus({
  state,
  label,
}: {
  state: Async<{ receivedAt: string }>;
  label: string;
}) {
  return (
    <section className="catalog-read-status" aria-label={`${label} read status`}>
      <div className="catalog-read-toolbar">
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
        <button type="button" className="btn sm" onClick={state.reload} disabled={state.loading}>
          <IconLoader size={14} className={state.loading ? "spin" : ""} />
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
