import type { BenchTaxonomy, SupportedBenchmark } from "@zjunlp/orbit/contracts";
import {
  TAXONOMY_FIELDS,
  TAXONOMY_GROUPS,
  type TaxonomyField,
  taxonomyMatches,
} from "@zjunlp/orbit/taxonomy";
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  IconBox,
  IconBrain,
  IconCheck,
  IconChevron,
  IconDashboard,
  IconFilter,
  IconFlask,
  IconLayers,
  IconRefresh,
  IconRuns,
  IconSearch,
  IconSettings,
  IconTerminal,
  IconX,
} from "../../components/icons.tsx";
import { ReadStatus } from "../../components/ReadStatus.tsx";
import { Link, Loading } from "../../components/ui.tsx";
import { api } from "../../lib/api.ts";
import { overlayOpen, useHotkeys } from "../../lib/hotkeys.ts";
import { setQuery, useLocation } from "../../lib/router.ts";
import {
  matchesTaxonomy,
  readTaxonomyFilters,
  taxonomyFields,
  taxonomyLabel,
  toggleTaxonomyValue,
} from "../../lib/taxonomy.ts";
import { useAsync } from "../../lib/use.ts";
import { BenchmarkComparison } from "./BenchmarkComparison.tsx";
import { CoverageMatrix, TaxonomyTags } from "./Catalog.tsx";
import {
  COMPARISON_LIMIT,
  comparisonProfileKey,
  EXECUTION_LABELS,
  readComparison,
  toggleComparison,
} from "./comparison-model.ts";
import { TaxonomyFacets } from "./TaxonomyFacets.tsx";

/** Display labels are a union; filtering always uses the original protocol groups. */
export function libraryEntry(benchmark: SupportedBenchmark) {
  const taxonomy: BenchTaxonomy = Object.fromEntries(
    taxonomyFields.flatMap((field) => {
      const values = benchmark.taxonomyGroups.map((group) => group.taxonomy[field]);
      const known = values.filter((value) => Array.isArray(value));
      return known.length ? [[field, [...new Set(known.flat())]]] : [];
    }),
  );
  return { ...benchmark, identity: { id: benchmark.id, name: benchmark.name }, taxonomy };
}

