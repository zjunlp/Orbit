import type { SupportedBenchmark } from "@zjunlp/orbit/contracts";
import { fmtMetric, primaryMetric, resolveMetrics } from "@zjunlp/orbit/metrics";
import { TAXONOMY_FIELDS, TAXONOMY_GROUPS, type TaxonomyField } from "@zjunlp/orbit/taxonomy";
import {
  IconBot,
  IconBox,
  IconBrain,
  IconCheck,
  IconChevron,
  IconDashboard,
  IconFlask,
  IconLayers,
  IconLibrary,
  IconRuns,
  IconTerminal,
} from "../components/icons.tsx";
import { TopBar } from "../components/TopBar.tsx";
import { Link, Loading, StateBadge } from "../components/ui.tsx";
import { api, type MethodLine, type Run, type RunState } from "../lib/api.ts";
import { ago, isActive, jobPath, runPath, runTitle, STATE_LABEL, STATES } from "../lib/format.ts";
import { useRuns } from "../lib/runs-store.ts";
import { matchesTaxonomy, taxonomyLabel } from "../lib/taxonomy.ts";
import { useAsync } from "../lib/use.ts";
import { calState, jobLabel } from "./bench/common.tsx";
import "./hub.css";
import "./overview.css";

const SCORE = primaryMetric(resolveMetrics([]));
const DIMENSION_ICONS = [IconLayers, IconTerminal, IconBrain, IconDashboard, IconBox, IconCheck];
type LibraryItem = Pick<SupportedBenchmark, "id" | "taxonomyGroups">;

/** Counts are distinct product families with a matching profile, independent of local setups. */
export function overviewDimensions(products: LibraryItem[]) {
  return TAXONOMY_GROUPS.map((group) => ({
    ...group,
    fields: group.fields.map((field) => {
      const values = [...TAXONOMY_FIELDS[field].values.map((v) => v.value), "__none__"]
        .map((value) => ({
          value,
          label: taxonomyLabel(field, value),
          count: new Set(
            products.filter((p) => matchesTaxonomy(p, { [field]: [value] })).map((p) => p.id),
          ).size,
        }))
        .filter((v) => v.count > 0)
        .sort((a, b) => b.count - a.count);
      return { field, label: TAXONOMY_FIELDS[field].label, values };
    }),
  }));
}

export function taxonomyOverviewHref(dimension: string, field?: TaxonomyField, value?: string) {
  const query = new URLSearchParams({ dimension });
  if (field && value) query.set(field, value);
  return `/benchmarks?${query}`;
}

/** The newest paired comparisons across named configurations, newest first. */
export function recentChanges(lines: MethodLine[], n = 5) {
  return lines
    .flatMap((l) =>
      l.revisions.flatMap((r) =>
        r.results.filter((x) => x.versus).map((x) => ({ line: l.name, r, x })),
      ),
    )
    .sort((a, b) => (a.x.at < b.x.at ? 1 : -1))
    .slice(0, n);
}

