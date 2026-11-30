import type {
  ScenarioCalibration,
  ScenarioCreated,
  ScenarioDraft,
  ScenarioPreview,
  ScenarioTemplate,
} from "@zjunlp/orbit/contracts";
import { useEffect, useRef, useState } from "react";
import { CopyButton, Link } from "../../components/ui.tsx";
import { api } from "../../lib/api.ts";
import { scenariosApi } from "../../lib/scenarios.ts";
import { useAsync } from "../../lib/use.ts";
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

export function ScenarioBuilder() {
  const [initial] = useState(restored);
  const [form, setForm] = useState(initial.form);
  const [preview, setPreview] = useState<ScenarioPreview | null>(null);
  const [created, setCreated] = useState<ScenarioCreated | null>(initial.created);
  const [job, setJob] = useState(initial.job);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [storageError, setStorageError] = useState(false);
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
      window.removeEventListener("orbit-scenario-completion", restoreCompletion);
    };
  }, []);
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
    setPreview(null);
    setCreated(null);
    setJob("");
    setError(null);
  }
  async function perform(label: string, action: () => Promise<void>) {
    if (lock.current) return;
    lock.current = true;
    setBusy(label);
    setError(null);
    try {
      await action();
    } catch (cause) {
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
    await perform("Previewing", async () => {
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
    });
  }
  async function create() {
    if (!preview) return;
    const expected = { form, created, job };
    await perform("Creating", async () => {
      const problem = scenarioFormError(form);
      if (problem) throw new Error(problem);
      const result = await scenariosApi.create({
        name: form.name,
        directory: form.directory,
        draft: preview.draft,
        expectedDigest: preview.digest,
      });
      saveCompletion(expected, { created: result, job: "" });
      if (mounted.current) setCreated(result);
    });
  }
  async function register() {
    if (!created) return;
    await perform("Registering", async () => {
      await api.benchRegister(created.definition);
      if (mounted.current) setups.reload();
    });
  }
  async function calibrate() {
    if (!created || !registered) return;
    const expected = { form, created, job };
    await perform("Starting checks", async () => {
      const result = await scenariosApi.calibrate(created.name, {
        sample: Math.min(3, preview?.taskCount ?? 3),
      });
      saveCompletion(expected, { job: result.id });
      if (mounted.current) {
        setJob(result.id);
        setPoll(true);
      }
    });
  }
  async function openExisting(name: string) {
    const setup = knownScenarios.find((item) => item.name === name);
    if (!setup) return;
    await perform("Loading scenario", async () => {
      const [info, jobs] = await Promise.all([api.benchInfo(name), api.benchJobs()]);
      const image = info.capabilities?.conditions.image;
      const digest = info.capabilities?.conditions.scenarioDigest;
      if (!image || !digest || digest !== setup.config.digest)
        throw new Error(
          "This setup does not match a frozen scenario. Check its definition before continuing.",
        );
      const previous = jobs.find(
        (item) =>
          item.spec.benchmark === name &&
          item.spec.options.scenarioControl === "v1" &&
          item.benchmarkSnapshot?.config.digest === digest,
      );
      if (mounted.current) {
        setCreated({
          name,
          directory: setup.path,
          digest,
          image,
          definition: setup,
          files: ["scenario.json", "runtime.py", "benchmark.json", "README.md"],
          nextSteps: [`orbit bench scenario calibrate ${name} --sample 3`],
        });
        setForm((value) => ({ ...value, name, directory: setup.path, image }));
        setPreview(null);
        setJob(previous?.id ?? "");
      }
    });
  }

  return (
    <div className="scenario-builder">
      <header>
        <h2>Create a practice scenario</h2>
        <p>
          Build new file-processing tasks, check their grading, then use them in an RSI round. Your
          draft stays in this browser tab when you refresh or switch views.
        </p>
      </header>
      {knownScenarios.length > 0 && (
        <section className="scenario-card" aria-label="Existing practice scenarios">
          <label className="scenario-existing">
            Continue an existing scenario
            <select
              className="input"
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
          <p>
            Reload the frozen definition and its latest available calibration, or create a new
            scenario below.
          </p>
        </section>
      )}
      <nav className="scenario-choice" aria-label="Scenario source">
        <button
          className="btn"
          type="button"
          disabled={Boolean(busy)}
          aria-pressed={form.mode === "template"}
          onClick={() => update({ mode: "template" })}
        >
          Generate tasks
        </button>
        <button
          className="btn"
          type="button"
          disabled={Boolean(busy)}
          aria-pressed={form.mode === "import"}
          onClick={() => update({ mode: "import" })}
        >
          Import Agent definition
        </button>
      </nav>
      <fieldset className="scenario-form" disabled={Boolean(busy)}>
        <legend>1. Describe the practice</legend>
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
              The image must already be available on the daemon machine. Creation pins its exact
              image ID; calibration checks that it runs.
            </p>
          </>
        ) : (
          <>
            <label>
              Scenario JSON
              <textarea
                className="input scenario-json"
                rows={12}
                value={form.json}
                onChange={(event) => update({ json: event.target.value })}
                spellCheck={false}
                placeholder="Paste a draft from orbit bench scenario preview --json, or a definition authored by your Agent."
              />
            </label>
            <p>
              Definitions contain task instructions, input files and expected text or JSON outputs.
              The built-in adapter runs them with independent grading.
            </p>
          </>
        )}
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
          <ScenarioPreviewPanel preview={preview} />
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
          <h3>2. Register and check {created.name}</h3>
          <p>The scenario package is frozen. Registration makes it available in New evaluation.</p>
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
              <span className="scenario-registered">Registered</span>
              <button
                type="button"
                className="btn primary"
                disabled={Boolean(busy || (job && calibration.data?.phase !== "done"))}
                onClick={() => void calibrate()}
              >
                {busy === "Starting checks"
                  ? "Starting checks…"
                  : job
                    ? "Run checks again"
                    : "Run calibration"}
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
        </section>
      )}
      {job && (
        <section className="scenario-card" aria-label="Scenario calibration">
          {calibration.error ? (
            <div className="callout" role="alert">
              {calibration.error}{" "}
              <button type="button" className="btn" onClick={calibration.reload}>
                Retry
              </button>
            </div>
          ) : calibration.data ? (
            <ScenarioCalibrationPanel result={calibration.data} />
          ) : (
            <p role="status">Loading calibration…</p>
          )}
          <Link href={`/bench/${encodeURIComponent(job)}`}>Open calibration evidence</Link>
        </section>
      )}
      {created && registered && (
        <section className="scenario-card">
          <h3>3. Use this scenario</h3>
          <p>
            {calibration.data?.passed
              ? "The sampled controls passed. Choose an Agent configuration for a practice evaluation."
              : "Complete calibration before relying on these scores. You can prepare an evaluation while the checks run."}
          </p>
          <Link
            className="btn primary"
            href={`/bench/new?benchmark=${encodeURIComponent(created.name)}`}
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

export function ScenarioPreviewPanel({ preview }: { preview: ScenarioPreview }) {
  return (
    <section className="scenario-card" aria-label="Scenario preview">
      <h3>Preview: {preview.draft.title}</h3>
      <p>
        {preview.taskCount} tasks · {preview.inputFiles} input files · {preview.checks} output
        checks
      </p>
      <p>
        Only task instructions and input files enter the Agent solve. Expected output contents stay
        with the independent verifier.
      </p>
      {preview.draft.tasks.slice(0, 3).map((task, index) => (
        <details key={task.id} open={index === 0}>
          <summary>{task.title}</summary>
          <pre>{task.instruction}</pre>
          <p>Inputs: {task.inputs.map((file) => file.path).join(", ") || "none"}</p>
          <p>
            Checked outputs:{" "}
            {task.expected.map((file) => `${file.path} (${file.format})`).join(", ")}
          </p>
        </details>
      ))}
      {preview.taskCount > 3 && (
        <p>{preview.taskCount - 3} more tasks are included in the full definition.</p>
      )}
      <details>
        <summary>Full definition for an Agent to extend</summary>
        <pre className="scenario-definition">{JSON.stringify(preview.draft, null, 2)}</pre>
        <CopyButton
          text={JSON.stringify(preview.draft, null, 2)}
          label="Copy scenario definition"
        />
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
            <strong>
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
