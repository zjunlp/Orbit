import type { DoctorCheck, DoctorReport } from "@zjunlp/orbit/contracts";
import { useState } from "react";
import { IconBell, IconFolder, IconKey, IconLoader, IconRefresh } from "../components/icons.tsx";
import { PageHeader } from "../components/PageHeader.tsx";
import { ReadStatus } from "../components/ReadStatus.tsx";
import { CopyButton, Link, toast } from "../components/ui.tsx";
import { type AuthProfile, api, type NotifyTarget } from "../lib/api.ts";
import { browserNotify } from "../lib/browser-notify.ts";
import { ago, dateTime, harnessLabel, runPath } from "../lib/format.ts";
import { type Async, useAsync } from "../lib/use.ts";
import "./settings.css";

// Secrets never reach the Web UI: profiles and targets are added with the CLI (stdin / env vars),
// and listed here with masked hints.
const ADD_PROFILE = [
  "# Claude Code through a relay (reads ANTHROPIC_BASE_URL / ANTHROPIC_AUTH_TOKEN)",
  "orbit auth add claude --harness claude-code --kind relay --from-env",
  "# Codex with a separate ChatGPT login",
  "orbit auth add codex --harness codex --kind login",
  "# API key from stdin",
  "orbit auth add oa --harness codex --kind api-key --key-stdin < key.txt",
].join("\n");
const ADD_TARGET = "orbit notify add team --kind feishu --url-env FEISHU_HOOK --on failed,group";

export function Settings() {
  const doctor = useAsync(
    async (signal) => ({
      report: await api.doctor(signal),
      receivedAt: new Date().toISOString(),
    }),
    [],
  );
  const profiles = useAsync(
    async (signal) => ({
      items: await api.authProfiles(signal),
      receivedAt: new Date().toISOString(),
    }),
    [],
  );
  const targets = useAsync(
    async (signal) => ({
      items: await api.notifyTargets(signal),
      receivedAt: new Date().toISOString(),
    }),
    [],
  );
  return (
    <div className="page">
      <div className="page-pad col" style={{ gap: 16 }}>
        <PageHeader
          title="Settings"
          description="Local storage, system checks, credentials and notifications. Add secrets using the CLI."
        />
        <Storage />
        <SystemChecks state={doctor} />

        <section className="card" aria-label="Auth profiles">
          <div className="card-h settings-section-heading">
            <span className="row" style={{ gap: 8 }}>
              <IconKey size={14} /> Auth profiles
              <span className="sub">{profiles.data?.items.length ?? ""}</span>
            </span>
            <ListRefresh state={profiles} label="auth profiles" />
          </div>
          <ListStatus state={profiles} label="auth profiles" />
          {profiles.data && profiles.data.items.length > 0 && (
            <ul className="settings-config-list">
              {profiles.data.items.map((p) => (
                <ProfileCard key={p.name} p={p} onChange={profiles.reload} />
              ))}
            </ul>
          )}
          <Hint text={ADD_PROFILE} />
        </section>

        <section className="card" aria-label="Notifications">
          <div className="card-h settings-section-heading">
            <span className="row" style={{ gap: 8 }}>
              <IconBell size={14} /> Notifications
              <span className="sub">{targets.data?.items.length ?? ""}</span>
            </span>
            <ListRefresh state={targets} label="notification targets" />
          </div>
          <div className="card-b">
            <BrowserToggle />
            <p className="muted settings-list-description">
              Targets receive single runs by result and groups once their last run ends.
            </p>
          </div>
          <ListStatus state={targets} label="notification targets" />
          {targets.data && targets.data.items.length > 0 && (
            <ul className="settings-config-list">
              {targets.data.items.map((t) => (
                <TargetCard key={t.name} t={t} onChange={targets.reload} />
              ))}
            </ul>
          )}
          <Hint text={ADD_TARGET} />
        </section>
      </div>
    </div>
  );
}