export function BenchmarkLibrary() {
  const { query } = useLocation();
  const search = useRef<HTMLInputElement>(null);
  const results = useRef<HTMLDivElement>(null);
  useHotkeys({
    "/": () => {
      if (!overlayOpen()) search.current?.focus();
    },
    Escape: () => {
      if (document.activeElement === search.current && !overlayOpen()) {
        if (search.current?.value) setQuery({ q: null });
        else search.current?.blur();
      }
    },
  });
  const catalog = useAsync(
    async (signal) => ({
      ...(await api.benchCatalogStatic(signal)),
      receivedAt: new Date().toISOString(),
    }),
    [],
    { poll: true, pollMs: 10000 },
  );
  const entries = useMemo(() => (catalog.data?.supported ?? []).map(libraryEntry), [catalog.data]);
  const filterKey = new URLSearchParams(
    taxonomyFields.map((field) => [field, query.get(field) ?? ""]),
  ).toString();
  const filters = useMemo(() => readTaxonomyFilters(new URLSearchParams(filterKey)), [filterKey]);
  const active = taxonomyFields.flatMap((field) =>
    (filters[field] ?? []).map((value) => ({ field, value })),
  );
  const q = (query.get("q") ?? "").trim().toLowerCase();
  const execution = Object.entries(EXECUTION_LABELS).find(
    ([key]) => key === query.get("execution"),
  );
  const path = execution?.[0];
  const localValue = query.get("local");
  const local = localValue === "registered" || localValue === "unregistered" ? localValue : "all";
  const view = query.get("view") ?? "grid";
  const index = useMemo(
    () =>
      entries.map((entry) => ({
        entry,
        text: [
          entry.id,
          entry.name,
          ...entry.taxonomyGroups.map((group) => group.label),
          entry.description,
          ...entry.suites,
          ...entry.integrations.flatMap((route) => [
            route.name,
            route.id ?? "",
            route.scope,
            route.execution ? EXECUTION_LABELS[route.execution] : "",
          ]),
          ...taxonomyFields.flatMap((field) =>
            (entry.taxonomy[field] ?? []).map((value) => taxonomyLabel(field, value)),
          ),
        ]
          .join(" ")
          .toLowerCase(),
      })),
    [entries],
  );
  const base = useMemo(
    () =>
      index
        .map(({ entry, text }) => {
          const matching = entry.integrations.filter((route) => route.execution === path);
          if (!path || !matching.length || matching.some((r) => !r.registrationNames))
            return { entry, text };
          const names = new Set(matching.flatMap((r) => r.registrationNames ?? []));
          return {
            entry: {
              ...entry,
              registrationNames: entry.registrationNames.filter((name) => names.has(name)),
            },
            text,
          };
        })
        .filter(
          ({ entry, text }) =>
            text.includes(q) &&
            (!path || entry.integrations.some((route) => route.execution === path)) &&
            (local === "all" ||
              (local === "registered"
                ? entry.registrationNames.length > 0
                : entry.registrationNames.length === 0)),
        )
        .map(({ entry }) => entry),
    [index, q, local, path],
  );
  const shown = useMemo(
    () =>
      base
        .filter((entry) => matchesTaxonomy(entry, filters))
        .sort((a, b) => a.name.localeCompare(b.name)),
    [base, filters],
  );
  const compareValue = query.get("compare");
  const comparison = useMemo(() => readComparison(compareValue, entries), [compareValue, entries]);
  const selectedIds = comparison.entries.map((entry) => entry.id);
  const visibleIds = new Set(shown.map((entry) => entry.id));
  const hiddenCount = selectedIds.filter((id) => !visibleIds.has(id)).length;
  const setLayout = (next: string | null) => {
    if (next === "compare" || view === "compare") {
      results.current?.closest(".page")?.scrollTo({ top: 0 });
    }
    setQuery({ view: next });
  };
  const selectComparison = (id: string) => {
    const next = toggleComparison(selectedIds, id);
    setQuery({
      compare: next.join(",") || null,
      ...(selectedIds.includes(id) ? { [comparisonProfileKey(id)]: null } : {}),
    });
  };
  const clearComparison = () =>
    setQuery({
      compare: null,
      ...Object.fromEntries(
        [...query.keys()]
          .filter((key) => key.startsWith("compareProfile."))
          .map((key) => [key, null]),
      ),
    });
  const toggle = (field: TaxonomyField, value: string) =>
    setQuery({ [field]: toggleTaxonomyValue(filters, field, value).join(",") || null });
  const clear = () =>
    setQuery({
      ...Object.fromEntries(taxonomyFields.map((field) => [field, null])),
      q: null,
      local: null,
      execution: null,
    });
  if (!catalog.data)
    return (
      <>
        <ReadStatus state={catalog} label="library" />
        {!catalog.error && <Loading what="Loading supported benchmarks" />}
      </>
    );

  return (
    <div className="benchmark-library">
      {catalog.error && <ReadStatus state={catalog} label="library" />}
      <div className="library-controls">
        <label className="library-search">
          <IconSearch size={15} />
          <input
            type="search"
            ref={search}
            aria-label="Search benchmarks"
            placeholder="Search benchmarks, suites, capabilities…"
            value={query.get("q") ?? ""}
            onChange={(event) => setQuery({ q: event.target.value || null })}
          />
          <kbd>/</kbd>
        </label>
        <select
          className="input library-select"
          aria-label="Filter by execution path"
          value={path ?? ""}
          onChange={(event) => setQuery({ execution: event.target.value || null })}
        >
          <option value="">All execution paths</option>
          {Object.entries(EXECUTION_LABELS).map(([key, label]) => (
            <option key={key} value={key}>
              {label}
            </option>
          ))}
        </select>
        <select
          className="input library-select"
          aria-label="Filter by local setup"
          value={local}
          onChange={(event) =>
            setQuery({ local: event.target.value === "all" ? null : event.target.value })
          }
        >
          <option value="all">All local setup states</option>
          <option value="registered">Has local setup</option>
          <option value="unregistered">No local setup</option>
        </select>
      </div>
      <TaxonomyFacets entries={base} filters={filters} toggle={toggle} />
      {(active.length > 0 || q || execution || local !== "all") && (
        <section className="library-active-filters" aria-label="Active filters">
          <IconFilter size={14} />
          {active.map(({ field, value }) => (
            <button
              type="button"
              className="filter-token"
              key={`${field}:${value}`}
              onClick={() => toggle(field, value)}
              aria-label={`Remove ${TAXONOMY_FIELDS[field].label}: ${taxonomyLabel(field, value)}`}
            >
              <span>{TAXONOMY_FIELDS[field].label}:</span> {taxonomyLabel(field, value)}
              <IconX size={11} />
            </button>
          ))}
          {q && (
            <button type="button" className="filter-token" onClick={() => setQuery({ q: null })}>
              Search: {query.get("q")}
              <IconX size={11} />
            </button>
          )}
          {execution && (
            <button
              type="button"
              className="filter-token"
              onClick={() => setQuery({ execution: null })}
            >
              {execution[1]}
              <IconX size={11} />
            </button>
          )}
          {local !== "all" && (
            <button
              type="button"
              className="filter-token"
              onClick={() => setQuery({ local: null })}
            >
              {local === "registered" ? "Has local setup" : "No local setup"}
              <IconX size={11} />
            </button>
          )}
          <button type="button" className="filter-clear" onClick={clear}>
            Clear all
          </button>
        </section>
      )}
      {(selectedIds.length > 0 ||
        view === "compare" ||
        comparison.unknown.length > 0 ||
        comparison.overflow > 0) && (
        <section
          className={
            view === "compare" ? "comparison-selection" : "comparison-selection comparison-tray"
          }
          aria-label="Selected benchmark families"
        >
          <div className="comparison-selection-summary" aria-live="polite">
            <b>
              {selectedIds.length} of {COMPARISON_LIMIT} families selected
            </b>
            {hiddenCount > 0 && (
              <p>
                {hiddenCount} selected {hiddenCount === 1 ? "family is" : "families are"} hidden by
                current filters.
              </p>
            )}
            {selectedIds.length === COMPARISON_LIMIT && (
              <p>Selection limit reached. Remove a family to add another.</p>
            )}
            {comparison.unknown.length > 0 && (
              <p>
                {comparison.unknown.length} unavailable{" "}
                {comparison.unknown.length === 1 ? "family ID was" : "family IDs were"} ignored from
                this URL.
              </p>
            )}
            {comparison.overflow > 0 && (
              <p>
                Only the first {COMPARISON_LIMIT} available families from this URL are selected.
              </p>
            )}
          </div>
          {view === "compare" ? (
            <button type="button" className="btn sm" onClick={() => setLayout(null)}>
              Back to cards
            </button>
          ) : (
            <button
              type="button"
              className="btn primary sm"
              disabled={selectedIds.length < 2}
              onClick={() => setLayout("compare")}
            >
              Compare selected
            </button>
          )}
          <button type="button" className="btn sm" onClick={clearComparison}>
            Clear selection
          </button>
          {selectedIds.length > 0 && (
            <div className="comparison-selection-items">
              {comparison.entries.map((entry) => (
                <button
                  type="button"
                  className="filter-token"
                  key={entry.id}
                  aria-label={`Remove ${entry.name} from comparison`}
                  onClick={() => selectComparison(entry.id)}
                >
                  {entry.name}
                  {!visibleIds.has(entry.id) && <span> · hidden</span>}
                  <IconX size={11} />
                </button>
              ))}
            </div>
          )}
        </section>
      )}
      <div className="library-results-bar" ref={results}>
        <section className="library-totals" aria-label="Library totals">
          <div>
            <strong>
              {shown.length}
              {shown.length !== entries.length ? ` of ${entries.length}` : ""}
            </strong>{" "}
            Benchmark families
          </div>
          <div>
            <strong>{new Set(shown.flatMap((entry) => entry.taxonomy.domains ?? [])).size}</strong>{" "}
            Domains
          </div>
          <div>
            <strong>{shown.filter((entry) => entry.registrationNames.length).length}</strong> With
            local setups
          </div>
        </section>
        <div className="library-display-options">
          {!catalog.error && (
            <button
              className="btn ghost sm icon"
              type="button"
              aria-label="Refresh library"
              title={
                "Refresh library · Updated " +
                new Date(catalog.data.receivedAt).toLocaleTimeString()
              }
              disabled={catalog.loading}
              onClick={catalog.reload}
            >
              <IconRefresh size={15} className={catalog.loading ? "spin" : ""} />
            </button>
          )}
          <section className="library-view-toggle" aria-label="Catalog layout">
            {[
              { key: "grid", label: "Cards", Icon: IconDashboard },
              { key: "list", label: "List", Icon: IconRuns },
              { key: "matrix", label: "Coverage matrix", Icon: IconLayers },
            ].map(({ key, label, Icon }) => (
              <button
                type="button"
                key={key}
                aria-label={label}
                title={label}
                aria-pressed={view === key}
                onClick={() => setLayout(key === "grid" ? null : key)}
              >
                <Icon size={15} />
                <span>{key === "matrix" ? "Matrix" : label}</span>
              </button>
            ))}
          </section>
        </div>
      </div>
      {!entries.length ? (
        <div className="library-empty">
          <IconLayers size={30} />
          <h2>The integration library is not available</h2>
          <p>Rebuild Orbit and restart its daemon to load the benchmark library.</p>
        </div>
      ) : view === "compare" ? (
        <BenchmarkComparison entries={comparison.entries} filters={filters} />
      ) : !shown.length ? (
        <div className="library-empty">
          <IconSearch size={30} />
          <h2>No benchmarks match these filters</h2>
          <p>Try fewer conditions or a different search.</p>
          <button type="button" className="btn" onClick={clear}>
            Clear filters
          </button>
        </div>
      ) : view === "matrix" ? (
        <CoverageMatrix entries={shown} filters={filters} />
      ) : (
        <div className={`library-cards supported-cards${view === "list" ? " as-list" : ""}`}>
          {shown.map((entry) => (
            <SupportedCard
              key={entry.id}
              entry={entry}
              open={query.get("open") === entry.id}
              filters={filters}
              comparison={{
                selected: selectedIds.includes(entry.id),
                disabled: selectedIds.length >= COMPARISON_LIMIT && !selectedIds.includes(entry.id),
                toggle: () => selectComparison(entry.id),
              }}
              toggle={(panel) =>
                setQuery({
                  open: query.get("open") === entry.id ? null : entry.id,
                  panel: panel ?? null,
                  profile: null,
                })
              }
            />
          ))}
        </div>
      )}
      <section className="library-guide">
        <b>Bring your own benchmark</b>
        <p>
          Connect Harbor tasks, a manifest, the Python SDK, or a native adapter through Orbit’s
          existing evaluation workflow.
        </p>
        <Link className="btn sm" href="/benchmarks?mode=add">
          Add your benchmark
        </Link>{" "}
        <a
          href="https://github.com/zjunlp/Orbit/blob/main/docs/guides/benchmark-onboarding.md"
          target="_blank"
          rel="noreferrer"
        >
          Benchmark onboarding guide ↗
        </a>
      </section>
    </div>
  );
}

