import { useMemo, useState } from "react";
import { toast } from "../../components/ui.tsx";
import { api, type Run } from "../../lib/api.ts";
import { isActive } from "../../lib/format.ts";
import { reloadRuns, upsertRun } from "../../lib/runs-store.ts";

import type { Job } from "./filters.tsx";

/** Confirm the same complete group, even if an earlier scoring finished in another window. */
export function canDeleteSelectedJob(
  job: Job | undefined,
  expected: string[],
  selected: ReadonlySet<string>,
  runs: Run[],
) {
  if (!job || job.state === "running" || !expected.length) return false;
  const remaining = new Set(expected);
  for (const run of runs) {
    if (run.spec.group !== `bench-${job.id}`) continue;
    if (
      !remaining.delete(run.id) ||
      !selected.has(run.id) ||
      isActive(run.state) ||
      run.cleanup !== "done"
    )
      return false;
  }
  return remaining.size === 0;
}

export function DeletionList({ ids }: { ids: string[] }) {
  return (
    <>
      <label htmlFor="delete-run-ids">Run IDs to delete ({ids.length})</label>
      <textarea
        id="delete-run-ids"
        className="input mono"
        readOnly
        spellCheck={false}
        rows={Math.min(7, ids.length + 1)}
        value={ids.join("\n")}
        onKeyDown={(event) => {
          if ((!event.ctrlKey && !event.metaKey) || event.altKey || event.shiftKey) return;
          if (event.key !== "Home" && event.key !== "End") return;
          // Some browsers scroll the enclosing dialog instead of the read-only ID list.
          event.preventDefault();
          const list = event.currentTarget;
          list.scrollTop = event.key === "End" ? list.scrollHeight : 0;
        }}
      />
    </>
  );
}

/**
 * Finished runs outside bench jobs are deleted as runs; a bench job only as a whole, when every
 * run of it is selected and the job is not running. Anything else says why it is left out.
 */
export function DeleteSelected(props: {
  selected: ReadonlySet<string>;
  runs: Run[];
  isBench: (r: Run) => boolean;
  jobs: ReadonlyMap<string, Job>;
  onDelete: (ids: string[]) => void;
  onDeleteJob: (job: Job) => void;
}) {
  const { selected, runs, isBench, jobs } = props;
  const { ok, skipped, whole, partial, blocked } = useMemo(() => {
    const ok: string[] = [];
    let skipped = 0;
    const touched = new Set<Job>();
    const incomplete = new Set<Job>();
    const busy = new Set<Job>();
    for (const run of runs) {
      const chosen = selected.has(run.id);
      const job = jobs.get(run.spec.group ?? "");
      if (job) {
        if (chosen) touched.add(job);
        else incomplete.add(job);
        if (isActive(run.state) || run.cleanup !== "done") busy.add(job);
      } else if (chosen && !isBench(run)) {
        if (isActive(run.state) || run.cleanup !== "done") skipped++;
        else ok.push(run.id);
      }
    }
    const whole = [...touched].filter((job) => !incomplete.has(job));
    const blocked = whole.some((job) => busy.has(job) || job.state === "running");
    return { ok, skipped, whole, partial: touched.size - whole.length, blocked };
  }, [selected, runs, isBench, jobs]);
  return (
    <>
      {ok.length > 0 && (
        <button
          type="button"
          className="btn danger sm"
          onClick={() => props.onDelete(ok)}
          title={
            skipped ? `${skipped} selected run(s) are still active or not cleaned up` : undefined
          }
        >
          Delete {ok.length} run{ok.length > 1 ? "s" : ""}
          {skipped ? ` (${skipped} skipped)` : ""}
        </button>
      )}
      {whole.length === 1 && (
        <button
          type="button"
          className="btn danger sm"
          disabled={blocked}
          title={blocked ? "Wait for the job to stop and all runs to finish cleanup" : undefined}
          onClick={() => props.onDeleteJob(whole[0] as Job)}
        >
          Delete job
        </button>
      )}
      {(whole.length > 1 || partial > 0) && (
        <span className="faint" style={{ fontSize: 12 }}>
          {whole.length > 1
            ? "Select one bench job at a time to delete it"
            : "Runs of a bench job are deleted with the whole job: select its row"}
        </span>
      )}
    </>
  );
}

export function hiddenScope(
  ids: string[],
  hidden: ReadonlySet<string>,
  filteredOut: ReadonlySet<string>,
) {
  const filtered = ids.filter((id) => filteredOut.has(id)).length;
  const elsewhere = ids.filter((id) => hidden.has(id) && !filteredOut.has(id)).length;
  return [
    filtered && `Includes ${filtered} run${filtered === 1 ? "" : "s"} hidden by your filters.`,
    elsewhere && `Includes ${elsewhere} run${elsewhere === 1 ? "" : "s"} on other pages.`,
  ]
    .filter(Boolean)
    .join(" ");
}

export function CancelSelected({
  selected,
  hidden,
  filteredOut,
  runs,
}: {
  selected: ReadonlySet<string>;
  hidden: ReadonlySet<string>;
  filteredOut: ReadonlySet<string>;
  runs: Run[];
}) {
  const active = useMemo(
    () =>
      selected.size
        ? runs.filter(
            (r) => selected.has(r.id) && isActive(r.state) && r.stopRequested !== "cancel",
          )
        : [],
    [runs, selected],
  );
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<{ result: string; messages: Map<string, string> } | null>(
    null,
  );
  const failed = failure ? active.filter((run) => failure.messages.has(run.id)) : [];
  const cancel = async () => {
    const warning = hiddenScope(
      active.map((r) => r.id),
      hidden,
      filteredOut,
    );
    if (
      busy ||
      !confirm([`Cancel ${active.length} active run(s)?`, warning].filter(Boolean).join("\n"))
    )
      return;
    setBusy(true);
    setFailure(null);
    let next = 0;
    let reconcile = false;
    const failures = new Map<string, string>();
    const worker = async () => {
      while (next < active.length) {
        const run = active[next++] as Run;
        try {
          const response = await api.cancel(run.id);
          const current = upsertRun(response, run);
          if (
            current &&
            current !== response &&
            isActive(current.state) &&
            current.stopRequested !== "cancel"
          )
            reconcile = true;
        } catch (error) {
          failures.set(run.id, (error as Error).message);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, active.length) }, worker));
    // A concurrent refresh can supersede several responses. Reconcile them in one read.
    if (reconcile) await reloadRuns();
    setBusy(false);
    const result = `${active.length - failures.size} of ${active.length} cancel request${active.length === 1 ? "" : "s"} accepted`;
    if (failures.size) setFailure({ result, messages: failures });
    toast(result);
  };
  return (
    <>
      {(busy || active.length > 0) && (
        <button type="button" className="btn danger sm" disabled={busy} onClick={cancel}>
          {busy ? "Cancelling…" : `Cancel ${active.length} active`}
        </button>
      )}
      {failure && failed.length > 0 && (
        <span role="alert" className="cancel-error">
          {failure.result}. Failed:{" "}
          {failed.map((run) => `${run.id}: ${failure.messages.get(run.id)}`).join(" · ")}
        </span>
      )}
    </>
  );
}
