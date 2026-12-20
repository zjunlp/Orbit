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
import { readScheduleFile, scheduleBlob } from "./files.ts";
import "./schedule.css";

async function download(trace: ScheduleTrace, gzip: boolean) {
  const url = URL.createObjectURL(await scheduleBlob(trace, gzip));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `orbit-${trace.startMs}.schedule.json${gzip ? ".gz" : ""}`;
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
  const [saving, setSaving] = useState(false);
  async function save(gzip: boolean) {
    if (!snapshot || saving) return;
    setError("");
    setSaving(true);
    try {
      await download(snapshot.data, gzip);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  }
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
    void load("Local file", async (signal) => {
      if (files?.length !== 1) throw new Error("Open one schedule file at a time.");
      return readScheduleFile(file, signal);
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
              <>
                <button
                  type="button"
                  className="btn"
                  disabled={busy || saving}
                  onClick={() => save(false)}
                >
                  Download
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={busy || saving}
                  onClick={() => save(true)}
                  title="Download a compressed .json.gz file"
                >
                  Gzip
                </button>
              </>
            )}
            <input
              ref={input}
              type="file"
              aria-label="Schedule file"
              hidden
              accept=".json,.gz,.json.gz,application/json,application/gzip,application/x-gzip"
              onChange={(e) => {
                open(e.target.files);
                e.target.value = "";
              }}
            />
            <button
              type="button"
              className="btn primary"
              title="Open .json or .json.gz"
              onClick={() => input.current?.click()}
            >
              Open JSON
            </button>
          </PageHeader>
          {error && (
            <div role="alert" className="sc-error">
              {error}
            </div>
          )}
          {busy && <div role="status">Reading schedule…</div>}
          {saving && <div role="status">Preparing download…</div>}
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
                  Open an <code>orbit.schedule</code> v1, v2 or v3 file (.json or .json.gz), up to
                  256 MiB uncompressed.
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
                <code>orbit bench trace JOB_ID --gzip &gt; trace.json.gz</code>
              </div>
            )
          )}
        </div>
      </div>
    </>
  );
}