export function SupportedCard({
  entry,
  open,
  toggle,
  filters = {},
  comparison,
}: {
  entry: ReturnType<typeof libraryEntry>;
  open: boolean;
  toggle: (panel?: "setups") => void;
  comparison?: { selected: boolean; disabled: boolean; toggle: () => void };
  filters?: import("../../lib/taxonomy.ts").TaxonomyFilters;
}) {
  const matching = entry.taxonomyGroups.filter((group) => taxonomyMatches(group.taxonomy, filters));
  const hasFilters = Object.values(filters).some((values) => values?.length);
  const domains = entry.taxonomy.domains ?? [];
  const Icon = domains.includes("robotics")
    ? IconBox
    : domains.includes("science")
      ? IconFlask
      : domains.includes("software")
        ? IconTerminal
        : domains.includes("machine-learning")
          ? IconBrain
          : IconLayers;
  const count = entry.registrationNames.length;
  const single = count === 1 ? encodeURIComponent(entry.registrationNames[0] ?? "") : null;
  const setupLabel = count
    ? `${count} local setup${count === 1 ? "" : "s"} registered`
    : "No local setup registered";
  const setups = count ? (
    <>
      <IconSettings size={13} />
      {count} local {count === 1 ? "setup" : "setups"}
      <IconChevron size={12} />
    </>
  ) : (
    "No local setup"
  );
  const routes = entry.integrations.map((route) => route.name).join(" · ");
  const routeLabel = `${routes} · ${entry.integrations.length} integration${entry.integrations.length === 1 ? "" : "s"}`;
  const openScope = () => toggle();
  const choose = () => toggle("setups");
  return (
    <article
      className={`benchmark-card supported-benchmark${comparison?.selected ? " is-selected" : ""}`}
    >
      <div className="benchmark-card-main">
        <div className="benchmark-card-header">
          <span className="benchmark-emblem">
            <Icon size={18} />
          </span>
          <div className="benchmark-card-name">
            <button
              type="button"
              aria-haspopup="dialog"
              title={entry.description}
              onClick={openScope}
            >
              <h2>{entry.name}</h2>
            </button>
            <div title={routeLabel}>{routes}</div>
          </div>
          {single ? (
            <Link
              className="benchmark-setup-link"
              aria-label="View setup"
              aria-description={setupLabel}
              title={`${setupLabel} · View ${entry.registrationNames[0]}`}
              href={`/benchmarks?mode=local&setup=${single}&open=${single}`}
            >
              {setups}
            </Link>
          ) : count ? (
            <button
              type="button"
              className="benchmark-setup-link"
              title={`${setupLabel} · Choose local setup`}
              aria-label="Choose local setup"
              aria-description={setupLabel}
              aria-haspopup="dialog"
              onClick={choose}
            >
              {setups}
            </button>
          ) : (
            <span className="benchmark-setup-none" title={setupLabel}>
              {setups}
            </span>
          )}
        </div>
        <p className="benchmark-description" title={entry.description}>
          {entry.description}
        </p>
        <div className="supported-summary">
          <TaxonomyTags e={entry} field="domains" limit={2} />
          {entry.integrations.length > 1 && (
            <span className="taxonomy-more">{entry.integrations.length} integrations</span>
          )}
        </div>
        {hasFilters && (
          <p className="protocol-match" title="All selected fields match within each protocol.">
            Matching protocol{matching.length === 1 ? "" : "s"}:{" "}
            {matching.map((group) => group.label).join(", ")}
          </p>
        )}
        <div className="benchmark-card-footer">
          {single ? (
            <Link
              className="btn sm primary benchmark-evaluate-action"
              href={`/bench/new?benchmark=${single}`}
            >
              Evaluate
            </Link>
          ) : (
            <button
              type="button"
              className={`btn sm benchmark-evaluate-action${count ? " primary" : ""}`}
              disabled={!count}
              aria-haspopup={count ? "dialog" : undefined}
              onClick={choose}
              title={
                count
                  ? "Choose local setup for evaluation"
                  : "Prepare resources and register a local setup to evaluate."
              }
            >
              Evaluate
            </button>
          )}
          <Link
            className="btn sm benchmark-prepare"
            href={`/benchmarks?mode=resources&family=${encodeURIComponent(entry.id)}`}
          >
            Prepare resources
          </Link>
          {comparison && (
            <button
              type="button"
              className="btn ghost sm benchmark-compare"
              aria-label={`Compare ${entry.name}`}
              aria-pressed={comparison.selected}
              disabled={comparison.disabled}
              onClick={comparison.toggle}
              title={
                comparison.disabled
                  ? "Select up to four families. Remove a selected family first."
                  : comparison.selected
                    ? "Remove from comparison"
                    : "Add to comparison"
              }
            >
              <span className="filter-check">
                {comparison.selected && <IconCheck size={12} strokeWidth={2.5} />}
              </span>
              Compare
            </button>
          )}
          <button
            type="button"
            className="btn ghost sm benchmark-details"
            aria-haspopup="dialog"
            onClick={openScope}
            title="Supported scope, validation and local setups"
          >
            Details <IconChevron size={13} />
          </button>
        </div>
      </div>
      {open && <SupportedDetail entry={entry} filters={filters} close={openScope} />}
    </article>
  );
}

