import type {
  ScenarioCalibration,
  ScenarioCreated,
  ScenarioDraft,
  ScenarioInspection,
  ScenarioLatestCalibration,
  ScenarioPreview,
  ScenarioTemplate,
} from "@zjunlp/orbit/contracts";
import { type Ref, useEffect, useRef, useState } from "react";
import { CopyButton, Link } from "../../components/ui.tsx";
import { api } from "../../lib/api.ts";
import { beginCompletionFocus, type CompletionFocus } from "../../lib/completion-focus.ts";
import { scenariosApi } from "../../lib/scenarios.ts";
import { useAsync } from "../../lib/use.ts";
import { ScenarioPackageInspector } from "./ScenarioPackageInspector.tsx";
import { ScenarioRequestRecovery, useCalibrationRequest } from "./ScenarioRequestRecovery.tsx";
import { ScenarioTaskReview } from "./ScenarioTaskReview.tsx";
import { calibrationMatches } from "./scenario-calibration-draft.ts";
import { scenarioEvaluationHref } from "./scenario-evaluation-context.ts";
import "./scenarios.css";

const STORAGE = "orbit.scenario-builder.v1";
interface Form {
  mode: "template" | "import";
  difficulty: ScenarioTemplate["difficulty"];
  tasks: number;
  rows: number;
  seed: number;
  image: string;
  name: string;
  directory: string;
  json: string;
}
const DEFAULT_FORM: Form = {
  mode: "template",
  difficulty: "deduplicate",
  tasks: 6,
  rows: 30,
  seed: 1,
  image: "python:3.12-slim",
  name: "practice-ledger",
  directory: "",
  json: "",
};
interface Saved {
  form: Form;
  created: ScenarioCreated | null;
  job: string;
}

export function persistScenarioCompletion(
  expected: Saved,
  update: Partial<Pick<Saved, "created" | "job">>,
  storage: Pick<Storage, "getItem" | "setItem">,
): boolean {
  const current = JSON.parse(storage.getItem(STORAGE) ?? "null") as Saved | null;
  if (
    !current ||
    JSON.stringify(current.form) !== JSON.stringify(expected.form) ||
    JSON.stringify(current.created) !== JSON.stringify(expected.created) ||
    current.job !== expected.job
  )
    return false;
  storage.setItem(STORAGE, JSON.stringify({ ...current, ...update }));
  return true;
}

export function latestScenarioJob(
  history: ScenarioLatestCalibration,
  expected: Saved,
  current: Saved,
): string | undefined {
  if (
    !current.created ||
    !expected.created ||
    current.job !== expected.job ||
    current.created.name !== expected.created.name ||
    current.created.digest !== expected.created.digest ||
    history.benchmark !== current.created.name ||
    history.digest !== current.created.digest
  )
    return undefined;
  return history.latest?.job ?? "";
}

function restored(): Saved {
  const empty = { form: DEFAULT_FORM, created: null, job: "" };
  try {
    const value = JSON.parse(sessionStorage.getItem(STORAGE) ?? "null") as Saved | null;
    if (!value || typeof value.form?.name !== "string" || typeof value.form.json !== "string")
      return empty;
    return {
      form: { ...DEFAULT_FORM, ...value.form },
      created: value.created?.definition?.adapter === "scenario" ? value.created : null,
      job: typeof value.job === "string" ? value.job : "",
    };
  } catch {
    return empty;
  }
}

export function scenarioFormError(form: Pick<Form, "name" | "directory">): string | null {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(form.name))
    return "Use a benchmark name of 1–64 letters, digits, dots, underscores or hyphens.";
  if (!form.directory.startsWith("/") || form.directory === "/" || form.directory.includes("\0"))
    return "Choose a new absolute directory on the daemon machine.";
  return null;
}

