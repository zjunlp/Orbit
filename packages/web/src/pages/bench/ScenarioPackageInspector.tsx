import type { ScenarioInspection } from "@zjunlp/orbit/contracts";
import { useEffect, useRef, useState } from "react";
import { scenariosApi } from "../../lib/scenarios.ts";
import { useAsync } from "../../lib/use.ts";

export function scenarioInspectionIssue(value: ScenarioInspection): string | null {
  const scenario = value?.scenario;
  const preview = value?.preview;
  const definition = scenario?.definition;
  if (
    !scenario?.name ||
    !scenario.directory ||
    !/^[a-f0-9]{64}$/.test(scenario.digest) ||
    !preview?.draft ||
    scenario.digest !== preview.digest ||
    definition?.name !== scenario.name ||
    definition.path !== scenario.directory ||
    definition.adapter !== "scenario" ||
    definition.config?.digest !== scenario.digest ||
    preview.draft.image !== scenario.image
  )
    return "The inspection returned inconsistent package identities. Inspect again before adopting a package.";
  return null;
}

export function ScenarioPackageInspector({
  directory: initialDirectory,
  scope,
  busy,
  onUse,
}: {
  directory: string;
  scope: string;
  busy: boolean;
  onUse: (inspection: ScenarioInspection) => void;
}) {
  const [directory, setDirectory] = useState(initialDirectory);
  const [edited, setEdited] = useState(false);
  const [request, setRequest] = useState<{
    directory: string;
    scope: string;
    sequence: number;
  } | null>(null);
  const sequence = useRef(0);
  useEffect(() => {
    if (!edited) setDirectory(initialDirectory);
  }, [initialDirectory, edited]);
  const current = Boolean(request && request.directory === directory && request.scope === scope);
  const inspection = useAsync(
    async (signal) => {
      if (!current || !request) return null;
      const result = await scenariosApi.inspect({ directory: request.directory }, signal);
      const problem = scenarioInspectionIssue(result);
      if (problem) throw new Error(problem);
      return result;
    },
    [request, current],
    { resetKey: `${scope}:${directory}:${request?.sequence ?? ""}` },
  );
  const found = current && !inspection.error ? inspection.data : null;
  return (
    <details className="scenario-card scenario-inspection">
      <summary>Check existing directory</summary>
      <p>
        If creation was interrupted, check its output directory before trying again. This reads an
        existing package; it does not register or change it.
      </p>
      <form
        className="scenario-inspection-form"
        onSubmit={(event) => {
          event.preventDefault();
          setRequest({ directory, scope, sequence: ++sequence.current });
        }}
      >
        <label>
          Existing scenario directory
          <input
            className="input"
            required
            value={directory}
            placeholder="Absolute directory on the daemon machine"
            onChange={(event) => {
              setEdited(true);
              setDirectory(event.target.value);
              setRequest(null);
            }}
          />
        </label>
        <button className="btn" type="submit" disabled={inspection.loading && current}>
          {inspection.loading && current ? "Inspecting…" : "Inspect directory"}
        </button>
      </form>
      {current && inspection.error && (
        <p className="callout" role="alert">
          Could not inspect this directory: {inspection.error}. This does not prove an earlier
          creation failed; it may still be in progress. Check the path or try inspection again.
        </p>
      )}
      {found && (
        <section className="scenario-inspection-result" aria-label="Inspected scenario package">
          <h3>{found.scenario.name}</h3>
          <dl className="scenario-facts">
            <dt>Directory</dt>
            <dd>{found.scenario.directory}</dd>
            <dt>Package digest</dt>
            <dd>
              <code>{found.scenario.digest}</code>
            </dd>
            <dt>Image</dt>
            <dd>{found.scenario.image}</dd>
            <dt>Contents</dt>
            <dd>
              {found.preview.taskCount} tasks · {found.preview.inputFiles} input files ·{" "}
              {found.preview.checks} output checks
            </dd>
          </dl>
          <p>
            This is the package found in the directory, not confirmation of an earlier creation
            request. Adopting it replaces the current setup with these inspected contents.
          </p>
          <details>
            <summary>Task overview</summary>
            <p>{found.preview.draft.title}</p>
            <ul>
              {found.preview.draft.tasks.slice(0, 3).map((task) => (
                <li key={task.id}>{task.title}</li>
              ))}
            </ul>
            {found.preview.taskCount > 3 && (
              <p className="muted">{found.preview.taskCount - 3} more tasks in this package.</p>
            )}
          </details>
          <button
            className="btn primary"
            type="button"
            disabled={busy}
            onClick={() => {
              if (current && !busy) onUse(found);
            }}
          >
            Use this package
          </button>
          {busy && <p className="muted">Wait for the current action before replacing its setup.</p>}
        </section>
      )}
    </details>
  );
}