function Storage() {
  const storage = useAsync(
    async (signal) => ({
      disk: (await api.resources(signal)).disk,
      receivedAt: new Date().toISOString(),
    }),
    [],
  );
  const disk = storage.data?.disk;
  return (
    <section className="card settings-storage" aria-label="Local storage">
      <div className="card-h settings-section-heading">
        <span className="row">
          <IconFolder size={15} /> Local storage
        </span>
        <ReadStatus state={storage} label="storage" compact />
      </div>
      <div className="card-b col">
        {disk && (
          <div className="settings-disk">
            <div>
              <span className="muted">Active data directory</span>
              <div className="row">
                <code className="mono">{disk.path}</code>
                <CopyButton text={disk.path} title="Copy data directory" />
              </div>
            </div>
            <div>
              <span className="muted">Free space on this disk</span>
              <div className="num">
                <strong>{disk.freeGB} GB</strong> of {disk.totalGB} GB
              </div>
            </div>
          </div>
        )}
        <details>
          <summary>Where does Orbit store my data?</summary>
          <p>
            By default, <code>~/.orbit</code> holds the database, profiles and configuration. Set{" "}
            <code>ORBIT_HOME</code> to choose a different home. The data directory holds run
            outputs, benchmark files and caches. Docker manages its own image storage.
          </p>
          <p>
            Run <code>orbit config --json</code> to see the paths for your next daemon start. The{" "}
            <code>ORBIT_DATA</code> environment variable overrides the saved directory. Changing the
            setting leaves existing files in place.
          </p>
          <CopyButton text="orbit config --json" label="Copy orbit config --json" />
        </details>
      </div>
    </section>
  );
}

type ListState = Async<{ items: unknown[]; receivedAt: string }>;

function ListRefresh({ state, label }: { state: ListState; label: string }) {
  const action = state.loading
    ? `${state.data ? "Refreshing" : "Loading"} ${label}…`
    : `${state.error ? "Retry" : "Refresh"} ${label}`;
  return (
    <RefreshButton
      action={action}
      failed={Boolean(state.error)}
      loading={state.loading}
      onClick={state.reload}
    />
  );
}

/** Healthy sections refresh from a quiet icon; a failed read shows the labelled retry. */
function RefreshButton({
  action,
  failed,
  loading,
  onClick,
}: {
  action: string;
  failed: boolean;
  loading: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className={failed ? "btn sm" : "btn ghost sm icon"}
      disabled={loading}
      aria-busy={loading}
      aria-label={action}
      title={action}
      onClick={onClick}
    >
      <IconRefresh size={14} className={loading ? "spin" : ""} />
      {failed && action}
    </button>
  );
}

function ListStatus({ state, label }: { state: ListState; label: string }) {
  if (state.error)
    return (
      <div className="card-b settings-list-error" role="alert">
        <strong>{state.data ? `Could not refresh ${label}.` : `Could not load ${label}.`}</strong>{" "}
        {state.error}
        {state.data && (
          <p className="muted">
            Showing the last received list from{" "}
            <time dateTime={state.data.receivedAt}>{dateTime(state.data.receivedAt)}</time>.
          </p>
        )}
      </div>
    );
  if (!state.data)
    return (
      <div className="card-b muted" role="status">
        Loading {label}…
      </div>
    );
  if (!state.data.items.length) return <div className="card-b muted">No {label} yet.</div>;
  return null;
}