export function scenarioVersionDraft(
  source: ScenarioPreview,
  parent: ScenarioCreated,
  names: string[],
): Form {
  let version = 2;
  const base = parent.name.replace(/-v\d+$/, "").slice(0, 57);
  while (names.includes(`${base}-v${version}`)) version++;
  const name = `${base}-v${version}`;
  const draft: ScenarioDraft = {
    ...source.draft,
    provenance: { ...source.draft.provenance, kind: "authored", parentDigest: parent.digest },
  };
  return {
    ...DEFAULT_FORM,
    mode: "import",
    name,
    directory: `${parent.directory}-v${version}`,
    image: source.draft.image,
    json: JSON.stringify(draft, null, 2),
  };
}

export function scenarioPackageForm(inspection: ScenarioInspection): Form {
  return {
    ...DEFAULT_FORM,
    mode: "import",
    name: inspection.scenario.name,
    directory: inspection.scenario.directory,
    image: inspection.preview.draft.image,
    json: JSON.stringify(inspection.preview.draft, null, 2),
  };
}

export function ScenarioBuilder() {
  const [initial] = useState(restored);
  const [form, setForm] = useState(initial.form);
  const [preview, setPreview] = useState<ScenarioPreview | null>(null);
  const [created, setCreated] = useState<ScenarioCreated | null>(initial.created);
  const [job, setJob] = useState(initial.job);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [storageError, setStorageError] = useState(false);
  const [notice, setNotice] = useState("");
  const previewHeading = useRef<HTMLHeadingElement>(null);
  const definitionEditor = useRef<HTMLTextAreaElement>(null);
  const createdHeading = useRef<HTMLHeadingElement>(null);
  const completion = useRef<{ focus: CompletionFocus; target: () => HTMLElement | null } | null>(
    null,
  );
  const mounted = useRef(true);
  const lock = useRef(false);
  const current = useRef<Saved>({ form, created, job });
  current.current = { form, created, job };
  const [poll, setPoll] = useState(Boolean(job));
  const setups = useAsync(() => api.benchmarks(), [created?.name]);
  const existing = setups.data?.find((item) => item.name === created?.name);
  const knownScenarios = setups.data?.filter((item) => item.adapter === "scenario") ?? [];
  const registered =
    existing?.adapter === "scenario" &&
    existing.path === created?.directory &&
    existing.config.digest === created?.digest;
  useEffect(() => {
    window.addEventListener("orbit-scenario-registration", setups.reload);
    return () => window.removeEventListener("orbit-scenario-registration", setups.reload);
  }, [setups.reload]);
  const history = useAsync(
    async (signal) => {
      const expected = current.current;
      if (!registered || !expected.created) return null;
      const result = await scenariosApi.latestCalibration(expected.created.name, signal);
      if (result.digest !== expected.created.digest || result.benchmark !== expected.created.name)
        throw new Error("The registered version changed. Reopen the scenario before continuing.");
      return { result, expected };
    },
    [registered, created?.name, created?.digest],
    { resetKey: `${registered}:${created?.name}:${created?.digest}` },
  );
  useEffect(() => {
    if (!history.data) return;
    const nextJob = latestScenarioJob(history.data.result, history.data.expected, current.current);
    if (nextJob !== undefined) setJob(nextJob);
  }, [history.data]);
  const request = useCalibrationRequest(
    (accepted) => {
      const selected = current.current.created;
      if (
        selected &&
        accepted.spec.benchmark === selected.name &&
        accepted.benchmarkSnapshot?.config.digest === selected.digest
      )
        history.reload();
    },
    () => {
      setups.reload();
      history.reload();
    },
  );
  const calibration = useAsync(
    (signal) => (job ? scenariosApi.calibration(job, signal) : Promise.resolve(null)),
    [job],
    { resetKey: job, poll: Boolean(job) && poll, pollMs: 3000 },
  );
  useEffect(() => {
    mounted.current = true;
    const restoreCompletion = () => {
      const saved = restored();
      if (JSON.stringify(saved.form) === JSON.stringify(current.current.form)) {
        setCreated(saved.created);
        setJob(saved.job);
      }
    };
    window.addEventListener("orbit-scenario-completion", restoreCompletion);
    return () => {
      mounted.current = false;
      completion.current?.focus.cancel();
      completion.current = null;
      window.removeEventListener("orbit-scenario-completion", restoreCompletion);
    };
  }, []);
  useEffect(() => {
    if (!notice || !completion.current) return;
    completion.current.focus.finish(completion.current.target());
    completion.current = null;
  }, [notice]);
  useEffect(() => {
    setPoll(Boolean(job));
  }, [job]);
  useEffect(() => {
    if (calibration.data?.phase === "done") setPoll(false);
  }, [calibration.data]);
  useEffect(() => {
    try {
      sessionStorage.setItem(STORAGE, JSON.stringify({ form, created, job }));
      setStorageError(false);
    } catch {
      setStorageError(true);
    }
  }, [form, created, job]);

  function update(change: Partial<Form>) {
    if (lock.current) return;
    setForm((value) => ({ ...value, ...change }));
    if (Object.keys(change).some((key) => key !== "name" && key !== "directory")) setPreview(null);
    setCreated(null);
    setJob("");
    setError(null);
    setNotice("");
  }
  async function perform(
    label: string,
    action: () => Promise<void>,
    result?: { message: string; target: () => HTMLElement | null },
  ) {
    if (lock.current) return;
    lock.current = true;
    completion.current?.focus.cancel();
    completion.current = result ? { focus: beginCompletionFocus(), target: result.target } : null;
    setBusy(label);
    setError(null);
    setNotice("");
    try {
      await action();
      if (mounted.current && result) setNotice(result.message);
    } catch (cause) {
      completion.current?.focus.cancel();
      completion.current = null;
      if (mounted.current) setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      lock.current = false;
      if (mounted.current) setBusy(null);
    }
  }
  function saveCompletion(expected: Saved, update: Partial<Pick<Saved, "created" | "job">>) {
    try {
      if (persistScenarioCompletion(expected, update, sessionStorage))
        window.dispatchEvent(new Event("orbit-scenario-completion"));
    } catch {
      if (mounted.current) setStorageError(true);
    }
  }
  async function makePreview() {
    await perform(
      "Previewing",
      async () => {
        let input: { draft: ScenarioDraft } | { template: ScenarioTemplate };
        if (form.mode === "import") {
          if (new TextEncoder().encode(form.json).length > 8 * 1024 * 1024)
            throw new Error(
              "Scenario JSON input must be at most 8 MiB; the normalized definition is limited to 4 MiB.",
            );
          const value = JSON.parse(form.json) as ScenarioDraft | { draft: ScenarioDraft };
          input = { draft: "draft" in value ? value.draft : value };
        } else
          input = {
            template: {
              kind: "data-processing",
              difficulty: form.difficulty,
              tasks: form.tasks,
              rows: form.rows,
              seed: form.seed,
              image: form.image,
            },
          };
        const result = await scenariosApi.preview(input);
        if (mounted.current) {
          setPreview(result);
          setCreated(null);
          setJob("");
        }
      },
      {
        message: "Preview ready. Review the tasks before creating a frozen scenario.",
        target: () => previewHeading.current,
      },
    );
  }
  function editPreview() {
    if (lock.current || !preview || created) return;
    completion.current?.focus.cancel();
    completion.current = { focus: beginCompletionFocus(), target: () => definitionEditor.current };
    update({
      mode: "import",
      image: preview.draft.image,
      json: JSON.stringify(preview.draft, null, 2),
    });
    setNotice(
      "Definition ready to edit. Preview the edited draft before creating a frozen scenario.",
    );
  }
  async function create() {
    if (!preview) return;
    const expected = { form, created, job };
    await perform(
      "Creating",
      async () => {
        const problem = scenarioFormError(form);
        if (problem) throw new Error(problem);
        if (setups.data?.some((item) => item.name === form.name))
          throw new Error(
            "This benchmark name is already registered. Choose a new name before creating the package.",
          );
        const result = await scenariosApi.create({
          name: form.name,
          directory: form.directory,
          draft: preview.draft,
          expectedDigest: preview.digest,
        });
        saveCompletion(expected, { created: result, job: "" });
        if (mounted.current) setCreated(result);
      },
      {
        message: "Frozen scenario created. Register this version to continue.",
        target: () => createdHeading.current,
      },
    );
  }
  function useExistingPackage(inspection: ScenarioInspection) {
    if (lock.current) return;
    completion.current?.focus.cancel();
    completion.current = { focus: beginCompletionFocus(), target: () => createdHeading.current };
    request.clear();
    setForm(scenarioPackageForm(inspection));
    setPreview(inspection.preview);
    setCreated(inspection.scenario);
    setJob("");
    history.reload();
    setError(null);
    setNotice(
      "Existing package selected. Review its registration and calibration before evaluation.",
    );
  }
  async function register() {
    if (!created) return;
    await perform(
      "Registering",
      async () => {
        try {
          await api.benchRegister(created.definition);
        } finally {
          window.dispatchEvent(new Event("orbit-scenario-registration"));
        }
      },
      {
        message: "Scenario registered. Review the control checks before evaluation.",
        target: () => createdHeading.current,
      },
    );
  }
  function calibrate() {
    if (!created || !registered || request.request.requestId || request.request.error) return;
    try {
      setError(null);
      request.begin(created, Math.min(3, preview?.taskCount ?? 3));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }
  async function openExisting(name: string) {
    const setup = knownScenarios.find((item) => item.name === name);
    if (!setup) return;
    await perform("Loading scenario", async () => {
      const [info, history] = await Promise.all([
        api.benchInfo(name),
        scenariosApi.latestCalibration(name),
      ]);
      const image = info.capabilities?.conditions.image;
      const digest = info.capabilities?.conditions.scenarioDigest;
      if (
        !image ||
        !digest ||
        digest !== setup.config.digest ||
        history.digest !== digest ||
        history.benchmark !== name
      )
        throw new Error(
          "This setup does not match a frozen scenario. Check its definition before continuing.",
        );
      if (mounted.current) {
        request.clear();
        setCreated({
          name,
          directory: setup.path,
          digest,
          image,
          definition: setup,
          files: ["scenario.json", "runtime.py", "benchmark.json", "README.md"],
          nextSteps: [
            `orbit bench scenario calibrate ${name} --sample 3 --expected-digest ${digest}`,
          ],
        });
        setForm((value) => ({ ...value, name, directory: setup.path, image }));
        setPreview(null);
        setJob(history.latest?.job ?? "");
      }
    });
  }

  function startAnother() {
    if (lock.current) return;
    request.clear();
    setForm({ ...DEFAULT_FORM });
    setPreview(null);
    setCreated(null);
    setJob("");
    setError(null);
    setNotice("");
  }
  async function newVersion() {
    if (!created) return;
    await perform("Loading version", async () => {
      const source = await scenariosApi.draft(created.name);
      if (source.digest !== created.digest)
        throw new Error("The registered version changed. Reopen it before creating a new version.");
      if (mounted.current) {
        request.clear();
        setForm(
          scenarioVersionDraft(
            source,
            created,
            knownScenarios.map((item) => item.name),
          ),
        );
        setPreview(null);
        setCreated(null);
        setJob("");
      }
    });
  }
  const historyReady = Boolean(
    registered &&
      !history.loading &&
      !history.error &&
      history.data &&
      (job !== history.data.expected.job || job === (history.data.result.latest?.job ?? "")),
  );
  const matchingCalibration = calibrationMatches(calibration.data, created, job);
  const passed =
    historyReady &&
    !calibration.error &&
    matchingCalibration &&
    calibration.data?.phase === "done" &&
    calibration.data.passed;
  const step = created ? (passed ? 3 : 2) : preview ? 1 : 0;

  return (
    <div className="scenario-builder">
      <header className="scenario-heading">
        <div>
          <h2>Practice scenarios</h2>
          <p>Create file-processing tasks with independent grading for your next RSI round.</p>
        </div>
        {created && (
          <button type="button" className="btn" disabled={Boolean(busy)} onClick={startAnother}>
            Create another scenario
          </button>
        )}
      </header>
      {request.request.error && (
        <div className="callout" role="alert">
          {request.request.error}
          <button className="btn" type="button" onClick={request.clear}>
            Return to scenario
          </button>
        </div>
      )}
      {request.request.requestId && (
        <ScenarioRequestRecovery
          key={request.request.requestId}
          requestId={request.request.requestId}
          knownJobId={request.request.jobId}
          progress={request.progress}
          current={created}
          onRetry={request.retry}
          onAccepted={request.accept}
          onClear={request.clear}
        />
      )}
      <ScenarioProgress step={step} />
      <p className="scenario-completion" role="status" aria-live="polite">
        {notice}
      </p>
      <ScenarioPackageInspector
        directory={form.directory}
        scope={JSON.stringify({ form, created: created?.digest, directory: created?.directory })}
        busy={Boolean(busy)}
        onUse={useExistingPackage}
      />
      {knownScenarios.length > 0 && (
        <section className="scenario-card" aria-label="Existing practice scenarios">
          <label className="scenario-existing">
            Continue an existing scenario
            <select
              className="input"
              aria-label="Continue an existing scenario"
              value={registered ? created?.name : ""}
              disabled={Boolean(busy)}
              onChange={(event) => void openExisting(event.target.value)}
            >
              <option value="">Choose a registered practice benchmark</option>
              {knownScenarios.map((item) => (
                <option key={item.name} value={item.name}>
                  {item.name}
                </option>
              ))}
            </select>
          </label>
        </section>
      )}
      {!created && (
        <details className="scenario-settings" open={!preview}>
          <summary>
            {preview ? "Practice settings · edit draft" : "Describe your practice tasks"}
            <small>Draft saved in this browser tab</small>
          </summary>
          <nav className="scenario-choice" aria-label="Scenario source">
            <button
              className="btn"
              type="button"
              disabled={Boolean(busy)}
              aria-pressed={form.mode === "template"}
              onClick={() => update({ mode: "template" })}
            >
              <strong>Generate tasks</strong>
              <small>Choose a skill and task size</small>
            </button>
            <button
              className="btn"
              type="button"
              disabled={Boolean(busy)}
              aria-pressed={form.mode === "import"}
              onClick={() => update({ mode: "import" })}
            >
              <strong>Import Agent definition</strong>
              <small>Use a JSON file or paste a draft</small>
            </button>
          </nav>
          <fieldset className="scenario-form" disabled={Boolean(busy)}>
            <legend>{form.mode === "template" ? "Task generator" : "Import a definition"}</legend>
            {form.mode === "template" ? (
              <>
                <label>
                  Practice skill
                  <select
                    className="input"
                    value={form.difficulty}
                    onChange={(event) =>
                      update({ difficulty: event.target.value as Form["difficulty"] })
                    }
                  >
                    <option value="filter">Filter records by multiple conditions</option>
                    <option value="deduplicate">Resolve updates before filtering</option>
                    <option value="aggregate">Resolve updates and aggregate a ledger</option>
                  </select>
                </label>
                <div className="scenario-fields">
                  <label>
                    Tasks
                    <input
                      className="input"
                      type="number"
                      min={1}
                      max={50}
                      value={form.tasks}
                      onChange={(event) => update({ tasks: Number(event.target.value) })}
                    />
                  </label>
                  <label>
                    Records per task
                    <input
                      className="input"
                      type="number"
                      min={5}
                      max={200}
                      value={form.rows}
                      onChange={(event) => update({ rows: Number(event.target.value) })}
                    />
                  </label>
                  <label>
                    Generation seed
                    <input
                      className="input"
                      type="number"
                      min={0}
                      max={2147483647}
                      value={form.seed}
                      onChange={(event) => update({ seed: Number(event.target.value) })}
                    />
                  </label>
                </div>
                <details className="scenario-runtime">
                  <summary>
                    Runtime image <code>{form.image}</code>
                  </summary>
                  <label>
                    Docker image with Python 3
                    <input
                      className="input"
                      value={form.image}
                      onChange={(event) => update({ image: event.target.value })}
                      spellCheck={false}
                    />
                  </label>
                  <p>
                    The image must already be available on the daemon machine. Creation pins its
                    exact image ID; calibration checks that it runs.
                  </p>
                </details>
              </>
            ) : (
              <>
                <p>
                  Edit a new draft here, then preview and save it in a new directory. Previously
                  created versions keep their own calibration evidence.
                </p>
                <label>
                  Import JSON file
                  <input
                    className="input"
                    type="file"
                    accept=".json,application/json"
                    onChange={(event) => {
                      const file = event.target.files?.[0];
                      event.target.value = "";
                      if (!file) return;
                      void perform("Reading definition", async () => {
                        if (file.size > 8 * 1024 * 1024)
                          throw new Error("Choose a JSON file smaller than 8 MiB.");
                        const json = await file.text();
                        if (mounted.current) {
                          setForm((value) => ({ ...value, json }));
                          setPreview(null);
                          setError(null);
                        }
                      });
                    }}
                  />
                </label>
                <div className="scenario-json-field">
                  <label htmlFor="scenario-json">Scenario JSON</label>
                  <textarea
                    id="scenario-json"
                    ref={definitionEditor}
                    className="input scenario-json"
                    rows={8}
                    value={form.json}
                    onChange={(event) => update({ json: event.target.value })}
                    spellCheck={false}
                    placeholder="Paste a draft from orbit bench scenario preview --json, or a definition authored by your Agent."
                  />
                </div>
                <p>
                  Definitions contain task instructions, input files and expected text or JSON
                  outputs. The built-in adapter runs them with independent grading.
                </p>
              </>
            )}
            <div className="scenario-section-label">Save as a new version</div>
            <div className="scenario-fields">
              <label>
                Benchmark name
                <input
                  className="input"
                  value={form.name}
                  onChange={(event) => update({ name: event.target.value })}
                  maxLength={64}
                />
              </label>
              <label>
                New directory on the daemon machine
                <input
                  className="input"
                  value={form.directory}
                  onChange={(event) => update({ directory: event.target.value })}
                  placeholder="/data/my-practice/scenario-v1"
                  spellCheck={false}
                />
              </label>
            </div>
            <p>
              The parent directory must exist. Each version uses a new directory; existing files are
              kept.
            </p>
            <button type="button" className="btn primary" onClick={() => void makePreview()}>
              {busy === "Previewing" ? "Previewing…" : "Preview tasks"}
            </button>
          </fieldset>
        </details>
      )}
      {storageError && (
        <p className="callout" role="status">
          This browser could not save the draft. Keep this page open or copy your definition before
          leaving.
        </p>
      )}
      {error && (
        <div className="callout" role="alert">
          {error}
        </div>
      )}
      {preview && !created && (
        <>
          <ScenarioPreviewPanel
            preview={preview}
            headingRef={previewHeading}
            onEdit={editPreview}
            disabled={Boolean(busy)}
          />
          <button
            type="button"
            className="btn primary"
            disabled={Boolean(busy)}
            onClick={() => void create()}
          >
            {busy === "Creating" ? "Creating…" : "Create frozen scenario"}
          </button>
        </>
      )}
      {created && (
        <section className="scenario-card" aria-label="Created scenario">
          <div className="scenario-heading">
            <h3 ref={createdHeading} tabIndex={-1}>
              {created.name}
            </h3>
            <span className="scenario-badge">
              {registered ? "Registered" : "Created · not registered"}
            </span>
          </div>
          <p>
            {!registered
              ? "Next: register this frozen version to make it available for evaluation."
              : passed
                ? "Controls passed for the sampled tasks. This version is ready for a practice evaluation."
                : job
                  ? "Follow the control checks below before using the scores."
                  : "Next: check the grader with empty, wrong and reference outputs."}
          </p>
          <details className="scenario-version">
            <summary>
              Frozen version <code>{created.digest.slice(0, 12)}</code>
            </summary>
            <dl className="scenario-facts">
              <dt>Directory</dt>
              <dd>{created.directory}</dd>
              <dt>Version</dt>
              <dd>
                <code>{created.digest}</code>
              </dd>
              <dt>Runtime image</dt>
              <dd>
                <code>{created.image}</code>
              </dd>
            </dl>
          </details>
          {setups.error && (
            <p className="callout" role="alert">
              {setups.error}{" "}
              <button className="btn" type="button" onClick={setups.reload}>
                Retry registration check
              </button>
            </p>
          )}
          {existing && !registered && (
            <p className="callout" role="alert">
              This name belongs to another setup. Choose a new name and directory to create a
              separate version.
              <button
                type="button"
                className="btn"
                disabled={Boolean(busy)}
                onClick={() => {
                  setCreated(null);
                  setJob("");
                  setForm((value) => ({
                    ...value,
                    name: `${value.name.slice(0, 60)}-new`,
                    directory: `${value.directory}-new`,
                  }));
                }}
              >
                Edit draft for a different name
              </button>
            </p>
          )}
          {!registered ? (
            <button
              className="btn primary"
              type="button"
              disabled={Boolean(busy || setups.loading || existing || setups.error)}
              onClick={() => void register()}
            >
              {busy === "Registering" ? "Registering…" : "Register benchmark"}
            </button>
          ) : (
            <div className="scenario-choice">
              <button
                type="button"
                className={job ? "btn" : "btn primary"}
                disabled={Boolean(
                  busy ||
                    request.request.requestId ||
                    request.request.error ||
                    !historyReady ||
                    (job && calibration.data?.phase !== "done"),
                )}
                onClick={() => void calibrate()}
              >
                {busy === "Starting checks"
                  ? "Starting checks…"
                  : job
                    ? "Run checks again"
                    : "Run calibration"}
              </button>
              <button
                type="button"
                className="btn"
                disabled={Boolean(busy || history.loading)}
                onClick={() => {
                  setups.reload();
                  history.reload();
                  calibration.reload();
                }}
              >
                Refresh calibration
              </button>
              <Link
                className="btn"
                href={`/benchmarks?mode=local&setup=${encodeURIComponent(created.name)}`}
              >
                View setup
              </Link>
            </div>
          )}
          <p>
            Calibration checks up to three tasks with empty, deliberately wrong and reference
            outputs, repeated twice and rescored. It starts CPU Docker Runs and does not call a
            model.
          </p>
          <details>
            <summary>Agent and CLI commands</summary>
            <pre>{created.nextSteps.join("\n")}</pre>
            <CopyButton text={created.nextSteps.join("\n")} label="Copy scenario commands" />
          </details>
          {registered && (
            <div className="scenario-version-action">
              <div>
                <strong>Continue improving this scenario</strong>
                <p>
                  Start an editable copy with a new name and directory. This frozen version stays
                  available.
                </p>
              </div>
              <button
                type="button"
                className="btn"
                disabled={Boolean(busy)}
                onClick={() => void newVersion()}
              >
                {busy === "Loading version" ? "Loading version…" : "Create a new version"}
              </button>
            </div>
          )}
        </section>
      )}
      {registered && !historyReady && (
        <div className="callout" role={history.error ? "alert" : "status"}>
          {history.error ? (
            <>
              {history.error}{" "}
              <button type="button" className="btn" onClick={history.reload}>
                Retry calibration history
              </button>
            </>
          ) : (
            "Checking the latest calibration for this version…"
          )}
        </div>
      )}
      {job && historyReady && (
        <section className="scenario-card" aria-label="Scenario calibration">
          {calibration.error ? (
            <div className="callout" role="alert">
              {calibration.error}{" "}
              <button type="button" className="btn" onClick={calibration.reload}>
                Retry
              </button>
            </div>
          ) : calibration.data ? (
            matchingCalibration ? (
              <ScenarioCalibrationPanel result={calibration.data} />
            ) : (
              <p className="callout" role="alert">
                This result does not identify the selected scenario version. Reopen the registered
                scenario before relying on its calibration; older results without a frozen digest
                cannot establish readiness.
              </p>
            )
          ) : (
            <p role="status">Loading calibration…</p>
          )}
          <Link href={`/bench/${encodeURIComponent(job)}`}>Open calibration evidence</Link>
        </section>
      )}
      {created && registered && (
        <section className="scenario-card">
          <h3>Use this scenario</h3>
          <p>
            {passed
              ? "The sampled controls passed. Choose an Agent configuration for a practice evaluation."
              : "Complete calibration before relying on these scores. You can prepare an evaluation while the checks run."}
          </p>
          <Link
            className={passed ? "btn primary" : "btn"}
            href={scenarioEvaluationHref({ benchmark: created.name, digest: created.digest })}
          >
            Configure evaluation
          </Link>
          <p>
            Reference-output replay checks grading, not independent solvability. Evaluate progress
            on separate, frozen benchmarks that were not used to create these tasks.
          </p>
        </section>
      )}
    </div>
  );
}

export function ScenarioProgress({ step }: { step: number }) {
  return (
    <ol className="scenario-progress" aria-label="Scenario progress">
      {["Define tasks", "Review & create", "Register & check", "Use scenario"].map(
        (label, index) => (
          <li
            key={label}
            aria-current={index === step ? "step" : undefined}
            className={index < step ? "complete" : ""}
          >
            <span aria-hidden="true">{index < step ? "✓" : index + 1}</span>
            <strong>{label}</strong>
          </li>
        ),
      )}
    </ol>
  );
}

export function ScenarioPreviewPanel({
  preview,
  headingRef,
  onEdit,
  disabled = false,
}: {
  preview: ScenarioPreview;
  headingRef?: Ref<HTMLHeadingElement>;
  onEdit?: () => void;
  disabled?: boolean;
}) {
  const [definitionOpen, setDefinitionOpen] = useState(false);
  return (
    <section className="scenario-card" aria-label="Scenario preview">
      <h3 ref={headingRef} tabIndex={-1}>
        Preview: {preview.draft.title}
      </h3>
      <div className="scenario-stats">
        <span>
          <strong>{preview.taskCount}</strong> tasks
        </span>
        <span>
          <strong>{preview.inputFiles}</strong> input files
        </span>
        <span>
          <strong>{preview.checks}</strong> output checks
        </span>
      </div>
      <p>
        Only task instructions and input files enter the Agent solve. Expected output contents stay
        with the independent verifier.
      </p>
      <ScenarioTaskReview key={preview.digest} tasks={preview.draft.tasks} />
      {onEdit && (
        <div className="scenario-edit-definition">
          <div>
            <strong>Adapt this practice</strong>
            <p>
              Open the complete definition as an editable draft. Your name and destination stay in
              place.
            </p>
          </div>
          <button className="btn" type="button" disabled={disabled} onClick={onEdit}>
            Edit this definition
          </button>
        </div>
      )}
      <details
        open={definitionOpen}
        onToggle={(event) => setDefinitionOpen(event.currentTarget.open)}
      >
        <summary>Full definition for an Agent to extend</summary>
        {definitionOpen && (
          <>
            <p>
              Includes private reference outputs. Use it for scenario authoring; keep it out of
              solve and evolution editor inputs.
            </p>
            <pre className="scenario-definition">{JSON.stringify(preview.draft, null, 2)}</pre>
            <CopyButton
              text={JSON.stringify(preview.draft, null, 2)}
              label="Copy scenario definition"
            />
          </>
        )}
      </details>
    </section>
  );
}

export function ScenarioCalibrationPanel({ result }: { result: ScenarioCalibration }) {
  return (
    <>
      <h3>
        {result.phase === "running"
          ? "Calibration running"
          : result.passed
            ? "Sampled calibration passed"
            : "Calibration needs attention"}
      </h3>
      {result.phase === "running" ? (
        <p role="status">
          Waiting for all controls, rescoring and cleanup. Pending checks do not establish a
          failure.
        </p>
      ) : null}
      <ul className="scenario-checks">
        {result.checks.map((check) => (
          <li key={check.name}>
            <strong
              className={`scenario-check-status ${result.phase === "running" && check.result !== "passed" ? "pending" : check.result}`}
            >
              {result.phase === "running" && check.result !== "passed" ? "pending" : check.result}
            </strong>
            <span>
              {check.name}
              <small>{check.detail}</small>
            </span>
          </li>
        ))}
      </ul>
    </>
  );
}