export function Overview() {
  const catalog = useAsync(() => api.benchCatalog(), [], { poll: true, pollMs: 10000 });
  const agents = useAsync(() => api.agentCatalog(), [], { poll: true, pollMs: 20000 });
  const methods = useAsync(() => api.methods(), [], { poll: true, pollMs: 20000 });
  const jobs = useAsync(() => api.benchJobs(), [], { poll: true, pollMs: 5000 });
  const runs = useRuns();
  const entries = catalog.data?.entries ?? [];
  const products = catalog.data?.supported ?? [];
  const families = new Set(products.map((p) => p.id)).size;
  const agentList = agents.data?.agents ?? [];
  const lines = (methods.data ?? []).filter((l) => l.revisions.length);
  const loaded = catalog.data && agents.data && jobs.data && methods.data;
  const failures = [
    { label: "Benchmarks", request: catalog },
    { label: "Agents", request: agents },
    { label: "Evaluation configurations", request: methods },
    { label: "Evaluations", request: jobs },
  ].filter(({ request }) => request.error);
  const realJobs = (jobs.data ?? []).filter((j) => !j.spec.calibration);
  const running = (jobs.data ?? []).filter(
    (j) => j.state === "running" || j.summary.some((s) => s.pending > 0),
  );
  const review = realJobs
    .filter((j) => j.state !== "running")
    .filter((j) =>
      j.summary.some((s) => s.invalid > 0 || (s.metrics[SCORE.name]?.mean ?? 100) < 100),
    )
    .slice(0, 6);
  const activeRuns = runs.filter((r) => isActive(r.state)).slice(0, 6);
  const calibrated = entries.filter((e) => calState(e) === "passed").length;
  const steps = [
    {
      done: entries.length > 0,
      label: "Set up a benchmark",
      hint: "Choose an integration from the library",
      href: "/benchmarks",
    },
    {
      done: agentList.some((a) => a.profiles.length),
      label: "Configure your Agent",
      hint: "Add a credential profile",
      href: "/agents",
    },
    {
      done: calibrated > 0,
      label: "Calibrate the setup",
      hint: "Check the integration on a sample",
      href: "/benchmarks?mode=local",
    },
    {
      done: realJobs.some((j) =>
        j.spec.methods.some((m) => !["oracle", "empty"].includes(m.agent)),
      ),
      label: "Run an evaluation",
      hint: "Keep a result to compare and improve",
      href: "/bench/new",
    },
  ];
  const changes = recentChanges(lines);
  return (
    <>
      <TopBar crumbs={[{ label: "Overview" }]}>
        <Link className="btn primary sm" href="/bench/new">
          New evaluation
        </Link>
      </TopBar>
      <div className="page">
        <div className="overview-page">
          <header className="overview-hero">
            <div className="overview-hero-top">
              <div className="overview-hero-copy">
                <span className="overview-eyebrow">
                  <span className="overview-eyebrow-dot" aria-hidden="true" />
                  Orbit Evaluation Workspace
                </span>
                <h1>Execute. Evaluate. Review.</h1>
                <p>
                  Find a benchmark, configure an Agent or policy, and compare evaluation results in
                  isolated Docker containers with fair GPU leases.
                </p>
              </div>
              <div className="overview-hero-actions">
                <Link className="btn primary" href="/bench/new">
                  <IconFlask size={15} /> New evaluation
                </Link>
                <Link className="btn overview-browse" href="/benchmarks">
                  Browse benchmarks <IconChevron size={14} />
                </Link>
              </div>
            </div>
            <nav className="overview-workflow" aria-label="Orbit evaluation workflow">
              <Link href="/benchmarks" className="overview-flow-step tone-indigo">
                <span className="overview-flow-num">01</span>
                <span className="overview-flow-body">
                  <strong>Pick a benchmark</strong>
                  <small>
                    {loaded
                      ? `${families} families · ${entries.length} local setups`
                      : "Browse library & local setups"}
                  </small>
                </span>
                <IconChevron size={14} />
              </Link>
              <Link href="/agents" className="overview-flow-step tone-violet">
                <span className="overview-flow-num">02</span>
                <span className="overview-flow-body">
                  <strong>Connect an Agent</strong>
                  <small>
                    {loaded
                      ? `${agentList.length} harnesses · ${agentList.filter((a) => a.profiles.length).length} with auth`
                      : "Harnesses & credentials"}
                  </small>
                </span>
                <IconChevron size={14} />
              </Link>
              <Link href="/bench/new" className="overview-flow-step tone-cyan">
                <span className="overview-flow-num">03</span>
                <span className="overview-flow-body">
                  <strong>Run evaluation</strong>
                  <small>
                    {loaded
                      ? `${running.length + activeRuns.length} active · isolated containers`
                      : "Isolated Docker & GPU leases"}
                  </small>
                </span>
                <IconChevron size={14} />
              </Link>
              <Link href="/configurations" className="overview-flow-step tone-emerald">
                <span className="overview-flow-num">04</span>
                <span className="overview-flow-body">
                  <strong>Compare configurations</strong>
                  <small>
                    {loaded
                      ? `${lines.length} configs · ${changes.length} paired deltas`
                      : "Track versions & regressions"}
                  </small>
                </span>
                <IconChevron size={14} />
              </Link>
            </nav>
          </header>
          {failures.map(({ label, request }) => (
            <div className="callout" role="alert" key={label}>
              <span>
                {label}: {request.error}
                {request.data && " Showing the last loaded data."}
              </span>
              <button type="button" className="btn sm" onClick={request.reload}>
                Retry
              </button>
            </div>
          ))}
          {!loaded ? (
            failures.length ? null : (
              <Loading what="Loading overview" />
            )
          ) : (
            <>
              <section className="overview-summary" aria-label="Workspace overview">
                <SummaryCard
                  href="/benchmarks"
                  icon={<IconLibrary size={19} />}
                  label="Benchmark library"
                  value={families}
                  unit="benchmark families"
                  detail="Integrated with Orbit · browse before setting up"
                  tone="indigo"
                  primary
                />
                <SummaryCard
                  href="/agents"
                  icon={<IconBot size={19} />}
                  label="Agents"
                  value={agentList.length}
                  unit="registered harnesses"
                  detail={`${agentList.filter((a) => a.evidence).length} with evidence here · ${agentList.filter((a) => a.profiles.length).length} with credentials`}
                  tone="violet"
                />
                <SummaryCard
                  href="/configurations"
                  icon={<IconLayers size={19} />}
                  label="Evaluation configurations"
                  value={lines.reduce((n, l) => n + l.revisions.length, 0)}
                  unit="configuration versions"
                  detail={`${lines.length} named configurations · ${changes.length ? `latest comparison ${ago(changes[0]?.x.at)}` : "no paired comparison yet"}`}
                  tone="emerald"
                />
              </section>
              <section className="overview-local" aria-label="Local setup evidence">
                <span>On this node</span>
                <Link href="/benchmarks?mode=local">
                  <b>{entries.length}</b> local setups
                </Link>
                <Link href="/benchmarks?mode=local&ev=calibrated">
                  <b>{calibrated}</b> sample-calibrated setups
                </Link>
                <Link href="/benchmarks?mode=local&ev=real">
                  <b>{entries.filter((e) => e.methods.length > 0).length}</b> setups with evaluation
                  results
                </Link>
              </section>
              <section className="card overview-activity">
                <div className="card-h">
                  <h2>Activity on this node</h2>
                  <span className="spacer" />
                  <Link href="/bench" className="sub">
                    Evaluations <IconChevron size={13} />
                  </Link>
                </div>
                <div className="overview-activity-grid">
                  <div className="overview-activity-left">
                    <h3>In progress</h3>
                    {!running.length && !activeRuns.length && (
                      <div className="overview-idle-panel">
                        <p className="overview-quiet">
                          Nothing running. Your next evaluation starts here.
                        </p>
                        <div className="overview-quick-actions">
                          <Link href="/bench/new" className="btn primary sm">
                            New evaluation
                          </Link>
                          <Link href="/resources" className="btn sm">
                            Check resources
                          </Link>
                        </div>
                      </div>
                    )}
                    {running.slice(0, 5).map((j) => {
                      const total = j.summary.reduce((n, s) => n + s.trials, 0);
                      const pending = j.summary.reduce((n, s) => n + s.pending, 0);
                      return (
                        <Link key={j.id} href={jobPath(j.id)} className="overview-job-row">
                          <IconFlask size={16} />
                          <span className="overview-row-main">
                            <b>{jobLabel(j)}</b>
                            <small>{j.spec.benchmark}</small>
                          </span>
                          <span className="overview-progress">
                            <progress
                              value={total - pending}
                              max={Math.max(total, 1)}
                              aria-label={`${jobLabel(j)} completed trials`}
                            />
                            <small>
                              {total - pending}/{total} trials
                            </small>
                          </span>
                        </Link>
                      );
                    })}
                    {activeRuns.map((r) => (
                      <Link key={r.id} href={runPath(r.id)} className="overview-job-row">
                        <IconRuns size={16} />
                        <span className="overview-row-main">
                          <b>{runTitle(r)}</b>
                          {r.reason && r.state === "queued" && <small>{r.reason}</small>}
                        </span>
                        <StateBadge state={r.state} />
                      </Link>
                    ))}
                    {runs.length > 0 && <RunHealthSummary runs={runs} />}
                    <Link href="/runs" className="overview-text-link">
                      View runs <IconChevron size={13} />
                    </Link>
                  </div>
                  <div className="overview-activity-right">
                    <h3>Needs review</h3>
                    {!review.length ? (
                      <p className="overview-quiet">No finished evaluation with failures.</p>
                    ) : (
                      review.map((j) => (
                        <Link
                          key={j.id}
                          href={`${jobPath(j.id)}?result=${j.summary.some((s) => s.invalid > 0) ? "issues" : "all"}`}
                          className="overview-review-row"
                        >
                          <span className="overview-row-main">
                            <b>{jobLabel(j)}</b>
                            <small>{j.spec.benchmark}</small>
                          </span>
                          <span className="overview-review-scores">
                            {j.summary.map((s) => {
                              const mean = s.metrics[SCORE.name]?.mean;
                              const tone =
                                s.invalid > 0
                                  ? "bad"
                                  : mean === undefined || mean === null
                                    ? "score-lo"
                                    : mean >= 80
                                      ? "score-hi"
                                      : mean >= 40
                                        ? "score-mid"
                                        : "score-lo";
                              return (
                                <span key={s.method} className={`chip ${tone}`}>
                                  {s.method} <b>{fmtMetric(mean, SCORE)}</b>
                                  {s.invalid > 0 && (
                                    <span className="bad-text"> · {s.invalid} invalid</span>
                                  )}
                                </span>
                              );
                            })}
                          </span>
                        </Link>
                      ))
                    )}
                  </div>
                </div>
              </section>
              <section className="card overview-evolution">
                <div className="card-h">
                  <h2>Configuration comparisons</h2>
                  <span className="spacer" />
                  <Link href="/configurations" className="sub">
                    Configurations <IconChevron size={12} />
                  </Link>
                </div>
                {!changes.length ? (
                  <div className="overview-quiet overview-evolution-empty">
                    <IconLayers size={22} />
                    <div>
                      <b>Compare results across configuration versions.</b>
                      <p>
                        Evaluate a different model, reasoning effort or instruction bundle on the
                        same benchmark and task set to compare results.
                      </p>
                    </div>
                  </div>
                ) : (
                  <div className="matrix-wrap">
                    <table className="table overview-change-table">
                      <thead>
                        <tr>
                          <th>Configuration version</th>
                          <th>Benchmark</th>
                          <th className="r">Paired change</th>
                          <th className="r">When</th>
                        </tr>
                      </thead>
                      <tbody>
                        {changes.map(({ line, r, x }) => {
                          const d = x.versus?.diff;
                          const metric = x.metric ?? SCORE;
                          const direction =
                            d?.ci && d.ci[0] > 0 ? 1 : d?.ci && d.ci[1] < 0 ? -1 : 0;
                          const sign =
                            direction === 0
                              ? "flat"
                              : direction > 0 === metric.higherIsBetter
                                ? "up"
                                : "down";
                          const query = new URLSearchParams({ m: line, b: x.benchmark });
                          if (x.condition) query.set("c", x.condition);
                          if (x.taskSet) query.set("tasks", x.taskSet);
                          if (metric.name) query.set("metric", metric.name);
                          return (
                            <tr key={`${line}/${x.job}`}>
                              <td>
                                <Link href={`/configurations?${query}`}>
                                  <b>{line}</b>
                                </Link>
                                <div className="mono faint">
                                  {x.versus?.revision.slice(0, 6)} → {r.revision.slice(0, 6)}
                                </div>
                                {r.lineage?.note && (
                                  <div className="catalog-sub">{r.lineage.note}</div>
                                )}
                              </td>
                              <td className="faint">{x.benchmark}</td>
                              <td className={`r num delta-${sign}`}>
                                {d ? fmtMetric(d.mean, metric, true) : "—"}
                                <div className="faint catalog-sub">
                                  {metric.label} · {x.versus?.pairedTasks} paired
                                  {x.versus?.subset ? " · subset" : ""}
                                </div>
                              </td>
                              <td className="r faint">{ago(x.at)}</td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>
              <OverviewTaxonomy products={products} />
              {steps.some((s) => !s.done) && (
                <section className="overview-start">
                  <div className="overview-section-heading">
                    <div>
                      <h2>Getting started</h2>
                      <p>Prepare a local setup when you are ready to evaluate.</p>
                    </div>
                    <span className="faint">
                      {steps.filter((s) => s.done).length}/{steps.length} complete
                    </span>
                  </div>
                  <ol>
                    {steps.map((s) => (
                      <li key={s.label} className={s.done ? "done" : ""}>
                        <span className="overview-step-mark">
                          {s.done ? <IconCheck size={12} /> : <IconChevron size={12} />}
                        </span>
                        <div>
                          <Link href={s.href}>{s.label}</Link>
                          <small>{s.hint}</small>
                        </div>
                      </li>
                    ))}
                  </ol>
                </section>
              )}
            </>
          )}
        </div>
      </div>
    </>
  );
}

function SummaryCard(props: {
  href: string;
  icon: React.ReactNode;
  label: string;
  value: number;
  unit: string;
  detail: string;
  tone?: "indigo" | "violet" | "emerald";
  primary?: boolean;
}) {
  return (
    <Link
      href={props.href}
      className={`overview-summary-card tone-${props.tone ?? "indigo"}${props.primary ? " primary" : ""}`}
    >
      <span className="overview-summary-label">
        <span className="overview-summary-icon">{props.icon}</span>
        {props.label}
        <IconChevron size={14} />
      </span>
      <span className="overview-summary-value">
        <b>{props.value}</b>
        <span>{props.unit}</span>
      </span>
      <span className="overview-summary-detail">{props.detail}</span>
    </Link>
  );
}

function RunHealthSummary({ runs }: { runs: Run[] }) {
  const counts = new Map<RunState, number>();
  for (const r of runs) {
    counts.set(r.state, (counts.get(r.state) ?? 0) + 1);
  }
  const items = STATES.map((state) => ({ state, count: counts.get(state) ?? 0 })).filter(
    (item) => item.count > 0,
  );
  if (!items.length) return null;
  const total = runs.length;
  const succeeded = counts.get("succeeded") ?? 0;
  const passRate = total > 0 ? ((succeeded / total) * 100).toFixed(1) : null;
  return (
    <section className="overview-run-health" aria-label="Recorded runs summary">
      <div className="overview-run-health-head">
        <span className="muted">Recorded runs on this node</span>
        <span className="overview-run-health-meta">
          {passRate !== null && <span className="chip score-hi">{passRate}% ok</span>}
          <b className="num">{total}</b>
        </span>
      </div>
      <div className="overview-run-bar" role="presentation">
        {items.map(({ state, count }) => (
          <span
            key={state}
            title={`${STATE_LABEL[state]}: ${count}`}
            style={
              {
                width: `${(count / total) * 100}%`,
                "--c": `var(--st-${state})`,
              } as React.CSSProperties
            }
          />
        ))}
      </div>
      <div className="overview-run-legend">
        {items.map(({ state, count }) => (
          <span key={state}>
            <span className="dot" style={{ "--c": `var(--st-${state})` } as React.CSSProperties} />
            {STATE_LABEL[state]} <b>{count}</b>
          </span>
        ))}
      </div>
    </section>
  );
}

export function OverviewTaxonomy({ products }: { products: LibraryItem[] }) {
  const dimensions = overviewDimensions(products);
  return (
    <section className="overview-discovery" aria-labelledby="overview-discovery-title">
      <div className="overview-section-heading">
        <div>
          <h2 id="overview-discovery-title">Find benchmarks by what they evaluate</h2>
          <p>Six ways to explore the library. Each value links to matching benchmark families.</p>
        </div>
        <Link href="/benchmarks?view=matrix" className="overview-text-link">
          Explore the matrix <IconChevron size={13} />
        </Link>
      </div>
      {!products.length ? (
        <div className="overview-quiet">
          The benchmark library is not available yet.{" "}
          <Link href="/benchmarks">Open the library</Link> to check its status.
        </div>
      ) : (
        <div className="overview-dimensions">
          {dimensions.map((group, index) => {
            const Icon = DIMENSION_ICONS[index] ?? IconLayers;
            return (
              <article className="overview-dimension" key={group.id}>
                <Link href={taxonomyOverviewHref(group.id)} className="overview-dimension-heading">
                  <span className="overview-dimension-icon">
                    <Icon size={22} />
                  </span>
                  <h3>{group.label}</h3>
                  <IconChevron size={15} />
                </Link>
                <p>{group.question}</p>
                <div className="overview-dimension-fields">
                  {group.fields.map(({ field, label, values }) => (
                    <div className="overview-dimension-field" key={field}>
                      {group.fields.length > 1 && <h4>{label}</h4>}
                      {values.length ? (
                        <ul>
                          {values.slice(0, group.fields.length > 1 ? 2 : 4).map((v) => (
                            <li key={v.value}>
                              <Link
                                href={taxonomyOverviewHref(group.id, field, v.value)}
                                title={`${v.count} benchmark ${v.count === 1 ? "family" : "families"}`}
                              >
                                <span>{v.label}</span>
                                <b>{v.count}</b>
                              </Link>
                            </li>
                          ))}
                        </ul>
                      ) : (
                        <Link
                          className="overview-unannotated"
                          href={taxonomyOverviewHref(group.id, field, "unlabeled")}
                        >
                          Not annotated
                        </Link>
                      )}
                    </div>
                  ))}
                </div>
                <Link className="overview-dimension-more" href={taxonomyOverviewHref(group.id)}>
                  Explore all values <IconChevron size={12} />
                </Link>
              </article>
            );
          })}
        </div>
      )}
      <p className="overview-discovery-note">
        Counts describe the product library and may overlap. Integration checks and local readiness
        are shown separately on each benchmark.
      </p>
    </section>
  );
}