function SystemChecks({ state }: { state: Async<{ report: DoctorReport; receivedAt: string }> }) {
  const checks = state.data?.report.checks ?? [];
  const attention = checks
    .filter((check) => !check.ok || check.warn)
    .sort((a, b) => Number(a.ok) - Number(b.ok));
  const passed = checks.filter((check) => check.ok && !check.warn);
  return (
    <section className="card" aria-label="System checks">
      <div className="card-h system-checks-heading">
        <span>System checks</span>
        <RefreshButton
          action={
            state.loading
              ? "Checking…"
              : state.error
                ? "Retry system checks"
                : "Refresh system checks"
          }
          failed={Boolean(state.error)}
          loading={state.loading}
          onClick={state.reload}
        />
      </div>
      <div className="card-b col" style={{ gap: 12 }}>
        <p className="system-check-detail muted">
          Docker, tools, storage and permissions reported by this daemon.
        </p>
        {state.error && (
          <div className="system-check-error" role="alert">
            <strong>
              {state.data ? "System check refresh failed." : "Could not load system checks."}
            </strong>
            <p className="system-check-detail">{state.error}</p>
            {state.data && <p className="system-check-detail">Showing the last received report.</p>}
          </div>
        )}
        {state.data && (
          <>
            <div className="row system-checks-heading muted" style={{ fontSize: 12 }}>
              <span>
                {checks.length
                  ? attention.length
                    ? `${attention.length} need attention`
                    : "No reported problems"
                  : "No checks were returned."}
              </span>
              <time dateTime={state.data.receivedAt}>
                Report received {dateTime(state.data.receivedAt)}
              </time>
            </div>
            {attention.length > 0 && <CheckList checks={attention} />}
            {passed.length > 0 && (
              <details className="system-passed-checks">
                <summary>Passed checks ({passed.length})</summary>
                <CheckList checks={passed} />
              </details>
            )}
            {checks.some((check) => check.name === "docker permissions" && check.warn) && (
              <p className="system-check-detail muted">
                Verify output writes with a small Run using the experiment's image and user on its
                execution node.{" "}
                <a
                  href="https://docs.docker.com/engine/security/userns-remap/"
                  target="_blank"
                  rel="noreferrer"
                >
                  User namespace guide
                </a>
                {" · "}
                <a
                  href="https://docs.docker.com/engine/security/rootless/uid-gid-mapping/"
                  target="_blank"
                  rel="noreferrer"
                >
                  Rootless UID mapping
                </a>
              </p>
            )}
          </>
        )}
        <div className="row muted" style={{ gap: 8, fontSize: 12 }}>
          <span>
            Also available with <code>orbit doctor</code>
          </span>
          <CopyButton text="orbit doctor" />
        </div>
      </div>
    </section>
  );
}

function CheckList({ checks }: { checks: DoctorCheck[] }) {
  return (
    <ul className="system-check-list">
      {checks.map((check) => (
        <li className="system-check" key={check.name}>
          <div className="row system-checks-heading">
            <strong>{check.name}</strong>
            <span className={`chip ${check.ok ? (check.warn ? "warn" : "good") : "bad"}`}>
              {check.ok ? (check.warn ? "Warning" : "Passed") : "Failed"}
            </span>
          </div>
          <p className="system-check-detail">{check.detail}</p>
        </li>
      ))}
    </ul>
  );
}

function Hint({ text }: { text: string }) {
  return (
    <div className="card-b" style={{ borderTop: "1px solid var(--border)" }}>
      <div className="row" style={{ gap: 8, alignItems: "flex-start" }}>
        <pre
          className="mono faint"
          style={{
            margin: 0,
            fontSize: 12,
            flex: 1,
            minWidth: 0,
            whiteSpace: "pre-wrap",
            overflowWrap: "anywhere",
          }}
        >
          {text}
        </pre>
        <CopyButton text={text} />
      </div>
    </div>
  );
}

type TestState = { busy: boolean; ok?: boolean; runId?: string; detail?: string };

