import type {
  PreparationPreview,
  PreparationRecipe,
  PreparationStatus,
} from "@zjunlp/orbit/contracts";
import { useEffect, useRef, useState } from "react";
import { Link, Loading, toast } from "../../components/ui.tsx";
import { api } from "../../lib/api.ts";
import { dateTime, runPath } from "../../lib/format.ts";
import { setQuery, useLocation } from "../../lib/router.ts";
import { type Async, useAsync } from "../../lib/use.ts";
import { PreparationGuide } from "./PreparationGuide.tsx";
import "./preparation.css";

export function PreparationView() {
  const { query } = useLocation();
  const catalog = useAsync(
    async (signal) => ({
      ...(await api.benchResources(signal)),
      receivedAt: new Date().toISOString(),
    }),
    [],
  );
  const family = query.get("family") ?? "";
  const recipe = catalog.data?.recipes.find((r) => r.id === family);
  return (
    <div className="preparation-page">
      <header className="preparation-heading">
        <div className="library-eyebrow">BENCHMARK RESOURCES</div>
        <h1>Prepare a benchmark</h1>
        <p>Review official sources, reuse local files and prepare a setup for evaluation.</p>
      </header>
      <ReadStatus state={catalog} label="benchmarks" />
      {!catalog.data && !catalog.error && <Loading what="Loading benchmark resources" />}
      {catalog.data && (
        <>
          <label className="preparation-field preparation-choice">
            Benchmark
            <select
              className="input"
              value={family}
              onChange={(e) =>
                setQuery({ family: e.target.value || null, integration: null, preparation: null })
              }
            >
              <option value="">
                Choose from {catalog.data.recipes.length} supported benchmarks
              </option>
              {family && !recipe && <option value={family}>{family} — unavailable</option>}
              {[...catalog.data.recipes]
                .sort((a, b) => a.name.localeCompare(b.name))
                .map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.name}
                  </option>
                ))}
            </select>
          </label>
          {family && !recipe && (
            <div className="callout" role="alert">
              Unknown benchmark: {family}. Choose an available benchmark or refresh the list.
            </div>
          )}
          {!family && (
            <p className="preparation-empty">
              Choose a benchmark to see its sources, required inputs and preparation steps.
              Selecting one does not start a download.
            </p>
          )}
          {catalog.data.recipes.length === 0 && (
            <p className="sub">No benchmark preparation recipes were returned.</p>
          )}
          {recipe && (
            <PreparationForm
              key={`${recipe.id}:${query.get("integration") ?? "default"}:${query.get("preparation") ?? "new"}`}
              recipe={recipe}
              directory={`${catalog.data.directory}/${recipe.id}`}
            />
          )}
        </>
      )}
    </div>
  );
}

function ReadStatus({
  state,
  label,
}: {
  state: Async<{ receivedAt: string } | null>;
  label: string;
}) {
  return (
    <>
      <div className="preparation-read-status">
        <span className="sub" role="status">
          {state.loading ? (
            `Loading ${label}…`
          ) : state.data ? (
            <>
              Loaded <time dateTime={state.data.receivedAt}>{dateTime(state.data.receivedAt)}</time>
            </>
          ) : (
            `No ${label} loaded`
          )}
        </span>
        <button type="button" className="btn sm" disabled={state.loading} onClick={state.reload}>
          {state.error ? "Retry" : "Refresh"} {label}
        </button>
      </div>
      {state.error && (
        <div className="callout" role="alert">
          {state.data ? `Showing the last loaded ${label}. ` : ""}
          {state.error}
        </div>
      )}
    </>
  );
}