function LocalSetups({ entry }: { entry: ReturnType<typeof libraryEntry> }) {
  const [search, setSearch] = useState("");
  const searchable = entry.registrationNames.length > 5;
  const term = searchable ? search.toLowerCase().trim() : "";
  const names = entry.registrationNames.filter((name) => name.toLowerCase().includes(term));
  return (
    <section className="supported-local-setups">
      {entry.registrationNames.length ? (
        <>
          <p>Registration alone does not establish readiness or calibration.</p>
          {searchable && (
            <div className="setup-search">
              <input
                type="search"
                className="input"
                aria-label="Search local setups"
                placeholder="Search local setups"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
              <span aria-live="polite">
                {names.length} of {entry.registrationNames.length}
              </span>
            </div>
          )}
          {!names.length && (
            <p role="status">
              No matching setups.{" "}
              <button className="btn ghost sm" type="button" onClick={() => setSearch("")}>
                Clear search
              </button>
            </p>
          )}
          <ul>
            {names.map((name) => (
              <li key={name}>
                <span>
                  {name}
                  {entry.integrations.length > 1 && (
                    <small>
                      {" "}
                      ·{" "}
                      {entry.integrations.find((r) => r.registrationNames?.includes(name))?.name ??
                        "Integration unknown"}
                    </small>
                  )}
                </span>
                <Link
                  className="btn ghost sm"
                  href={`/benchmarks?mode=local&setup=${encodeURIComponent(name)}&open=${encodeURIComponent(name)}`}
                >
                  View setup
                </Link>
                <Link className="btn sm" href={`/bench/new?benchmark=${encodeURIComponent(name)}`}>
                  Evaluate
                </Link>
              </li>
            ))}
          </ul>
        </>
      ) : (
        <p>
          No local setup could be matched automatically. Check{" "}
          <Link href="/benchmarks?mode=local">Local setups</Link> or follow the integration guide
          under Supported scope.
        </p>
      )}
    </section>
  );
}

