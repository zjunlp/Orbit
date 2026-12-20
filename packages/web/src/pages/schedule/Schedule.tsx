import type { ScheduleTrace } from "@zjunlp/orbit/contracts";
import { validateScheduleTrace } from "@zjunlp/orbit/schedule-trace";
import { useCallback, useEffect, useRef, useState } from "react";
import { PageHeader } from "../../components/PageHeader.tsx";
import { TopBar } from "../../components/TopBar.tsx";
import { Link } from "../../components/ui.tsx";
import { api } from "../../lib/api.ts";
import { useLocation } from "../../lib/router.ts";
import { Explorer } from "./Explorer.tsx";
import { example } from "./example.ts";
import "./schedule.css";

function download(trace: ScheduleTrace) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(trace)], { type: "application/json" }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `orbit-${trace.startMs}.schedule.json`;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

export function Schedule() {
  const jobs = useLocation().query.get("jobs") ?? "";
  return <Workspace key={jobs} jobs={jobs} />;
}

function Workspace({ jobs }: { jobs: string }) {
  const input = useRef<HTMLInputElement>(null);
  const current = useRef<AbortController | null>(null);
  const [snapshot, setSnapshot] = useState<{ data: ScheduleTrace; source: string; id: number }>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [drag, setDrag] = useState(false);
  const load = useCallback(
    async (source: string, read: (signal: AbortSignal) => Promise<unknown>) => {
      current.current?.abort();
      const controller = new AbortController();
      current.current = controller;
      const { signal } = controller;
      setBusy(true);
      setError("");
      try {
        const raw = await read(signal);
        if (signal.aborted) return;
        const data = validateScheduleTrace(raw);
        setSnapshot((prev) => ({ data, source, id: 1 + (prev?.id ?? 0) }));
      } catch (e) {
        if (!signal.aborted)
          setError(
            e instanceof SyntaxError
              ? "Invalid JSON. Check the file and try again."
              : (e as Error).message,
          );
      } finally {
        if (!signal.aborted) setBusy(false);
      }
    },
    [],
  );
  const fetchJobs = useCallback(() => {
    if (jobs)
      void load("Orbit snapshot", (signal) =>
        api.benchScheduleTrace({ jobIds: jobs.split(",") }, signal),
      );
  }, [jobs, load]);
  useEffect(() => {
    fetchJobs();
    return () => current.current?.abort();
  }, [fetchJobs]);
  function open(files: FileList | null) {
    const file = files?.item(0);
    if (!file) return;
    void load("Local file", async () => {
      if (files?.length !== 1) throw new Error("Open one schedule file at a time.");
      if (file.size > 64 * 1024 * 1024) throw new Error("File exceeds 64 MiB. Export fewer jobs.");
      return JSON.parse(await file.text());
    });
  }
  return (
    <>
      <TopBar crumbs={[{ label: "Schedule" }]} />
      <div
        className="page"
        onDragOver={(e) => {
          e.preventDefault();
          setDrag(true);
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDrag(false);
        }}
        onDrop={(e) => {
          e.preventDefault();
          setDrag(false);
          open(e.dataTransfer.files);
        }}
      >
        <div className={`page-pad sc-page ${drag ? "sc-drop" : ""}`}>
          <PageHeader
            title={snapshot?.data.title ?? "Schedule"}
            description={
              snapshot
                ? `${snapshot.source} · ${snapshot.data.runs.length.toLocaleString()} runs · ${Intl.DateTimeFormat().resolvedOptions().timeZone}`
                : "Inspect queueing, startup, execution and cleanup on a shared time axis."
            }
          >
            {jobs && (
              <button type="button" className="btn" onClick={fetchJobs}>
                Reload jobs
              </button>
            )}
            {snapshot && (
              <button type="button" className="btn" onClick={() => download(snapshot.data)}>
                Download
              </button>
            )}
            <input
              ref={input}
              type="file"
              aria-label="Schedule file"
              hidden
              accept=".json,application/json"
              onChange={(e) => {
                open(e.target.files);
                e.target.value = "";
              }}
            />
            <button type="button" className="btn primary" onClick={() => input.current?.click()}>
              Open JSON
            </button>
          </PageHeader>
          {error && (
            <div role="alert" className="sc-error">
              {error}
            </div>
          )}
          {busy && <div role="status">Reading schedule…</div>}
          {snapshot ? (
            <Explorer
              key={snapshot.id}
              trace={snapshot.data}
              update={(data) => setSnapshot({ ...snapshot, data })}
            />
          ) : (
            !busy && (
              <div className="sc-empty">
                <div className="sc-demo" aria-hidden="true">
                  <i />
                  <i />
                  <i />
                  <i />
                </div>
                <h2>Drop a schedule file here</h2>
                <p>
                  Use an <code>orbit.schedule</code> v1 JSON file up to 64 MiB.
                  <br />
                  Files stay in this tab and are discarded on reload.
                </p>
                <div className="row">
                  <button
                    type="button"
                    className="btn"
                    onClick={() => load("Illustrative data", async () => example())}
                  >
                    Open example
                  </button>
                  <Link className="btn" href="/bench">
                    Select evaluations
                  </Link>
                </div>
                <p>
                  From Evaluations, select jobs and choose <b>Schedule</b>.<br />
                  From the CLI, export a file with
                </p>
                <code>orbit bench trace JOB_ID --json &gt; trace.json</code>
              </div>
            )
          )}
        </div>
      </div>
    </>
  );
}