export function PreparationForm({
  recipe,
  directory,
}: {
  recipe: PreparationRecipe;
  directory: string;
}) {
  const { query } = useLocation();
  const [reuse, setReuse] = useState<Record<string, string>>({});
  const [values, setValues] = useState<Record<string, string>>({});
  const [authorized, setAuthorized] = useState<string[]>([]);
  const [destination, setDestination] = useState(directory);
  const [name, setName] = useState("");
  const [registrationFile, setRegistrationFile] = useState("");
  const hasRegistrationField = recipe.fields.some((f) => f.id === "registration");
  const importing = Boolean(registrationFile.trim());
  const steps = importing
    ? [
        "Read the prepared definition",
        "Validate its identity and task listing",
        "Register the checked setup",
      ]
    : recipe.steps;
  const [proxy, setProxy] = useState("");
  const [tokenEnv, setTokenEnv] = useState("");
  const [busy, setBusy] = useState<"plan" | "run" | null>(null);
  const [preview, setPreview] = useState<PreparationPreview | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const operation = useRef(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const [error, setError] = useState<string | null>(null);
  const runId = query.get("preparation");
  const [poll, setPoll] = useState(true);
  const loaded = useRef<string | null>(null);
  const status = useAsync(
    async (signal) =>
      runId
        ? { ...(await api.benchPreparation(runId, signal)), receivedAt: new Date().toISOString() }
        : null,
    [runId],
    { poll: Boolean(runId) && poll, pollMs: 3000, resetKey: runId },
  );
  const current =
    status.data?.run.id === runId && status.data.family === recipe.id ? status.data : null;
  const integration = current?.input?.integration ?? query.get("integration") ?? undefined;
  const route = recipe.integrations?.find((i) =>
    integration ? i.id === integration : i.preparation === "family",
  );
  const unavailable = Boolean(integration && !route);
  const importOnly = route?.preparation === "import";
  const hasDownloads = !importOnly && recipe.resources.some((r) => r.kind !== "manual");
  const canSubmit =
    !runId ||
    Boolean(
      current &&
        current.state !== "running" &&
        current.run.cleanup === "done" &&
        !status.error &&
        !status.loading,
    );
  const canCancel = Boolean(
    current &&
      current.state === "running" &&
      !["succeeded", "failed", "cancelled", "lost"].includes(current.run.state) &&
      !status.error,
  );
  const inContext = () => {
    const query = new URLSearchParams(location.search);
    return (
      mounted.current &&
      location.pathname === "/benchmarks" &&
      query.get("mode") === "resources" &&
      query.get("family") === recipe.id &&
      query.get("preparation") === runId
    );
  };
  useEffect(() => {
    setPoll(Boolean(runId));
  }, [runId]);
  useEffect(() => {
    if (!current) return;
    setPoll(current.state === "running" || current.run.cleanup !== "done");
    if (loaded.current === current.run.id) return;
    loaded.current = current.run.id;
    const input = current.input;
    if (!input) return;
    setReuse(input.reuse ?? {});
    const { registration, ...otherValues } = input.values ?? {};
    setValues(otherValues);
    setAuthorized(input.authorized ?? []);
    setDestination(input.directory ?? directory);
    setName(input.name ?? "");
    setRegistrationFile(input.registrationFile ?? registration ?? "");
    setProxy(input.proxy ?? "");
    setTokenEnv(input.tokenEnv ?? "");
  }, [current, directory]);
  const nonempty = (record: Record<string, string>) =>
    Object.fromEntries(Object.entries(record).filter(([, value]) => value.trim()));
  const submit = async (plan = false) => {
    if (operation.current || !canSubmit || unavailable || (!plan && importOnly && !importing))
      return;
    operation.current = true;
    setBusy(plan ? "plan" : "run");
    setPreview(null);
    setError(null);
    try {
      const body = {
        integration,
        directory: destination,
        name: name || undefined,
        reuse: importing ? {} : nonempty(reuse),
        values: importing ? {} : nonempty(values),
        authorized: importing ? [] : authorized,
        registrationFile: registrationFile.trim() || undefined,
        proxy: !importing && hasDownloads ? proxy || undefined : undefined,
        tokenEnv: !importing && hasDownloads ? tokenEnv || undefined : undefined,
      };
      if (plan) {
        const result = await api.benchPreparePlan(recipe.id, body);
        if (inContext()) setPreview(result);
        return;
      }
      const run = await api.benchPrepare(recipe.id, body);
      if (inContext()) setQuery({ preparation: run.id });
      else toast(`Preparation started: ${run.id}. Find it in Runs.`);
    } catch (e) {
      if (inContext()) setError((e as Error).message);
    } finally {
      operation.current = false;
      if (inContext()) setBusy(null);
    }
  };
  const cancel = async () => {
    if (operation.current || !canCancel || !current) return;
    operation.current = true;
    setCancelling(true);
    setError(null);
    try {
      await api.cancel(current.run.id);
      if (inContext()) status.reload();
    } catch (e) {
      if (inContext()) setError((e as Error).message);
    } finally {
      operation.current = false;
      if (inContext()) setCancelling(false);
    }
  };
  return (
    <form
      onChange={() => setPreview(null)}
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      {runId && (
        <section className="preparation-record" aria-label="Selected preparation">
          <div className="preparation-record-heading">
            <strong>
              Preparation{" "}
              <Link className="mono" href={runPath(runId)}>
                {runId}
              </Link>
            </strong>
            <button
              type="button"
              className="btn sm"
              onClick={() => setQuery({ preparation: null })}
            >
              New preparation
            </button>
          </div>
          <p className="sub">Leaving this record does not cancel its Run.</p>
          <ReadStatus state={status} label="preparation" />
          {status.data && !current && (
            <div className="callout" role="alert">
              This record does not match the selected benchmark ({recipe.id}). Reported benchmark:{" "}
              {status.data.family}.
              {status.data.run.id === runId && (
                <Link
                  className="btn sm"
                  href={`/benchmarks?mode=resources&family=${encodeURIComponent(status.data.family)}&preparation=${encodeURIComponent(runId)}`}
                >
                  Open matching benchmark
                </Link>
              )}
            </div>
          )}
          {current && current.state !== "running" && current.run.cleanup !== "done" && (
            <p className="callout" role="status">
              Cleanup is not confirmed. Review the Run before continuing preparation.
            </p>
          )}
          {current && <PreparationResult status={current} />}
        </section>
      )}
      {recipe.integrations && (recipe.integrations.length > 1 || unavailable) && (
        <label className="preparation-field preparation-choice">
          Integration
          <select
            className="input"
            value={integration ?? route?.id}
            disabled={!!busy || !!runId}
            onChange={(e) => setQuery({ integration: e.target.value })}
          >
            {unavailable && <option value={integration}>{integration} — unavailable</option>}
            {recipe.integrations.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name}
                {r.preparation === "import" ? " · import only" : ""}
              </option>
            ))}
          </select>
        </label>
      )}
      {unavailable && (
        <div className="callout" role="alert">
          This integration is unavailable. Choose another integration.
        </div>
      )}
      {!importOnly && !unavailable && <PreparationGuide recipe={recipe} />}
      <fieldset
        className="preparation-fields"
        disabled={!!busy || cancelling || unavailable || Boolean(runId && !current)}
      >
        <legend>Resources and inputs</legend>
        <div className="preparation-intro">
          <h2>{recipe.name}</h2>
          <p>
            {importOnly
              ? "Import a complete definition for this integration. Orbit will check its task listing before registration."
              : recipe.description}
          </p>
          <p className="muted">
            Paths refer to the machine running Orbit. Existing files are checked and reused in
            place.
          </p>
          {!hasDownloads && !importOnly && (
            <div className="preparation-mode">
              <strong>Manual setup required</strong>
              <p>
                Prepare the local resources using the guide. This recipe has no automatic resource
                downloads.
              </p>
            </div>
          )}
          {importing && (
            <p className="preparation-mode" role="status">
              Using an existing definition. Resource downloads and preparation commands are skipped;
              Orbit validates the definition and task listing before registration.
            </p>
          )}
          {!importOnly && steps.length > 0 && (
            <ol>
              {[...new Set(steps)].map((step) => (
                <li key={step}>{step}</li>
              ))}
            </ol>
          )}
        </div>
        {!importOnly && (
          <section aria-label="Official resources" className="preparation-resources">
            {recipe.resources.map((resource) => (
              <article key={resource.id} className="preparation-resource">
                <div className="preparation-resource-title">
                  <h3>{resource.label}</h3>
                  <span className="chip">
                    {resource.access === "authorization"
                      ? "Access required"
                      : resource.kind === "manual"
                        ? "Follow official setup"
                        : "Official download"}
                  </span>
                </div>
                <a href={resource.url} target="_blank" rel="noreferrer">
                  View official source ↗
                </a>
                {resource.revision && (
                  <p className="muted">
                    Version: <code>{resource.revision}</code>
                  </p>
                )}
                <p>{resource.instructions}</p>
                {resource.access === "authorization" && (
                  <div className="preparation-access">
                    <a
                      href={resource.authorizationUrl ?? resource.url}
                      target="_blank"
                      rel="noreferrer"
                    >
                      Open access / license instructions ↗
                    </a>
                    {!importing && resource.kind !== "manual" && (
                      <label>
                        <input
                          type="checkbox"
                          checked={authorized.includes(resource.id)}
                          onChange={(e) =>
                            setAuthorized(
                              e.target.checked
                                ? [...authorized, resource.id]
                                : authorized.filter((id) => id !== resource.id),
                            )
                          }
                        />{" "}
                        I have completed the official access requirements
                      </label>
                    )}
                  </div>
                )}
                {!importing && (
                  <label className="preparation-field">
                    {resource.kind === "manual"
                      ? "Prepared local path"
                      : "Reuse an existing local path (optional)"}
                    <input
                      className="input"
                      value={reuse[resource.id] ?? ""}
                      placeholder="/absolute/path"
                      onChange={(e) => setReuse({ ...reuse, [resource.id]: e.target.value })}
                    />
                  </label>
                )}
              </article>
            ))}
          </section>
        )}
        {!importOnly && recipe.fields.length > 0 && (
          <section className="preparation-settings" aria-label="Preparation inputs">
            <h3>Environment and preparation inputs</h3>
            <p>
              {importing
                ? "A complete definition supplies the setup. Other recipe inputs are skipped."
                : hasDownloads
                  ? "Missing inputs appear as next steps. Public downloads can finish while you prepare these prerequisites."
                  : "Complete the native setup using the guide, then provide its benchmark JSON definition. Missing inputs appear as next steps."}
            </p>
            {recipe.fields.map((field) => (
              <label className="preparation-field" key={field.id}>
                {field.label}
                <input
                  className="input"
                  disabled={importing && field.id !== "registration"}
                  value={
                    field.id === "registration"
                      ? registrationFile
                      : (values[field.id] ?? field.default ?? "")
                  }
                  placeholder={
                    field.kind === "path"
                      ? "/absolute/path"
                      : field.kind === "image"
                        ? "Image name or digest"
                        : "Value"
                  }
                  onChange={(e) =>
                    field.id === "registration"
                      ? setRegistrationFile(e.target.value)
                      : setValues({ ...values, [field.id]: e.target.value })
                  }
                />
                <span className="muted">{field.help}</span>
              </label>
            ))}
          </section>
        )}
        <label className="preparation-field">
          Preparation directory
          <input
            className="input"
            value={destination}
            onChange={(e) => setDestination(e.target.value)}
          />
        </label>
        <details className="preparation-settings" open={importOnly || undefined}>
          <summary>
            {hasDownloads && !importing
              ? "Registration and download settings"
              : "Registration settings"}
          </summary>
          {!hasRegistrationField && (
            <label className="preparation-field">
              Import an existing benchmark JSON definition
              <input
                className="input"
                value={registrationFile}
                placeholder="/absolute/benchmark.json"
                onChange={(e) => setRegistrationFile(e.target.value)}
              />
            </label>
          )}
          <label className="preparation-field">
            Registration name (optional)
            <input className="input" value={name} onChange={(e) => setName(e.target.value)} />
          </label>
          {hasDownloads && !importing && (
            <>
              <label className="preparation-field">
                Download proxy (optional)
                <input
                  className="input"
                  value={proxy}
                  placeholder="http://127.0.0.1:17890"
                  onChange={(e) => setProxy(e.target.value)}
                />
              </label>
              <label className="preparation-field">
                Token environment variable name (optional)
                <input
                  className="input"
                  value={tokenEnv}
                  placeholder="HF_TOKEN"
                  onChange={(e) => setTokenEnv(e.target.value)}
                />
                <span className="muted">
                  Set this variable in the daemon's environment. Enter its name here, never the
                  token.
                </span>
              </label>
            </>
          )}
        </details>
      </fieldset>
      {error && (
        <div className="callout" role="alert">
          {error}
        </div>
      )}
      {preview && <PreparationPlanView preview={preview} />}
      <div className="preparation-actions">
        <button
          className="btn"
          type="button"
          disabled={!!busy || cancelling || !canSubmit || unavailable}
          onClick={() => void submit(true)}
        >
          {busy === "plan" ? "Checking…" : "Preview preparation"}
        </button>
        <button
          className="btn primary"
          type="submit"
          disabled={!!busy || cancelling || !canSubmit || unavailable || (importOnly && !importing)}
        >
          {busy === "run"
            ? "Starting…"
            : runId
              ? "Continue preparation"
              : importing
                ? "Validate and register"
                : hasDownloads
                  ? "Download, prepare and register"
                  : "Check setup and register"}
        </button>
        {canCancel && (
          <button
            className="btn"
            type="button"
            disabled={!!busy || cancelling}
            onClick={() => {
              void cancel();
            }}
          >
            {cancelling ? "Cancelling…" : "Cancel preparation"}
          </button>
        )}
      </div>
    </form>
  );
}

