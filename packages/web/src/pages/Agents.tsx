// Agents (design §5): every harness Orbit can drive, what it can do (declared / wired into
// containers / shown by a real run), its credentials and evidence, and which benchmark it can take.
import { useCallback, useLayoutEffect, useRef } from "react";
import {
  IconBot,
  IconChevron,
  IconChevronDown,
  IconKey,
  IconPlus,
  IconRefresh,
  IconSearch,
  IconX,
} from "../components/icons.tsx";
import { PageHeader } from "../components/PageHeader.tsx";
import { CopyButton, Empty, Link, Loading } from "../components/ui.tsx";
import {
  type AgentCatalogEntry,
  api,
  type CapabilityState,
  type CompatibilityCell,
} from "../lib/api.ts";
import { ago, dateTime, jobPath, runPath, trialPath } from "../lib/format.ts";
import { overlayOpen, useHotkeys } from "../lib/hotkeys.ts";
import { setQuery, useLocation } from "../lib/router.ts";
import { revealFocusedControl } from "../lib/scroll.ts";
import { type Async, useAsync } from "../lib/use.ts";
import "./hub.css";
import "./agents.css";
import "./bench/catalog.css";

const CAPS: [keyof AgentCatalogEntry["capabilities"], string, string][] = [
  ["oneShot", "One-shot", "Runs one instruction to completion"],
  ["multiTurn", "Multi-turn", "Continues the same conversation"],
  ["mcp", "MCP", "Takes MCP servers (benchmark tools) in its config"],
  ["gui", "GUI", "Drives a GUI environment through the Orbit bridge"],
];

/** A capability's state: not declared, declared only, wired, or shown by a valid trial. */
export function capLevel(c: CapabilityState): "none" | "declared" | "wired" | "evidence" {
  if (!c.declared) return "none";
  if (!c.wired) return "declared";
  return c.evidence ? "evidence" : "wired";
}
const install = (a: AgentCatalogEntry) =>
  a.definition.install.kind === "host"
    ? a.available
      ? (a.version ?? "found on host")
      : "not found on host"
    : a.definition.install.kind === "image"
      ? "provided by the task image"
      : "installed in each run";

export function AgentsPage() {
  const loc = useLocation();
  const tab =
    (["agents", "compatibility", "external"] as const).find((t) => t === loc.query.get("tab")) ??
    "agents";
  const cat = useAsync(
    async (signal) => ({
      ...(await api.agentCatalog(signal)),
      receivedAt: new Date().toISOString(),
    }),
    [],
    { poll: true, pollMs: 15000 },
  );
  const agents = cat.data?.agents ?? [];
  const tabBtn = (t: typeof tab, label: string, count?: number) => (
    <button
      type="button"
      role="tab"
      className={tab === t ? "on" : ""}
      aria-selected={tab === t}
      onClick={() =>
        setQuery({
          tab: t === "agents" ? null : t,
          open: null,
          agent: null,
          benchmark: null,
          selected: null,
          all: null,
        })
      }
    >
      {label}
      {count !== undefined && <span className="count">{count}</span>}
    </button>
  );
  return (
    <div className="page">
      <div className="page-pad col agents-page">
        <PageHeader title="Agents">
          <Link className="btn ghost" href="/settings">
            <IconKey size={15} /> Credentials
          </Link>
          <Link className="btn primary" href="/bench/new">
            <IconPlus size={16} /> New evaluation
          </Link>
        </PageHeader>
        <div className="subtabs" role="tablist" aria-label="Agents view">
          {tabBtn("agents", "Agents", cat.data ? agents.length : undefined)}
          {tabBtn("compatibility", "Agent × benchmark")}
          {tabBtn("external", "External policies", cat.data?.external.length)}
        </div>
        {cat.error && <ReadStatus state={cat} label="Agents" />}
        {tab === "agents" &&
          (cat.data ? (
            <AgentCards agents={agents} />
          ) : (
            !cat.error && <Loading what="Loading Agents" />
          ))}
        {tab === "compatibility" && <Compatibility />}
        {tab === "external" &&
          (cat.data ? (
            <ExternalTable rows={cat.data.external} />
          ) : (
            !cat.error && <Loading what="Loading external policies" />
          ))}
        {!cat.error && tab !== "compatibility" && <ReadStatus state={cat} label="Agents" />}
      </div>
    </div>
  );
}

