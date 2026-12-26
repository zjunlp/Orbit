import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { reportDeletion } from "../components/CleanupNotice.tsx";
import { ExportMenu } from "../components/ExportMenu.tsx";
import { FolderFilter, MoveDialog } from "../components/Folders.tsx";
import { IconCompare, IconFolder, IconLayers, IconX } from "../components/icons.tsx";
import { Pager, pageRange } from "../components/Pager.tsx";
import { ReadStatus } from "../components/ReadStatus.tsx";
import { ConfirmDialog, Empty, Kbd, Link, Loading, useNow } from "../components/ui.tsx";
import { api, HttpError, type Run, type RunState } from "../lib/api.ts";
import { folderTree, inFolder } from "../lib/folders.ts";
import { isActive, runPath } from "../lib/format.ts";
import { overlayOpen, useHotkeys } from "../lib/hotkeys.ts";
import { navigate, setHash, setQuery, useLocation } from "../lib/router.ts";
import { reloadRuns, removeRuns, useRuns, useRunsState } from "../lib/runs-store.ts";
import { useScrollRestore } from "../lib/scroll.ts";
import { useAsync } from "../lib/use.ts";
import {
  CancelSelected,
  canDeleteSelectedJob,
  DeleteSelected,
  DeletionList,
  hiddenScope,
} from "./runs/BulkActions.tsx";
import {
  type Entry,
  type Job,
  KINDS,
  type Kind,
  MAX_COMPARE_RUNS,
  matches,
  matchesJob,
  runListHash,
  runListState,
} from "./runs/filters.tsx";
import { GroupRow } from "./runs/GroupRow.tsx";
import { JobRow } from "./runs/JobRow.tsx";
import { type RunJobs, readRunJobs } from "./runs/job-index.ts";
import { RunRow } from "./runs/RunRow.tsx";
import { RunsToolbar } from "./runs/Toolbar.tsx";
import "./runs/workspace.css";

