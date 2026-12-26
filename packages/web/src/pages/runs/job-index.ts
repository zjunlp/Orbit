import { api, type BenchJobFilter, type BenchJobSummaryList, type Run } from "../../lib/api.ts";
import { isActive } from "../../lib/format.ts";
import type { Job } from "./filters.tsx";

type Cursor = NonNullable<BenchJobFilter["before"]>;
type Anchor = { before?: Cursor; read: number; newest?: string };

export interface RunJobs {
  groups: Map<string, Job>;
  checked: Map<string, string>;
  anchors: Map<string, Anchor>;
  read: number;
  refresh: number;
  receivedAt: string;
}

/** Keep metadata only for groups present in Runs. Cold history is read on demand, not per poll. */
export async function readRunJobs(
  runs: Run[],
  signal: AbortSignal,
  refresh: number,
  previous?: RunJobs | null,
): Promise<RunJobs> {
  const checked = new Map<string, string>();
  const active = new Set<string>();
  for (const run of runs) {
    const group = run.spec.group;
    if (!group?.startsWith("bench-")) continue;
    if (!checked.has(group)) checked.set(group, run.id);
    if (isActive(run.state)) active.add(group);
  }
  const groups = new Map<string, Job>();
  const anchors: RunJobs["anchors"] = new Map();
  const needed = new Set(checked.keys());
  const read = (previous?.read ?? 0) + 1;
  const include = (page: BenchJobSummaryList, before?: Cursor) => {
    for (const job of page.jobs) {
      const group = `bench-${job.id}`;
      if (checked.has(group)) {
        groups.set(group, job);
        anchors.set(group, { before, read, newest: checked.get(group) });
        needed.delete(group);
      }
      before = { id: job.id, createdAt: job.createdAt };
    }
  };

  if (checked.size) {
    const latest = await api.benchJobSummaries({}, signal);
    include(latest);
    if (needed.size && latest.next === undefined && latest.jobs.length >= 200)
      throw new Error("Update or restart Orbit to read older evaluations.");
    let before = latest.next;
    if (before && needed.size) {
      let oldest: Anchor | undefined;
      if (previous?.refresh === refresh) {
        for (const group of needed) {
          const job = previous.groups.get(group);
          const anchor = previous.anchors.get(group);
          if (!job || !anchor) {
            if (previous.checked.get(group) === checked.get(group)) needed.delete(group);
            continue;
          }
          if (!anchor.before) continue;
          needed.delete(group);
          groups.set(group, job);
          anchors.set(group, anchor);
          if (
            anchor.newest !== checked.get(group) ||
            active.has(group) ||
            job.state === "running" ||
            job.reportDue ||
            job.summary.some((s) => s.pending)
          ) {
            if (!oldest || anchor.read < oldest.read) oldest = anchor;
          }
        }
      }
      // Rotate one bounded window across older active jobs and short retries between polls.
      if (!needed.size && oldest?.before) {
        include(
          await api.benchJobSummaries({ before: oldest.before, limit: 50 }, signal),
          oldest.before,
        );
      } else {
        while (before && needed.size) {
          signal.throwIfAborted();
          const page = await api.benchJobSummaries({ before, limit: 1000 }, signal);
          if (
            page.next === undefined ||
            (page.next &&
              (page.next.createdAt > before.createdAt ||
                (page.next.createdAt === before.createdAt && page.next.id >= before.id)))
          )
            throw new Error(
              "Could not advance through older evaluations. Update or restart Orbit.",
            );
          include(page, before);
          before = page.next;
        }
      }
    }
  }
  return { groups, anchors, checked, refresh, read, receivedAt: new Date().toISOString() };
}