function ProfileCard({ p, onChange }: { p: AuthProfile; onChange: () => void }) {
  const [test, setTest] = useState<TestState>({ busy: false });
  const run = async () => {
    setTest({ busy: true });
    try {
      const r = await api.authTest(p.name);
      setTest({ busy: false, ok: r.ok, runId: r.runId, detail: r.detail });
    } catch (e) {
      setTest({ busy: false, ok: false, detail: (e as Error).message });
    }
  };
  const remove = async () => {
    if (!confirm(`Delete auth profile ${p.name}? Runs that use it will fail to start.`)) return;
    await api.authRemove(p.name).catch((e: Error) => toast(e.message));
    onChange();
  };
  return (
    <li className="settings-config">
      <div className="settings-config-heading">
        <h3 className="mono">{p.name}</h3>
        <span className="chip">
          {harnessLabel(p.harness)} · {p.kind}
        </span>
      </div>
      <dl className="settings-config-details">
        <dt>Secret</dt>
        <dd className="mono faint">{p.secretHint ?? "—"}</dd>
        {p.baseUrl && (
          <>
            <dt>Endpoint</dt>
            <dd className="mono">{p.baseUrl}</dd>
          </>
        )}
        {p.model && (
          <>
            <dt>Model</dt>
            <dd>{p.model}</dd>
          </>
        )}
        {p.hostNetwork && (
          <>
            <dt>Network</dt>
            <dd>Host network</dd>
          </>
        )}
        {Object.keys(p.env).length > 0 && (
          <>
            <dt>Environment</dt>
            <dd className="mono">{Object.keys(p.env).join(", ")}</dd>
          </>
        )}
        <dt>Updated</dt>
        <dd>
          <time dateTime={p.updatedAt} title={dateTime(p.updatedAt)}>
            {ago(p.updatedAt)}
          </time>
        </dd>
      </dl>
      {test.busy && (
        <p className="settings-test-result muted" role="status">
          <IconLoader className="spin" size={13} /> Running Agent test…
        </p>
      )}
      {test.ok !== undefined && !test.busy && (
        <div
          className={`settings-test-result ${test.ok ? "settings-test-passed" : "settings-list-error"}`}
          role={test.ok ? "status" : "alert"}
        >
          <strong>{test.ok ? "Agent test passed." : "Agent test failed."}</strong>
          {test.detail && <p>{test.detail}</p>}
          {test.runId && <Link href={runPath(test.runId)}>View test run</Link>}
        </div>
      )}
      <div className="settings-config-actions">
        <button
          type="button"
          className="btn sm"
          disabled={test.busy}
          onClick={run}
          aria-label={`Run Agent test for ${p.name}`}
        >
          Run Agent test
        </button>
        <button
          type="button"
          className="btn sm ghost danger"
          onClick={remove}
          aria-label={`Delete auth profile ${p.name}`}
        >
          Delete
        </button>
      </div>
    </li>
  );
}

function TargetCard({ t, onChange }: { t: NotifyTarget; onChange: () => void }) {
  const [busy, setBusy] = useState(false);
  const test = async () => {
    setBusy(true);
    try {
      await api.notifyTest(t.name);
      toast(`Sent a test message to ${t.name}`);
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const remove = async () => {
    if (!confirm(`Delete notification target ${t.name}?`)) return;
    await api.notifyRemove(t.name).catch((e: Error) => toast(e.message));
    onChange();
  };
  return (
    <li className="settings-config">
      <div className="settings-config-heading">
        <h3 className="mono">{t.name}</h3>
        <span className="chip">{t.kind}</span>
      </div>
      <dl className="settings-config-details">
        <dt>Destination</dt>
        <dd className="mono">{t.urlHint}</dd>
        <dt>Events</dt>
        <dd className="settings-event-list">
          {t.on.map((e) => (
            <span key={e} className="chip">
              {e}
            </span>
          ))}
        </dd>
        {t.connection && (
          <>
            <dt>Connection</dt>
            <dd>{t.connection}</dd>
          </>
        )}
        {t.users !== undefined && (
          <>
            <dt>Paired users</dt>
            <dd>{t.users}</dd>
          </>
        )}
      </dl>
      <div className="settings-config-actions">
        <button
          type="button"
          className="btn sm"
          disabled={busy}
          onClick={test}
          aria-label={`Send test to ${t.name}`}
        >
          {busy ? "Sending…" : "Send test"}
        </button>
        <button
          type="button"
          className="btn sm ghost danger"
          onClick={remove}
          aria-label={`Delete notification target ${t.name}`}
        >
          Delete
        </button>
      </div>
    </li>
  );
}

function BrowserToggle() {
  const [on, setOn] = useState(browserNotify.enabled());
  if (!browserNotify.supported())
    return <span className="faint">This browser does not support desktop notifications.</span>;
  const toggle = async () => {
    try {
      if (on) {
        browserNotify.disable();
        setOn(false);
        return;
      }
      const ok = await browserNotify.enable();
      if (!ok) toast("Notifications are blocked for this site in the browser settings");
      setOn(ok);
    } catch (error) {
      toast((error as Error).message);
    }
  };
  return (
    <div className="row settings-browser-notify" style={{ gap: 10 }}>
      <button type="button" className={`btn sm${on ? " on" : ""}`} onClick={toggle}>
        <IconBell size={13} /> Browser notifications {on ? "on" : "off"}
      </button>
      <span className="faint" style={{ fontSize: 12 }}>
        While this page is open, this browser shows finished runs and groups.
      </span>
    </div>
  );
}
