import { useEffect, useMemo, useRef } from "react";
import { ReadStatus } from "../../components/ReadStatus.tsx";
import { Loading } from "../../components/ui.tsx";
import { api } from "../../lib/api.ts";
import { useAsync } from "../../lib/use.ts";
import type { EvaluationProgress } from "./evaluation-detail.ts";
import { invalidReportVersion, reportSelection } from "./inspection.ts";

export function useReports(
  id: string,
  query: URLSearchParams,
  browse = false,
  generation: EvaluationProgress["generation"] = 0,
) {
  const { requested, invalid, revision } = reportSelection(query);
  const index = useAsync(
    async (signal) => ({
      reports: browse ? await api.benchReportVersions(id, signal) : [],
      receivedAt: new Date().toISOString(),
    }),
    [id, browse, browse ? generation : 0],
    { resetKey: browse ? id : null },
  );
  const versions = useMemo(
    () =>
      (index.data?.reports ?? [])
        .filter((r) => r.jobId === id)
        .sort((a, b) => b.revision - a.revision),
    [id, index.data],
  );
  // A pinned report can be opened independently of the list or a later rescore.
  const selected = useAsync(
    async (signal) => {
      if (revision === null) return null;
      const reports = await api.benchReports(id, signal, revision);
      const report = reports.find((r) => r.jobId === id && String(r.revision) === revision);
      return { report, receivedAt: new Date().toISOString() };
    },
    [id, revision],
    { resetKey: JSON.stringify([id, revision]) },
  );
  const report = selected.data?.report;
  const listed = versions.some((entry) => String(entry.revision) === revision);
  // The first index may already contain a report missed by a concurrent read.
  // useAsync clears data on a new selection and retains it while retrying.
  const retried = useRef(false);
  useEffect(() => {
    if (!selected.data) retried.current = false;
    else if (listed && !report && !selected.error && !selected.loading && !retried.current) {
      retried.current = true;
      selected.reload();
    }
  }, [listed, report, selected.data, selected.error, selected.loading, selected.reload]);
  const problem = invalid ? (
    <div className="callout" role="alert">
      {invalidReportVersion}
    </div>
  ) : selected.error ? (
    <ReadStatus state={selected} label="saved report" />
  ) : requested !== null && !report ? (
    selected.loading ? (
      <Loading what="Loading saved report" />
    ) : (
      <div className="callout" role="alert">
        Report r{requested} was not found.{" "}
        <button
          type="button"
          className="btn sm"
          disabled={selected.loading}
          aria-busy={selected.loading}
          onClick={selected.reload}
        >
          {selected.loading ? "Retrying…" : "Retry"}
        </button>
      </div>
    )
  ) : null;
  const notice = (
    <>
      {index.error && <ReadStatus state={index} label="report versions" />}
      {problem}
    </>
  );
  const reload = () => {
    if (browse) index.reload();
    if (revision !== null) selected.reload();
  };
  return { requested, invalid, listed, report, versions, reload, notice };
}
