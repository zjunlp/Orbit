import { useEffect, useRef, useState } from "react";
import { PAGE_SIZE, Pager, pageRange } from "../../components/Pager.tsx";
import { ReadStatus } from "../../components/ReadStatus.tsx";
import { Empty } from "../../components/ui.tsx";
import { api, type Run, type RunEvent, type RunEvents } from "../../lib/api.ts";
import { dateTime, duration, isActive, utcOffset } from "../../lib/format.ts";
import { useAsync } from "../../lib/use.ts";
import { eventMessage } from "./event-message.ts";

type History = NonNullable<RunEvents["review"]> & {
  events: RunEvent[];
  paged: boolean;
  through: number;
  receivedAt: string;
};

function appendEvents(previous: History | undefined, result: RunEvents): History {
  const after = previous?.through ?? 0;
  // Older daemons ignore page options and may replay rows from earlier reads.
  const added = result.events.filter((e) => e.seq > after);
  const steps =
    result.review?.steps ?? added.filter((e) => e.kind !== "resource_sample" && e.kind !== "note");
  const samples =
    result.review?.samples ?? added.filter((e) => e.kind === "resource_sample").length;
  const current = previous?.events ?? [];
  const events = added.length ? current.concat(added) : current;
  return {
    events: result.review ? events.slice(0, PAGE_SIZE) : events,
    paged: !!result.review,
    through: result.through ?? added.at(-1)?.seq ?? after,
    total: (previous?.total ?? 0) + (result.review?.total ?? added.length),
    samples: (previous?.samples ?? 0) + samples,
    stepCount: (previous?.stepCount ?? 0) + (result.review?.stepCount ?? steps.length),
    steps: (previous?.steps ?? []).concat(steps).slice(-PAGE_SIZE),
    receivedAt: new Date().toISOString(),
  };
}

export function useRunEvents(run: Run, pollMs: number | undefined, connected: boolean) {
  return useAsync<History>(
    async (signal, previous) => {
      const read = (after: number) =>
        api.events(run.id, { after, limit: PAGE_SIZE, view: "review" }, signal);
      const result = await read(previous?.through ?? 0);
      // The daemon may have been downgraded while the browser stayed open.
      if (previous?.paged && !result.review) return appendEvents(undefined, await read(0));
      return appendEvents(previous, result);
    },
    [
      run.id,
      run.state,
      run.cleanup,
      run.recordSync,
      run.note,
      run.trajectory?.digest ?? run.trajectory?.steps,
      connected,
      pollMs,
    ],
    {
      enabled: pollMs !== undefined,
      resetKey: run.id,
      poll: isActive(run.state) || run.cleanup === "pending" || run.recordSync === "pending",
      pollMs,
    },
  );
}

export type EventRead = ReturnType<typeof useRunEvents>;

export function EventsTab({ run, read }: { run: Run; read: EventRead }) {
  const [{ page, after }, setPage] = useState<{ page: number; after?: number }>({ page: 1 });
  const range = pageRange(read.data?.total ?? 0, page);
  const remote = !!read.data?.paged && range.start > 0;
  const detail = useAsync(
    async (signal) => {
      const result = await api.events(
        run.id,
        {
          after,
          offset: after === undefined ? range.start : undefined,
          limit: PAGE_SIZE,
          through: read.data?.through,
        },
        signal,
      );
      let events = result.events;
      if (result.through === undefined) {
        // A legacy daemon may honor after or replay the whole history.
        const start = after === undefined ? range.start : events.findIndex((e) => e.seq > after);
        events = start < 0 ? [] : events.slice(start, start + range.end - range.start);
      }
      return { events, receivedAt: new Date().toISOString() };
    },
    // A full historical page cannot change when more samples arrive.
    [range.end, after],
    { enabled: remote, resetKey: `${run.id}:${range.start}` },
  );
  const previous = useRef(read.data);
  useEffect(() => {
    if (previous.current !== read.data && remote && detail.error && !detail.loading)
      detail.reload();
    previous.current = read.data;
  }, [read.data, remote, detail.error, detail.loading, detail.reload]);
  const rows = remote
    ? (detail.data?.events ?? [])
    : (read.data?.events.slice(range.start, range.end) ?? []);
  const jump = (next: number) => {
    if (next === range.page) return;
    // Keep the same anchor if the last page grows. Random jumps can still use an offset.
    const forward = next === range.page + 1 && rows.length === PAGE_SIZE;
    setPage({ page: next, after: forward ? rows.at(-1)?.seq : undefined });
  };
  const t0 = Date.parse(run.createdAt);
  // Runs almost always stay inside one zone, so label it once in the header; a run that crosses a
  // DST switch keeps a per-row label instead.
  const zones = [...new Set(rows.map((e) => utcOffset(e.at)))];
  const oneZone = zones.length === 1 ? zones[0] : null;
  return (
    <div className="page-pad">
      <ReadStatus label="events" state={read} compact />
      {read.data && !range.count && !read.error && <Empty title="No events recorded" />}
      <Pager label="Event" range={range} jump={jump} />
      {remote && (detail.error || !detail.data) && (
        <ReadStatus label="event page" state={detail} compact />
      )}
      {rows.length > 0 && (
        // biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard access to the horizontal event table.
        <section aria-label="Event records" tabIndex={0} style={{ overflowX: "auto" }}>
          <table className="table compact" style={{ minWidth: 640 }}>
            <thead>
              <tr>
                <th style={{ width: 50 }}>#</th>
                <th style={{ width: 170 }}>
                  Time{oneZone && <span className="faint"> {oneZone}</span>}
                </th>
                <th style={{ width: 90 }} className="r">
                  Offset
                </th>
                <th style={{ width: 120 }}>Kind</th>
                <th>Message</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((e) => (
                <tr key={e.seq}>
                  <td className="faint mono">{e.seq}</td>
                  <td className="mono muted" title={e.at}>
                    {dateTime(e.at)}
                    {!oneZone && <span className="faint"> {utcOffset(e.at)}</span>}
                  </td>
                  <td className="r mono faint">+{duration(Date.parse(e.at) - t0)}</td>
                  <td className="mono">{e.kind}</td>
                  <td className="wrap" style={{ overflowWrap: "anywhere" }}>
                    {eventMessage(e)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
    </div>
  );
}