function credentialSummary(a: AgentCatalogEntry) {
  const failed = a.profiles.filter((p) => p.test && !p.test.ok);
  const tested = a.profiles.filter((p) => p.test);
  const supported = a.profiles.filter((p) =>
    a.definition.auth.kinds.some((kind) => kind === p.kind),
  );
  return { failed, tested, supported };
}

function Credentials({ a }: { a: AgentCatalogEntry }) {
  const { failed, tested, supported } = credentialSummary(a);
  if (!a.profiles.length)
    return a.definition.auth.kinds.length ? (
      <button
        type="button"
        className="btn ghost sm"
        onClick={({ currentTarget }) => {
          setQuery({ open: a.definition.name });
          requestAnimationFrame(() =>
            currentTarget
              .closest("article")
              ?.querySelector<HTMLButtonElement>(".agent-add-profile button")
              ?.focus(),
          );
        }}
      >
        Add credentials
      </button>
    ) : (
      <span className="faint">No supported credential kinds</span>
    );
  const count = a.profiles.length;
  return (
    <>
      <span>
        {count} {count === 1 ? "profile" : "profiles"}
      </span>
      {!supported.length && <small className="bad-text">No compatible kind</small>}
      {!tested.length ? (
        <small>Not tested</small>
      ) : failed.length ? (
        <small className="bad-text">
          {failed.length === 1 ? "Last test failed" : `${failed.length} failed tests`}
          {failed.length === 1 && count > 1 ? ` · ${failed[0]?.name}` : ""}
        </small>
      ) : (
        <small>
          {tested.length === count
            ? count === 1
              ? "Last test passed"
              : "Last tests passed"
            : `${tested.length} passed · ${count - tested.length} untested`}
        </small>
      )}
    </>
  );
}