function SupportedDetail({
  close,
  entry,
  filters,
}: {
  entry: ReturnType<typeof libraryEntry>;
  filters: import("../../lib/taxonomy.ts").TaxonomyFilters;
  close: () => void;
}) {
  const { query } = useLocation();
  const requested = query.get("open") === entry.id ? query.get("profile") : null;
  const selected = requested == null ? -1 : Number(requested);
  const profile =
    Number.isInteger(selected) && selected >= 0 && selected < entry.taxonomyGroups.length
      ? selected
      : Math.max(
          0,
          entry.taxonomyGroups.findIndex((group) => taxonomyMatches(group.taxonomy, filters)),
        );
  const current = entry.taxonomyGroups[profile] ?? entry.taxonomyGroups[0];
  const dialog = useRef<HTMLDialogElement>(null);
  const setups = query.get("panel") === "setups";
  useLayoutEffect(() => {
    const el = dialog.current;
    el?.showModal();
    return () => el?.close();
  }, []);
  useEffect(() => {
    const el = dialog.current;
    if (setups) el?.querySelector<HTMLInputElement>('input[type="search"]')?.focus();
    el?.querySelector(".benchmark-panel-body")?.scrollTo({ top: 0 });
  }, [setups]);
  return (
    <dialog
      ref={dialog}
      className="benchmark-panel"
      aria-label={entry.name}
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
      onKeyDown={(e) => e.stopPropagation()}
      onClick={(event) => {
        if (event.target === event.currentTarget) close();
      }}
    >
      <div className="supported-detail">
        <header>
          <div className="row">
            <h2>{entry.name}</h2>
            <button
              className="btn ghost icon"
              type="button"
              onClick={close}
              aria-label="Close benchmark details"
            >
              <IconX size={18} />
            </button>
          </div>
          <p>{entry.description}</p>
          <div className="subtabs">
            <button
              className={setups ? "" : "on"}
              type="button"
              aria-pressed={!setups}
              onClick={() => setQuery({ panel: null })}
            >
              Supported scope
            </button>
            <button
              className={setups ? "on" : ""}
              type="button"
              aria-pressed={setups}
              onClick={() => setQuery({ panel: "setups" })}
            >
              Local setups ({entry.registrationNames.length})
            </button>
          </div>
        </header>
        <div className="benchmark-panel-body">
          <div hidden={!setups}>
            <LocalSetups entry={entry} />
          </div>
          <div hidden={setups}>
            <div className="supported-scope-grid">
              <section>
                <h3>
                  {entry.integrations.length} integration
                  {entry.integrations.length === 1 ? "" : "s"}
                </h3>
                <p>{entry.suites.join(" · ")}</p>
                {entry.integrations.map((route) => (
                  <div className="supported-route" key={route.id ?? route.name}>
                    <a href={route.url} target="_blank" rel="noreferrer">
                      {route.name} <span aria-hidden="true">↗</span>
                    </a>
                    <p>
                      {route.execution && <strong>{EXECUTION_LABELS[route.execution]} · </strong>}
                      {route.scope}
                    </p>
                    {route.id && (
                      <p>
                        <code>{route.id}</code> · {route.registrationNames?.length ?? 0} local
                        setups
                        {entry.integrations.length > 1 && (
                          <>
                            {" · "}
                            <Link
                              href={`/benchmarks?mode=resources&family=${encodeURIComponent(entry.id)}&integration=${encodeURIComponent(route.id)}`}
                            >
                              {route.preparation === "import"
                                ? "Import definition"
                                : "Prepare resources"}
                            </Link>
                          </>
                        )}
                      </p>
                    )}
                  </div>
                ))}
              </section>
              <section>
                <h3>What was checked</h3>
                <p>{entry.verification.detail}</p>
                <a href={entry.verification.url} target="_blank" rel="noreferrer">
                  Validation notes <span aria-hidden="true">↗</span>
                </a>
                {entry.id === "embodied-first-exam" ? (
                  <p className="supported-model-note">
                    This benchmark evaluates coding agents. Its tasks are distinct from direct VLA
                    policy evaluation.
                  </p>
                ) : (
                  entry.taxonomy.interfaces?.includes("physical-control") && (
                    <p className="supported-model-note">
                      VLA models are evaluated policies. Compatibility depends on the model version,
                      checkpoint, and suite. See the validation notes for checked combinations.
                    </p>
                  )
                )}
              </section>
            </div>
            <div className="classification-detail">
              {entry.taxonomyGroups.length > 1 && (
                <label className="classification-profile">
                  Protocol profile{" "}
                  <select
                    className="input"
                    data-native-select="true"
                    value={profile}
                    onChange={(event) => setQuery({ profile: event.target.value })}
                  >
                    {entry.taxonomyGroups.map((group, index) => (
                      <option key={group.label} value={index}>
                        {group.label}
                      </option>
                    ))}
                  </select>
                  <span>These labels describe the selected protocol together.</span>
                </label>
              )}
              <div className="classification-grid">
                {TAXONOMY_GROUPS.map((group, index) => (
                  <section key={group.id}>
                    <h3>
                      <span>0{index + 1}</span>
                      {group.label}
                    </h3>
                    <dl>
                      {group.fields.map((field) => (
                        <Fragment key={field}>
                          <dt>{TAXONOMY_FIELDS[field].label}</dt>
                          <dd>
                            <TaxonomyTags
                              e={{ taxonomy: current?.taxonomy }}
                              field={field}
                              limit={20}
                            />
                          </dd>
                        </Fragment>
                      ))}
                    </dl>
                  </section>
                ))}
              </div>
            </div>
          </div>
        </div>
        <footer>
          <Link
            className="btn"
            href={`/benchmarks?mode=resources&family=${encodeURIComponent(entry.id)}`}
          >
            Prepare resources
          </Link>
          {entry.registrationNames.length === 1 ? (
            <Link
              className="btn primary"
              href={`/bench/new?benchmark=${encodeURIComponent(entry.registrationNames[0] ?? "")}`}
            >
              Evaluate
            </Link>
          ) : !setups && entry.registrationNames.length > 1 ? (
            <button
              type="button"
              className="btn primary"
              onClick={() => setQuery({ panel: "setups" })}
            >
              Choose local setup
            </button>
          ) : null}
        </footer>
      </div>
    </dialog>
  );
}