export function PreparationPlanView({ preview }: { preview: PreparationPreview }) {
  return (
    <section className="preparation-result" aria-live="polite">
      <h3>Preparation preview · {preview.integration}</h3>
      <p>Local metadata only. No downloads, adapter execution or registration.</p>
      <ul>
        {preview.registrationNames.map((n) => (
          <li key={n}>
            Existing registration{" "}
            <Link href={`/benchmarks?mode=local&setup=${encodeURIComponent(n)}`}>{n}</Link>
          </li>
        ))}
        {preview.resources.map((r) => (
          <li key={r.id}>
            {r.id} · {r.action} {r.path && <code>{r.path}</code>}{" "}
            {r.version && <code>{r.version}</code>}
          </li>
        ))}
        {preview.fields.map((f) => (
          <li key={`field-${f.id}`}>
            {f.id} · {f.source}
          </li>
        ))}
        {[...new Set(preview.actions)].map((action) => (
          <li key={action}>{action}</li>
        ))}
      </ul>
      {preview.imageMap && (
        <p>
          Image map · {preview.imageMap.pinned}/{preview.imageMap.entries} immutable entries
          {preview.imageMap.minimumMissing !== undefined &&
            `, at least ${preview.imageMap.minimumMissing} missing for full Verified coverage`}
        </p>
      )}
      {preview.pending.length > 0 && (
        <>
          <strong>Action needed</strong>
          <ul>
            {preview.pending.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </>
      )}
      <strong>Checks at execution</strong>
      <ul>
        {preview.checks.map((item) => (
          <li key={item}>{item}</li>
        ))}
      </ul>
    </section>
  );
}

export function PreparationResult({ status }: { status: PreparationStatus }) {
  const labels = {
    running: "Preparing resources",
    needs_input: "Action needed",
    registered: "Registered",
    failed: "Preparation failed",
    cancelled: "Preparation cancelled",
  };
  return (
    <section className="preparation-result" aria-live="polite">
      <h3>{labels[status.state]}</h3>
      <Link href={`/runs/${status.run.id}`}>View progress and logs</Link>
      {status.pending.length > 0 && (
        <ul>
          {status.pending.map((item) => (
            <li key={item}>{item}</li>
          ))}
        </ul>
      )}
      {Object.entries(status.sourceRevisions ?? {}).map(([id, commit]) => (
        <p key={id}>
          Source {id} · <code>{commit}</code>
        </p>
      ))}
      {status.registrations.map((name) => (
        <p key={name}>
          <strong>{name}</strong>{" "}
          <Link
            className="btn sm"
            href={`/benchmarks?mode=local&setup=${encodeURIComponent(name)}&open=${encodeURIComponent(name)}&ptab=coverage`}
          >
            View setup and task coverage
          </Link>
        </p>
      ))}
      {status.state === "registered" && (
        <p>
          Registration validates the task listing. Runtime availability and benchmark calibration
          remain separate checks.
        </p>
      )}
      {status.state === "needs_input" && (
        <p>Completed downloads, if any, are retained. Complete the missing inputs and continue.</p>
      )}
    </section>
  );
}
