import { ReadStatus } from "../../components/ReadStatus.tsx";
import { Loading } from "../../components/ui.tsx";
import { api } from "../../lib/api.ts";
import { useAsync } from "../../lib/use.ts";

export function useReports(id: string, query: URLSearchParams, browse = false, generation = 0) {
  const requested = query.get("report");
  const enabled = browse || requested !== null;
  const revision = browse ? undefined : (requested ?? undefined);
  const state = useAsync(
    async (signal) => ({
      reports: enabled ? await api.benchReports(id, signal, revision) : [],
      receivedAt: new Date().toISOString(),
    }),
    [id, enabled, revision, generation],
    { resetKey: enabled ? id : null },
  );
  const versions = (state.data?.reports ?? [])
    .filter((r) => r.jobId === id)
    .sort((a, b) => b.revision - a.revision);
  const report = versions.find((r) => String(r.revision) === requested);
  const notice = state.error ? (
    <ReadStatus state={state} label="reports" />
  ) : requested !== null && !report ? (
    state.loading ? (
      <Loading what="Loading saved report" />
    ) : (
      <div className="callout" role="alert">
        Report r{requested} was not found.{" "}
        <button type="button" className="btn sm" onClick={state.reload}>
          Retry
        </button>
      </div>
    )
  ) : null;
  return { requested, report, versions, state, notice };
}