export function Runs() {
  const runs = useRuns();
  const { runs: byId, loaded, error, receivedAt, refreshing, connected } = useRunsState();
  const complete = Boolean(receivedAt);
  const partial = !complete && runs.length > 0;
  const loc = useLocation();
  const q = loc.query.get("q") ?? "";
  const stateParam = loc.query.get("state") ?? "";
  const stateFilter = useMemo(
    () => stateParam.split(",").filter(Boolean) as RunState[],
    [stateParam],
  );
  const flat = loc.query.get("flat") === "1";
  const folder = loc.query.get("folder") ?? "";
  const folders = useAsync(
    async (signal) => ({
      items: await api.folders(signal),
      receivedAt: new Date().toISOString(),
    }),
    [],
    { poll: true, pollMs: 10_000 },
  );
  const tree = useMemo(() => folderTree(folders.data?.items ?? []), [folders.data]);
  const [foldersOpen, setFoldersOpen] = useState<boolean>(() => {
    try {
      return localStorage.getItem("orbit.runs.folders") !== "closed";
    } catch {
      return true;
    }
  });
  const toggleFolders = () =>
    setFoldersOpen((prev) => {
      const next = !prev;
      try {
        localStorage.setItem("orbit.runs.folders", next ? "open" : "closed");
      } catch {
        // Ignore storage errors in restricted contexts.
      }
      return next;
    });
  const [moving, setMoving] = useState<string[] | null>(null);
  const kind = (
    KINDS.includes(loc.query.get("kind") as Kind) ? loc.query.get("kind") : "all"
  ) as Kind;
  const { requested, groups, focus } = useMemo(() => runListState(loc.hash), [loc.hash]);
  const select = useCallback(
    (ids: Iterable<string>) => setHash(runListHash(ids, groups, focus)),
    [groups, focus],
  );
  // Flat rows need no Job data until a filter or selection depends on their owner.
  const needJobs = complete && (!flat || kind !== "all" || !!q.trim() || requested.length > 0);
  const [trialRefresh, setTrialRefresh] = useState(0);
  const jobs = useAsync<RunJobs | null>(
    (signal, previous) =>
      needJobs ? readRunJobs(runs, signal, trialRefresh, previous) : Promise.resolve(null),
    [needJobs, trialRefresh],
    { poll: needJobs, pollMs: 10_000, resetKey: needJobs },
  );
  const jobByGroup = useMemo(() => jobs.data?.groups ?? new Map<string, Job>(), [jobs.data]);
  const checked = jobs.data?.checked;
  const isBench = useCallback(
    (r: Run) => {
      const group = r.spec.group;
      return Boolean(
        group &&
          (jobByGroup.has(group) ||
            r.spec.tags.bench ||
            (group.startsWith("bench-") && !checked?.has(group))),
      );
    },
    [jobByGroup, checked],
  );
  const [deleting, setDeleting] = useState<{ ids: string[]; warning: string } | null>(null);
  const [deletingJob, setDeletingJob] = useState<{
    job: Job;
    ids: string[];
    warning: string;
    conflict?: string;
  } | null>(null);
  const selected = useMemo(
    () => new Set(complete ? requested.filter((id) => byId.has(id)) : []),
    [requested, byId, complete],
  );
  const jobBlocked = useMemo(() => {
    if (!deletingJob) return;
    if (deletingJob.conflict) return deletingJob.conflict;
    if (error || jobs.error) return "Refresh Runs and check the selection before deleting.";
    const job = jobByGroup.get(`bench-${deletingJob.job.id}`);
    if (!canDeleteSelectedJob(job, deletingJob.ids, selected, runs))
      return "The evaluation or selected Runs changed. Close this dialog and review the selection.";
  }, [deletingJob, selected, runs, jobByGroup, error, jobs.error]);
  useEffect(() => {
    if (loaded && !error && selected.size < requested.length) select(selected);
  }, [selected, requested, loaded, error, select]);
  const [cursorKey, setCursorKey] = useState<string | null | undefined>(focus);
  const search = useRef<HTMLInputElement>(null);
  const anyActive = runs.some((r) => isActive(r.state));
  const now = useNow(1000, anyActive);
  const pageParam = loc.query.get("page");
  const scrollKey = pageParam ? `runs:${pageParam}` : "runs";
  const list = useScrollRestore<HTMLDivElement>(scrollKey, complete && runs.length > 0);

  const terms = useMemo(() => q.toLowerCase().split(/\s+/).filter(Boolean), [q]);
  const searching = terms.length > 0;
  const searchText = useMemo(() => (searching ? new WeakMap<Run, string>() : null), [searching]);
  const matchedGroups = useMemo(() => {
    const matched = new Set<string>();
    if (terms.length)
      for (const [group, job] of jobByGroup) if (matchesJob(job, terms)) matched.add(group);
    return matched;
  }, [terms, jobByGroup]);
  const matching = useMemo(
    () =>
      runs.filter(
        (r) =>
          inFolder(r.folder, folder) &&
          (kind === "all" || (kind === "bench") === isBench(r)) &&
          (!searchText || matchedGroups.has(r.spec.group ?? "") || matches(r, terms, searchText)),
      ),
    [runs, folder, terms, kind, isBench, matchedGroups, searchText],
  );

  const visible = useMemo(
    () => (stateFilter.length ? matching.filter((r) => stateFilter.includes(r.state)) : matching),
    [matching, stateFilter],
  );
  const filteredOut = useMemo(() => {
    const ids = new Set(selected);
    if (ids.size) for (const run of visible) ids.delete(run.id);
    return ids;
  }, [selected, visible]);
  const counts = useMemo(() => {
    const c: Partial<Record<RunState, number>> = {};
    for (const r of matching) c[r.state] = (c[r.state] ?? 0) + 1;
    return c;
  }, [matching]);

  // Expanding a job fetches its trials. Broad filters must not issue a request per result.
  const filtered = searching || stateFilter.length > 0;
  const autoJob = useMemo(() => {
    let candidate: string | undefined;
    for (const run of visible) {
      const group = run.spec.group;
      if (!group || !jobByGroup.has(group) || (!filtered && !isActive(run.state))) continue;
      if (candidate && candidate !== group) return undefined;
      candidate = group;
    }
    return candidate;
  }, [visible, jobByGroup, filtered]);
  const isExpanded = useCallback(
    (name: string, list: Run[]) =>
      groups.get(name) ??
      (jobByGroup.has(name) ? name === autoJob : filtered || list.some((r) => isActive(r.state))),
    [groups, filtered, jobByGroup, autoJob],
  );

  // Group runs by spec.group; a group sits where its newest run would be.
  // A Run ID can also match other IDs or parameters. Keep the exact hit first and directly openable.
  const exact = useMemo(() => {
    const id = q.trim();
    return id ? visible.find((r) => r.id === id) : undefined;
  }, [q, visible]);
  const grouped = !flat && !partial && !exact;
  const allEntries = useMemo<Entry[]>(() => {
    const out: Entry[] = [];
    const seen = new Map<string, Run[]>();
    for (const r of visible) {
      const g = grouped && r.spec.group;
      if (!g) {
        const row: Entry = { kind: "run", run: r, inGroup: false, key: r.id };
        if (r === exact) out.unshift(row);
        else out.push(row);
        continue;
      }
      let list = seen.get(g);
      if (!list) {
        list = [];
        seen.set(g, list);
        out.push({ kind: "group", name: g, runs: list, key: `g:${g}` });
      }
      list.push(r);
    }
    const rows: Entry[] = [];
    for (const e of out) {
      rows.push(e);
      if (e.kind !== "group") continue;
      if (isExpanded(e.name, e.runs) && !jobByGroup.has(e.name))
        for (const r of [...e.runs].sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1)))
          rows.push({ kind: "run", run: r, inGroup: true, key: r.id });
    }
    return rows;
  }, [visible, grouped, isExpanded, jobByGroup, exact]);

  const range = pageRange(allEntries.length, pageParam);
  const entries = useMemo(
    () => allEntries.slice(range.start, range.end),
    [allEntries, range.start, range.end],
  );
  const hidden = useMemo(() => {
    const ids = new Set(selected);
    if (ids.size)
      for (const entry of entries) {
        if (entry.kind === "run") ids.delete(entry.run.id);
        // An expanded standalone group has individual selectable rows, possibly on later pages.
        else if (jobByGroup.has(entry.name) || !isExpanded(entry.name, entry.runs))
          for (const run of entry.runs) ids.delete(run.id);
      }
    return ids;
  }, [selected, entries, isExpanded, jobByGroup]);
  const elsewhere = hidden.size - filteredOut.size;
  const jump = (page: number, key?: string) => {
    setCursorKey(key);
    setQuery({ page: page > 1 ? String(page) : null }, { hash: runListHash(requested, groups) });
    if (list.current) list.current.scrollTop = 0;
  };

  const toggleGroup = (name: string, list: Run[]) => {
    const next = new Map(groups);
    next.set(name, !isExpanded(name, list));
    setHash(runListHash(requested, next));
  };

  const toggleSel = (ids: string[]) => {
    const n = new Set(selected);
    const all = ids.every((id) => n.has(id));
    for (const id of ids) {
      if (all) n.delete(id);
      else n.add(id);
    }
    select(n);
  };

  // Only initialize once. A search clears the cursor (null) and a refresh can move it off page.
  const first = entries[0]?.key;
  useEffect(() => {
    if (cursorKey === undefined && first && !partial) setCursorKey(first);
  }, [cursorKey, first, partial]);
  const cursor =
    cursorKey === undefined ? 0 : entries.findIndex((entry) => entry.key === cursorKey);
  const keyboardMove = useRef(false);
  const move = (offset: number) => {
    const index =
      cursor < 0 ? (offset > 0 ? range.start : range.end - 1) : range.start + cursor + offset;
    const row = allEntries[index];
    if (!row || overlayOpen()) return;
    keyboardMove.current = true;
    if (index < range.start) jump(range.page - 1, row.key);
    else if (index >= range.end) jump(range.page + 1, row.key);
    else setCursorKey(row.key);
  };

  // Hovering a partially visible row must not scroll it out from under the pointer.
  // biome-ignore lint/correctness/useExhaustiveDependencies: scroll after a keyboard move commits
  useEffect(() => {
    if (!keyboardMove.current) return;
    keyboardMove.current = false;
    const row = list.current?.querySelector<HTMLTableRowElement>("tr.cursor");
    row?.focus({ preventScroll: true });
    row?.scrollIntoView({ block: "nearest" });
  }, [cursor, range.page, list]);

  const current = entries[cursor];
  // Expanded trial links and their pager are not selectable Run rows.
  const focusedDetail = () =>
    document.activeElement?.closest(".runs-table tbody tr:not([tabindex])");
  const compareHref =
    selected.size <= MAX_COMPARE_RUNS
      ? `/compare?ids=${[...selected].map(encodeURIComponent).join(",")}`
      : null;
  useHotkeys({
    j: () => move(1),
    k: () => move(-1),
    ArrowDown: () => move(1),
    ArrowUp: () => move(-1),
    Enter: () => open_(current),
    o: () => open_(current),
    x: () => {
      if (!current || partial || overlayOpen() || focusedDetail()) return;
      setCursorKey(current.key);
      toggleSel(current.kind === "run" ? [current.run.id] : current.runs.map((r) => r.id));
    },
    c: () => !overlayOpen() && selected.size && compareHref && navigate(compareHref),
    "/": () => search.current?.focus(),
    Escape: () => {
      if (!overlayOpen()) select([]);
    },
  });

  function visitRun(id: string) {
    setHash(runListHash(requested, groups, id));
    navigate(runPath(id));
  }

  function open_(e: Entry | undefined) {
    if (!e || overlayOpen()) return;
    const detail = focusedDetail();
    if (detail) return detail.querySelector<HTMLAnchorElement>("a:focus")?.click();
    if (e.kind === "run") visitRun(e.run.id);
    else toggleGroup(e.name, e.runs);
  }

  const showFolders = Boolean(folder || folders.data?.items?.length);
  const setStates = (s: RunState[]) => setQuery({ state: s.join(",") || null, page: null });

  return (
    <>
      <RunsToolbar
        q={q}
        search={search}
        onSearch={(q) => {
          setCursorKey(null);
          setQuery({ q, page: null }, { hash: runListHash(requested, groups) });
          if (list.current) list.current.scrollTop = 0;
        }}
        stateFilter={stateFilter}
        counts={counts}
        setStates={setStates}
        kind={kind}
        flat={flat}
        foldersOpen={foldersOpen}
        folders={tree}
        onToggleFolders={showFolders ? toggleFolders : undefined}
        folder={folder}
        status={{
          data: receivedAt ? { receivedAt } : undefined,
          error,
          loading: refreshing,
          reload: async () => {
            folders.reload();
            await reloadRuns();
            // The first complete snapshot triggers its own read with the new groups.
            if (complete) setTrialRefresh((n) => n + 1);
          },
        }}
      />
      {(partial || (loaded && !connected) || folders.error || jobs.error) && (
        <div className="runs-warning">
          {partial && (
            <div role="status" className="callout warn">
              {refreshing ? "Loading older runs." : "Run history is incomplete."} Showing{" "}
              {runs.length} loaded runs. Grouping and selection resume when all runs load.
            </div>
          )}
          {loaded && !connected && (
            <div role="status" className="callout warn">
              Live updates disconnected. Refresh runs to check for changes.
            </div>
          )}
          {folders.error && <ReadStatus state={folders} label="folders" compact />}
          {jobs.error && <ReadStatus state={jobs} label="evaluations" compact />}
        </div>
      )}
      <Pager range={range} label="Run" jump={jump} />
      <div className="runs-body">
        {showFolders && foldersOpen && (
          <FolderFilter tree={tree} total={runs.length} value={folder} />
        )}
        <div className="page" ref={list} data-scroll-key={scrollKey}>
          {!loaded && !partial ? (
            <Loading what="Loading runs" />
          ) : error && !runs.length ? (
            <Empty title="Could not load runs" />
          ) : runs.length === 0 ? (
            <Empty title="No runs yet" icon={<IconLayers size={32} />}>
              <p>Standalone runs and tasks from evaluations appear here.</p>
              <Link className="btn" href="/bench">
                Go to evaluations
              </Link>
            </Empty>
          ) : partial && !entries.length ? (
            <Empty title="No matches in the loaded runs" />
          ) : !entries.length && jobs.loading && !jobs.data && terms.length ? (
            <Loading what="Loading evaluations" />
          ) : entries.length === 0 ? (
            <Empty title={folder ? `Nothing in ${folder} matches` : "No runs match these filters"}>
              <button
                type="button"
                className="btn"
                onClick={() =>
                  setQuery({ q: null, state: null, folder: null, kind: null, page: null })
                }
              >
                Clear filters
              </button>
            </Empty>
          ) : (
            <table className="table runs-table">
              {/* Widths live in the stylesheet so container queries can shrink and drop columns. */}
              <colgroup>
                <col />
                <col />
                <col />
                <col />
                <col />
                <col />
                <col />
                <col />
                <col />
              </colgroup>
              <thead>
                <tr>
                  <th />
                  <th>State</th>
                  <th>Run</th>
                  <th>Params</th>
                  <th>Resources</th>
                  <th>Agent</th>
                  <th>Code</th>
                  <th>Created</th>
                  <th className="r">Duration</th>
                </tr>
              </thead>
              <tbody>
                {entries[0]?.kind === "run" && entries[0].inGroup && (
                  <tr>
                    <td colSpan={9} className="muted">
                      Continuing group {entries[0].run.spec.group}
                    </td>
                  </tr>
                )}
                {entries.map((e, i) =>
                  e.kind === "group" && jobByGroup.has(e.name) ? (
                    <JobRow
                      key={e.key}
                      job={jobByGroup.get(e.name) as Job}
                      trialRefresh={`${trialRefresh}:${checked?.get(e.name)}`}
                      runs={e.runs}
                      filtered={Boolean(terms.length || stateFilter.length || folder)}
                      expanded={isExpanded(e.name, e.runs)}
                      cursor={i === cursor}
                      selected={e.runs.every((r) => selected.has(r.id))}
                      partial={e.runs.some((r) => selected.has(r.id))}
                      onToggle={() => toggleGroup(e.name, e.runs)}
                      onSelect={() => toggleSel(e.runs.map((r) => r.id))}
                      onCursor={() => setCursorKey(e.key)}
                      now={now}
                    />
                  ) : e.kind === "group" ? (
                    <GroupRow
                      key={e.key}
                      name={e.name}
                      runs={e.runs}
                      expanded={isExpanded(e.name, e.runs)}
                      cursor={i === cursor}
                      selected={e.runs.every((r) => selected.has(r.id))}
                      partial={e.runs.some((r) => selected.has(r.id))}
                      onToggle={() => toggleGroup(e.name, e.runs)}
                      onSelect={() => toggleSel(e.runs.map((r) => r.id))}
                      onCursor={() => setCursorKey(e.key)}
                      now={now}
                    />
                  ) : (
                    <RunRow
                      key={e.key}
                      run={e.run}
                      inGroup={e.inGroup}
                      cursor={i === cursor}
                      selected={selected.has(e.run.id)}
                      onSelect={partial ? undefined : () => toggleSel([e.run.id])}
                      onCursor={() => setCursorKey(e.key)}
                      onOpen={() => visitRun(e.run.id)}
                      now={now}
                    />
                  ),
                )}
              </tbody>
            </table>
          )}
          <div className="selbar" hidden={selected.size === 0}>
            <span role="status">
              <b>{selected.size}</b> selected
              {hidden.size > 0 && <span className="muted"> · {hidden.size} hidden</span>}
              {elsewhere > 0 && <span className="muted"> · {elsewhere} on other pages</span>}
            </span>
            {hidden.size > 0 && hidden.size < selected.size && (
              <button
                type="button"
                className="btn sm"
                onClick={() => select([...selected].filter((id) => !hidden.has(id)))}
              >
                Keep visible only
              </button>
            )}
            {compareHref ? (
              <Link className="btn primary sm" href={compareHref}>
                <IconCompare size={13} /> Compare <Kbd>c</Kbd>
              </Link>
            ) : (
              <span className="muted">Select up to {MAX_COMPARE_RUNS} runs to compare</span>
            )}
            <ExportMenu
              source={{ kind: "runs", ids: selected }}
              primary={false}
              disabled={
                !selected.size ||
                [...selected].some((id) => {
                  const r = byId.get(id);
                  return !r || isActive(r.state) || r.cleanup !== "done";
                })
              }
              reason="Export selected trajectories. All Runs must be finished with confirmed cleanup."
            />
            <button type="button" className="btn sm" onClick={() => setMoving([...selected])}>
              <IconFolder size={13} /> Move to folder
            </button>
            <CancelSelected
              selected={selected}
              hidden={hidden}
              filteredOut={filteredOut}
              runs={runs}
            />
            {selected.size > 0 && !error && !jobs.error && jobs.data && (
              <DeleteSelected
                selected={selected}
                runs={runs}
                isBench={isBench}
                jobs={jobByGroup}
                onDelete={(ids) =>
                  setDeleting({
                    ids,
                    warning: hiddenScope(ids, hidden, filteredOut),
                  })
                }
                onDeleteJob={(job) => {
                  const ids = [...selected].filter(
                    (id) => byId.get(id)?.spec.group === `bench-${job.id}`,
                  );
                  setDeletingJob({ job, ids, warning: hiddenScope(ids, hidden, filteredOut) });
                }}
              />
            )}
            <button
              type="button"
              className="btn ghost sm icon"
              onClick={() => select([])}
              aria-label="Clear run selection"
              title="Clear (Esc)"
            >
              <IconX size={13} />
            </button>
          </div>
        </div>
      </div>
      {moving && (
        <MoveDialog
          ids={moving}
          folders={tree}
          initial={folder}
          onClose={() => setMoving(null)}
          onMoved={(stillOpen) => {
            if (stillOpen && location.pathname === "/runs" && location.hash.slice(1) === loc.hash)
              select([]);
            void reloadRuns();
            folders.reload();
          }}
        />
      )}
      {deletingJob && (
        <ConfirmDialog
          title={`Delete bench job ${deletingJob.job.spec.name ?? deletingJob.job.id}`}
          expected={deletingJob.job.id}
          blocked={jobBlocked}
          action="Delete this job"
          onClose={() => setDeletingJob(null)}
          onConfirm={async () => {
            const r = await api
              .benchDeleteJob(deletingJob.job.id, { expectedRuns: deletingJob.ids })
              .catch((err) => {
                if (err instanceof HttpError && err.status === 409)
                  setDeletingJob((current) =>
                    current === deletingJob ? { ...current, conflict: err.message } : current,
                  );
                throw err;
              });
            removeRuns(r.deleted);
            jobs.reload();
            folders.reload();
            reportDeletion(r, deletingJob.job.id);
          }}
        >
          <p>
            This deletes the job <b>{deletingJob.job.spec.name ?? deletingJob.job.id}</b> (
            {deletingJob.job.spec.benchmark}), its trials and all of their solve and verify runs:
            logs, outputs, reports, Agent sessions and scores.
          </p>
          {deletingJob.warning && <p className="callout warn">{deletingJob.warning}</p>}
          <DeletionList ids={deletingJob.ids} />
        </ConfirmDialog>
      )}
      {deleting && (
        <ConfirmDialog
          title={`Delete ${deleting.ids.length} run${deleting.ids.length > 1 ? "s" : ""}`}
          expected={
            deleting.ids.length === 1
              ? (deleting.ids[0] as string)
              : `delete ${deleting.ids.length} runs`
          }
          action={`Delete ${deleting.ids.length} run${deleting.ids.length > 1 ? "s" : ""}`}
          onClose={() => setDeleting(null)}
          onConfirm={async () => {
            const r = await api.deleteRuns(deleting.ids);
            removeRuns(r.deleted);
            folders.reload();
            reportDeletion(r);
          }}
        >
          <p>
            Their records, logs, metrics, outputs, code snapshots and Agent sessions are removed
            from this machine.
          </p>
          {deleting.warning && <p className="callout warn">{deleting.warning}</p>}
          {deleting.ids.length > 1 && <DeletionList ids={deleting.ids} />}
        </ConfirmDialog>
      )}
    </>
  );
}