function AgentCards({ agents }: { agents: AgentCatalogEntry[] }) {
  const loc = useLocation();
  const search = useRef<HTMLInputElement>(null);
  const initialAgent = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    initialAgent.current?.focus({ preventScroll: true });
    initialAgent.current?.closest("article")?.scrollIntoView();
  }, []);
  useHotkeys({
    "/": () => {
      if (!overlayOpen()) search.current?.focus();
    },
  });
  const open = loc.query.get("open");
  const query = loc.query.get("q") ?? "";
  const filter =
    ["all", "attention", "credentials", "evidence", "trials", "mcp", "gui"].find(
      (value) => value === loc.query.get("show"),
    ) ?? "all";
  const needle = query.trim().toLowerCase();
  const sorted = agents
    .filter((a) => {
      const text = [
        a.definition.name,
        a.definition.description,
        ...a.profiles.map((p) => p.name),
        ...a.usage.benchmarks,
      ]
        .join(" ")
        .toLowerCase();
      const { failed, supported } = credentialSummary(a);
      const matches =
        filter === "attention"
          ? !a.available || !supported.length || failed.length > 0
          : filter === "trials"
            ? a.usage.valid > 0
            : filter === "credentials"
              ? a.profiles.length > 0
              : filter === "evidence"
                ? Boolean(a.evidence)
                : filter === "mcp"
                  ? a.capabilities.mcp.wired
                  : filter === "gui"
                    ? a.capabilities.gui.wired
                    : true;
      return matches && text.includes(needle);
    })
    .sort(
      (a, b) =>
        Number(Boolean(b.evidence)) - Number(Boolean(a.evidence)) ||
        b.usage.jobs - a.usage.jobs ||
        a.definition.name.localeCompare(b.definition.name),
    );
  return (
    <section className="agent-catalog" aria-label="Agent catalog">
      <div className="agent-filters">
        <label className="search">
          <IconSearch size={16} />
          <input
            ref={search}
            aria-keyshortcuts="/"
            className="input"
            type="search"
            aria-label="Find an Agent"
            placeholder="Search agents, profiles or benchmarks"
            value={query}
            onChange={(event) => setQuery({ q: event.target.value || null })}
          />
          {!query && <kbd>/</kbd>}
        </label>
        <label>
          <select
            aria-label="Show"
            className="input"
            value={filter}
            onChange={(event) =>
              setQuery({ show: event.target.value === "all" ? null : event.target.value })
            }
          >
            <option value="all">All Agents</option>
            <option value="attention">Needs attention</option>
            <option value="credentials">With credentials</option>
            <option value="trials">With valid trials</option>
            <option value="evidence">Trial or auth evidence</option>
            <option value="mcp">MCP wired</option>
            <option value="gui">GUI wired</option>
          </select>
        </label>
        {(query || filter !== "all") && (
          <button
            type="button"
            className="btn ghost"
            onClick={() => {
              setQuery({ q: null, show: null });
              search.current?.focus();
            }}
          >
            Clear filters
          </button>
        )}
        <span className="sub" role="status">
          {sorted.length} of {agents.length} Agents
        </span>
      </div>
      {!sorted.length ? (
        <Empty title={agents.length ? "No Agents match these filters" : "No Agents available"}>
          {agents.length
            ? "Try another name or clear the filters."
            : "Refresh the catalog to check the Agent registry."}
        </Empty>
      ) : (
        <div className="agent-cards">
          <div className="agent-list-heading" aria-hidden="true">
            <span>Agent</span>
            <span>Harness</span>
            <span>Credentials</span>
            <span>Wired capabilities</span>
            <span>Trial evidence</span>
          </div>
          {sorted.map((a) => {
            const name = a.definition.name;
            const isOpen = open === name;
            const detailId = `agent-detail-${encodeURIComponent(name)}`;
            const wired = CAPS.filter(([k]) => a.capabilities[k].wired).map(([, label]) => label);
            const installKind = a.definition.install.kind;
            return (
              <article
                key={name}
                className={`agent-card${isOpen ? " is-open" : ""}`}
                aria-label={name}
              >
                <div className="agent-card-row">
                  <h3>
                    <button
                      ref={isOpen ? initialAgent : null}
                      type="button"
                      className="agent-card-toggle"
                      aria-label={(isOpen ? "Collapse " : "Expand ") + name}
                      aria-expanded={isOpen}
                      aria-controls={isOpen ? detailId : undefined}
                      onClick={() => setQuery({ open: isOpen ? null : name })}
                    >
                      {isOpen ? <IconChevronDown size={15} /> : <IconChevron size={15} />}
                      <span>
                        {name}
                        {a.definition.origin !== "builtin" && <small>Custom</small>}
                      </span>
                    </button>
                  </h3>
                  <dl>
                    <div>
                      <dt>Harness</dt>
                      <dd>
                        <span className={a.available ? "" : "bad-text"}>
                          {!a.available
                            ? "Unavailable"
                            : installKind === "host"
                              ? "Found on host"
                              : installKind === "install"
                                ? "Installs at runtime"
                                : "Provided by image"}
                        </span>
                        {a.version && <small>{a.version}</small>}
                      </dd>
                    </div>
                    <div>
                      <dt>Credentials</dt>
                      <dd>
                        <Credentials a={a} />
                      </dd>
                    </div>
                    <div>
                      <dt>Wired capabilities</dt>
                      <dd>{wired.length ? wired.join(" · ") : "None wired"}</dd>
                    </div>
                    <div>
                      <dt>Trial evidence</dt>
                      <dd>
                        {a.evidence?.kind === "trial" && a.evidence.job ? (
                          <Link href={trialPath(a.evidence.job, a.evidence.ref)}>
                            {a.usage.valid} valid
                          </Link>
                        ) : a.usage.valid ? (
                          `${a.usage.valid} valid`
                        ) : a.usage.jobs || a.usage.trials ? (
                          "No valid trials"
                        ) : (
                          <span className="faint">No evaluations</span>
                        )}
                        {(a.usage.jobs > 0 || a.usage.trials > 0) && (
                          <small>
                            {a.usage.trials} {a.usage.trials === 1 ? "trial" : "trials"} ·{" "}
                            {a.usage.jobs} {a.usage.jobs === 1 ? "job" : "jobs"}
                          </small>
                        )}
                      </dd>
                    </div>
                  </dl>
                </div>
                {isOpen && (
                  <div id={detailId} className="agent-card-detail">
                    <AgentDetail a={a} />
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}

function ReadStatus({ state, label }: { state: Async<{ receivedAt: string }>; label: string }) {
  return (
    <div className="agent-read-status">
      <div className="agent-refresh">
        <span className="sub">
          {state.loading ? (
            state.data ? (
              "Refreshing…"
            ) : (
              "Loading…"
            )
          ) : state.data ? (
            <>
              Updated{" "}
              <time dateTime={state.data.receivedAt}>{dateTime(state.data.receivedAt)}</time>
            </>
          ) : (
            "No data received"
          )}
        </span>
        <button
          type="button"
          className={state.error ? "btn sm" : "btn ghost sm icon"}
          disabled={state.loading}
          aria-busy={state.loading}
          aria-label={(state.error ? "Retry " : "Refresh ") + label}
          title={(state.error ? "Retry " : "Refresh ") + label}
          onClick={state.reload}
        >
          <IconRefresh size={14} className={state.loading ? "spin" : ""} />
          {state.error && `Retry ${label}`}
        </button>
      </div>
      {state.error && (
        <div className="callout" role="alert">
          <strong>
            {state.data ? "Could not refresh " : "Could not load "}
            {label}.
          </strong>{" "}
          {state.error}
          {state.data && (
            <p>
              Showing the last received data from{" "}
              <time dateTime={state.data.receivedAt}>{dateTime(state.data.receivedAt)}</time>.
            </p>
          )}
        </div>
      )}
    </div>
  );
}

function Evidence({ a }: { a: AgentCatalogEntry }) {
  const e = a.evidence;
  if (!e) return <span className="faint">No valid trial or passed credential test recorded.</span>;
  if (e.kind === "trial" && e.job)
    return (
      <>
        <Link href={trialPath(e.job, e.ref)} className="good-text">
          valid trial
        </Link>{" "}
        <span className="faint">on {e.benchmark}</span>
        <div className="faint catalog-sub">{ago(e.at)}</div>
      </>
    );
  return (
    <>
      <Link href={runPath(e.ref)}>auth test passed</Link>
      <div className="faint catalog-sub">{ago(e.at)} · model replied</div>
    </>
  );
}

function AgentDetail({ a }: { a: AgentCatalogEntry }) {
  const d = a.definition;
  const kind = d.auth.kinds[0];
  const keySource = d.name === "codex" && kind === "login" ? "" : " --key-stdin";
  const relay = kind === "relay" ? " --base-url https://relay.example.invalid" : "";
  const addProfile = kind
    ? `orbit auth add NAME --harness ${d.name} --kind ${kind}${keySource}${relay}`
    : null;
  return (
    <div className="catalog-detail">
      <div className="agent-detail-head">
        <p>{d.description}</p>
        <Link
          className="btn sm"
          href={`/agents?tab=compatibility&agent=${encodeURIComponent(d.name)}`}
        >
          Check compatibility
        </Link>
        <Link
          className="btn sm primary"
          aria-label={`Evaluate with ${d.name}`}
          href={`/bench/new?agent=${encodeURIComponent(d.name)}`}
        >
          Evaluate
        </Link>
      </div>
      <div className="catalog-columns">
        <div>
          <div className="catalog-h">Capabilities</div>
          <ul className="agent-cap-details">
            {CAPS.map(([key, label, description]) => {
              const level = capLevel(a.capabilities[key]);
              const text =
                level === "none"
                  ? "Not declared"
                  : level === "declared"
                    ? "Declared · not wired"
                    : level === "wired"
                      ? "Wired · no trial evidence"
                      : "Shown by a valid trial";
              return (
                <li key={key}>
                  <div>
                    <b>{label}</b>
                    <p>{description}</p>
                  </div>
                  <span className={`cap-pill cap-${level}`}>{text}</span>
                </li>
              );
            })}
          </ul>
        </div>
        <div>
          <div className="catalog-h">Credentials</div>
          {a.profiles.length ? (
            <ul className="catalog-reasons">
              {a.profiles.map((p) => (
                <li key={p.name}>
                  <b className="mono">{p.name}</b> <span className="faint">{p.kind}</span>
                  {!d.auth.kinds.some((kind) => kind === p.kind) && (
                    <span className="bad-text"> · Kind unsupported</span>
                  )}
                  <div className="catalog-sub">
                    {p.test ? (
                      <>
                        <Link
                          href={runPath(p.test.run)}
                          className={p.test.ok ? "good-text" : "bad-text"}
                        >
                          test {p.test.ok ? "passed" : "failed"}
                        </Link>{" "}
                        <span className="faint">{dateTime(p.test.at)}</span>
                      </>
                    ) : (
                      <span className="faint">
                        not tested — <code>orbit auth test {p.name}</code>
                      </span>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          ) : addProfile ? (
            <>
              <p className="muted">
                Replace NAME{relay && " and the relay URL"}, then run on the daemon host.
              </p>
              <div className="agent-add-profile">
                <code>{addProfile}</code>
                <CopyButton text={addProfile} title="Copy profile command" />
              </div>
            </>
          ) : (
            <p className="muted">This Agent declares no supported credential kinds.</p>
          )}
          <div className="catalog-h" style={{ marginTop: 12 }}>
            Latest local evidence
          </div>
          <Evidence a={a} />
          {a.usage.benchmarks.length > 0 && (
            <>
              <div className="catalog-h" style={{ marginTop: 12 }}>
                Benchmarks
              </div>
              <div className="agent-benchmarks">
                {a.usage.benchmarks.map((b) => (
                  <Link
                    key={b}
                    className="chip link"
                    href={`/benchmarks?mode=local&setup=${encodeURIComponent(b)}&open=${encodeURIComponent(b)}`}
                  >
                    {b}
                  </Link>
                ))}
              </div>
            </>
          )}
          {a.usage.lastAt && <p className="faint">Last evaluation {ago(a.usage.lastAt)}</p>}
        </div>
      </div>
      <details className="agent-definition">
        <summary>Harness definition</summary>
        <dl className="kv">
          <dt>Install</dt>
          <dd className="mono">
            {d.install.kind} · {install(a)}
            {d.install.kind === "install" ? ` · ${d.install.script}` : ""}
          </dd>
          <dt>Detail</dt>
          <dd>{a.detail}</dd>
          <dt>Auth kinds</dt>
          <dd>{d.auth.kinds.join(", ") || "None"}</dd>
          <dt>MCP wiring</dt>
          <dd className="mono">{d.command.mcp.kind}</dd>
          <dt>Transcript</dt>
          <dd className="mono">
            {d.command.transcript?.format === "atif"
              ? `ATIF · ${d.command.transcript.glob}`
              : (d.command.transcript?.format ?? "none")}
          </dd>
          <dt>Command</dt>
          <dd className="mono">{d.command.run.join(" ")}</dd>
        </dl>
      </details>
    </div>
  );
}

const CELL: Record<CompatibilityCell["state"], { mark: string; label: string }> = {
  ran: { mark: "", label: "ran" },
  allowed: { mark: "✓", label: "allowed" },
  "needs-auth": { mark: "key", label: "needs credentials" },
  blocked: { mark: "×", label: "blocked" },
  unknown: { mark: "?", label: "unknown" },
};

function Compatibility() {
  const details = useRef<HTMLDivElement>(null);
  const revealSelection = useCallback((cell: HTMLButtonElement | null) => {
    const panel = details.current;
    if (!cell || !panel) return;
    if (
      cell !== document.activeElement ||
      cell.getBoundingClientRect().top < panel.getBoundingClientRect().bottom
    )
      cell.scrollIntoView({ block: "nearest", inline: "nearest" });
    if (cell.matches(":focus-visible")) panel.focus();
  }, []);
  const m = useAsync(
    async (signal) => ({
      ...(await api.benchCompatibility(undefined, signal)),
      receivedAt: new Date().toISOString(),
    }),
    [],
    { poll: true, pollMs: 15000 },
  );
  const { query } = useLocation();
  const focusAgent = query.get("agent");
  const all = query.get("all") === "1";
  const chosenAgent = query.get("selected") ?? focusAgent;
  const benchmark = query.get("benchmark");
  const selection = chosenAgent && benchmark ? { agent: chosenAgent, benchmark } : null;
  if (!m.data?.rows.length)
    return (
      <section className="card agent-compatibility">
        <ReadStatus state={m} label="compatibility" />
        {m.data ? (
          <Empty title="No benchmarks registered" icon={<IconBot size={32} />}>
            <Link href="/benchmarks">Browse benchmarks</Link>
          </Empty>
        ) : (
          !m.error && <Loading what="Checking compatibility" />
        )}
      </section>
    );
  const selected = selection
    ? m.data.rows.find((r) => r.benchmark === selection.benchmark)?.cells[selection.agent]
    : null;
  // By default only Agents that some benchmark admits or that ran something.
  const agents = m.data.agents.filter((a) =>
    focusAgent
      ? a === focusAgent
      : all ||
        a === chosenAgent ||
        m.data?.rows.some(
          (r) =>
            (r.cells[a]?.valid ?? 0) > 0 ||
            ["ran", "allowed", "needs-auth"].includes(r.cells[a]?.state ?? ""),
        ),
  );
  return (
    <section className="card agent-compatibility">
      <ReadStatus state={m} label="compatibility" />
      <div className="card-h">
        {focusAgent ? `Compatibility · ${focusAgent}` : "Benchmark compatibility"}
        <span className="spacer" />
        {focusAgent ? (
          <button
            type="button"
            className="btn sm"
            onClick={() => setQuery({ agent: null, all: "1" })}
          >
            Show all Agents
          </button>
        ) : (
          <label className="row faint" style={{ gap: 6, fontWeight: 400 }}>
            <input
              className="check"
              type="checkbox"
              checked={all}
              onChange={(e) =>
                setQuery({ all: e.target.checked ? "1" : null, selected: null, benchmark: null })
              }
            />
            Show every Agent
          </label>
        )}
      </div>
      {selected && selection && (
        <div
          key={`${selection.agent}/${selection.benchmark}`}
          ref={details}
          className="card-b compat-detail"
          role="status"
          tabIndex={-1}
        >
          <b>
            {selection.agent} × {selection.benchmark}
          </b>
          <span>
            {CELL[selected.state].label}
            {selected.reason
              ? `: ${selected.reason}`
              : selected.state === "ran" || selected.state === "allowed"
                ? " · Orbit checks resources and the environment at startup."
                : ""}
          </span>
          {selected.eligibleTasks !== undefined && selected.totalTasks !== undefined && (
            <span>
              {selected.eligibleTasks} of {selected.totalTasks} listed tasks admit this Agent.
            </span>
          )}
          {(selected.state === "allowed" || selected.state === "ran") && (
            <Link
              className="btn primary sm"
              href={`/bench/new?benchmark=${encodeURIComponent(selection.benchmark)}&agent=${encodeURIComponent(selection.agent)}`}
            >
              Set up evaluation
            </Link>
          )}
          {selected.state === "needs-auth" && <Link href="/settings">Manage credentials</Link>}
          {selected.job && (
            <Link href={jobPath(selected.job)}>
              View latest valid evidence ({selected.valid}/{selected.trials} trials)
            </Link>
          )}
        </div>
      )}
      {!agents.length && (
        <div className="card-b muted">
          {focusAgent
            ? "This Agent is unavailable."
            : "No matching Agents. Show every Agent to inspect blocked and unknown combinations."}
        </div>
      )}
      <section
        className="matrix-wrap"
        aria-label="Agent benchmark compatibility matrix"
        onFocus={revealFocusedControl}
      >
        <table className="table compat">
          <thead>
            <tr>
              <th>Benchmark</th>
              {agents.map((a) => (
                <th key={a} className="c mono">
                  <span>{a}</span>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {m.data.rows.map((r) => (
              <tr key={r.benchmark}>
                <th scope="row" className="mono">
                  {r.benchmark}
                </th>
                {agents.map((a) => {
                  const c = r.cells[a] ?? { state: "unknown" as const };
                  const pressed = selection?.agent === a && selection.benchmark === r.benchmark;
                  const title = `${a} on ${r.benchmark}: ${CELL[c.state].label}${c.reason ? ` — ${c.reason}` : ""}`;
                  return (
                    <td key={a} className={`c compat-${c.state}`} title={title}>
                      <button
                        type="button"
                        className="compat-cell"
                        aria-label={title}
                        aria-pressed={pressed}
                        ref={pressed ? revealSelection : null}
                        onClick={({ currentTarget }) => {
                          setQuery({ selected: a, benchmark: r.benchmark });
                          if (pressed) revealSelection(currentTarget);
                        }}
                      >
                        {c.state === "ran" ? (
                          `${c.valid}/${c.trials}`
                        ) : c.state === "blocked" ? (
                          <IconX size={12} />
                        ) : (
                          CELL[c.state].mark
                        )}
                        {c.state !== "ran" && (c.valid ?? 0) > 0 && (
                          <small>{c.valid} valid before</small>
                        )}
                      </button>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </section>
      <div className="card-b faint hub-legend">
        <span className="compat-ran">n/m</span> valid trials · click a cell for details ·{" "}
        <span className="compat-allowed-mark">✓</span> allowed · <b>key</b> allowed, needs an auth
        profile · <IconX size={11} /> blocked · ? listing not available
      </div>
    </section>
  );
}

function ExternalTable({
  rows,
}: {
  rows: { entrypoint: string; benchmarks: string[]; jobs: number; lastAt: string }[];
}) {
  if (!rows.length)
    return (
      <Empty title="No external policy has run yet">
        External configurations use adapter-owned entrypoints (a VLA policy server, a scripted GUI
        policy).
      </Empty>
    );
  return (
    <section className="card matrix-wrap">
      <table className="table">
        <thead>
          <tr>
            <th>Entrypoint</th>
            <th>Benchmarks</th>
            <th className="r">Jobs</th>
            <th className="r">Last</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.entrypoint}>
              <td className="mono">{r.entrypoint}</td>
              <td>{r.benchmarks.join(", ")}</td>
              <td className="r num">{r.jobs}</td>
              <td className="r faint">{ago(r.lastAt)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
