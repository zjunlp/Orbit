import type { Run, RunSpecInput, WarmStep } from "@zjunlp/orbit/contracts";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { IconBox, IconSearch, IconTerminal } from "../../components/icons.tsx";
import { CopyButton, Link, Loading, StateBadge, toast } from "../../components/ui.tsx";
import { api } from "../../lib/api.ts";
import { dateTime, duration, shellQuote } from "../../lib/format.ts";
import { setQuery, useLocation } from "../../lib/router.ts";
import { useAsync } from "../../lib/use.ts";
import { CandidateExport } from "./CandidateExport.tsx";
import { CandidateHistory } from "./CandidateHistory.tsx";
import { useWarmCreation, WarmCreationRecovery } from "./WarmCreationRecovery.tsx";
import { WarmStepLog } from "./WarmStepLog.tsx";
import { warmCreationHref } from "./warm-creation-draft.ts";
import "../bench/preparation.css";
import "./environments.css";

function useDraft<T>(key: string, initial: T) {
  const [draft, setDraft] = useState<T>(() => {
    try {
      return JSON.parse(sessionStorage.getItem(key) ?? "null") ?? initial;
    } catch {
      return initial;
    }
  });
  useEffect(() => {
    try {
      sessionStorage.setItem(key, JSON.stringify(draft));
    } catch {
      /* Private browsing may disable storage. */
    }
  }, [key, draft]);
  return [draft, setDraft] as const;
}

const freshDraft = {
  name: "Evolution workspace",
  image: "python:3.12-slim",
  project: "",
  command: "true",
  auth: "",
  cpus: 2,
  memGB: 4,
  gpus: 0,
  timeoutMin: 120,
  idleTimeoutMin: 10,
  initialStepTimeoutMin: 10,
  network: true,
};
type Draft = typeof freshDraft & {
  gpuAllocation?: "exclusive" | "shared";
  gpuReservationGB?: number;
};

export function warmSpec(draft: Draft): RunSpecInput {
  return {
    name: draft.name.trim(),
    image: draft.image.trim(),
    ...(draft.project.trim() ? { project: draft.project.trim() } : {}),
    ...(draft.auth ? { auth: draft.auth } : {}),
    command: ["/bin/sh", "-c", draft.command],
    resources: {
      cpus: draft.cpus,
      memGB: draft.memGB,
      gpus: draft.gpus,
      ...(draft.gpus > 0 && draft.gpuAllocation === "shared"
        ? { gpuReservationGB: draft.gpuReservationGB ?? 4 }
        : {}),
    },
    network: draft.network,
    timeoutMin: draft.timeoutMin,
    warm: {
      idleTimeoutMin: draft.idleTimeoutMin,
      initialStepTimeoutMin: draft.initialStepTimeoutMin,
      maxSteps: 64,
    },
  };
}

export function Environments({
  completedRunId,
  onCreated,
}: {
  completedRunId?: string;
  onCreated: (run: Run) => void;
}) {
  const selected = useLocation().query.get("environment");
  const [limit, setLimit] = useState(60);
  const list = useAsync(() => api.warmRuns(limit), [limit, completedRunId], {
    poll: true,
    pollMs: 5000,
  });
  const [search, setSearch] = useState("");
  const [creating, setCreating] = useState(false);
  const [previousRequest, setPreviousRequest] = useState<string | null>(null);
  const [resolvedRequest, setResolvedRequest] = useState<string | null>(null);
  const formToken = useRef(0);
  const selectionContext = useRef({ selected, epoch: 0 });
  useLayoutEffect(() => {
    if (selectionContext.current.selected !== selected)
      selectionContext.current = { selected, epoch: selectionContext.current.epoch + 1 };
  }, [selected]);
  const toggleForm = () => {
    formToken.current += 1;
    setCreating((value) => !value);
  };
  const mounted = useRef(true);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const creation = useWarmCreation((requestId) => {
    const token = formToken.current;
    const epoch = selectionContext.current.epoch;
    const current = () => {
      const query = new URLSearchParams(location.search);
      return (
        mounted.current &&
        token === formToken.current &&
        epoch === selectionContext.current.epoch &&
        location.pathname === "/evolution" &&
        [null, "environments"].includes(query.get("tab")) &&
        query.get("environment") === selected &&
        query.get("warmRequest") === requestId
      );
    };
    return {
      current,
      created: (run) => {
        onCreated(run);
        if (!current()) return;
        setResolvedRequest(requestId);
        setQuery({ environment: run.id });
        formToken.current += 1;
        setCreating(false);
      },
    };
  });
  const separateSetup = () => {
    if (creation.request.requestId)
      setPreviousRequest(warmCreationHref(creation.request.requestId, creation.request.runId));
    setQuery({ warmRequest: null, warmRun: null }, { replace: false });
    formToken.current += 1;
    setCreating(true);
  };
  const environments = list.data?.runs ?? [];
  const visible = environments.filter((run) =>
    `${run.spec.name ?? ""} ${run.id} ${run.spec.image ?? ""}`
      .toLowerCase()
      .includes(search.trim().toLowerCase()),
  );
  const selectedRun = environments.find((run) => run.id === selected);
  return (
    <div className="warm-page col">
      <header className="page-header warm-heading">
        <div>
          <h1>Reusable environments</h1>
          <p>Start Docker once and keep the workspace ready for your next iteration.</p>
        </div>
        <button
          className="btn primary"
          type="button"
          onClick={() =>
            !creating && resolvedRequest && resolvedRequest === creation.request.requestId
              ? separateSetup()
              : toggleForm()
          }
        >
          <IconTerminal size={15} />
          {creating ? "Hide form" : "New environment"}
        </button>
      </header>
      {creation.request.error && (
        <p className="callout" role="alert">
          {creation.request.error}{" "}
          <button className="btn" type="button" onClick={separateSetup}>
            Open a separate setup
          </button>
        </p>
      )}
      {creation.request.requestId && (
        <WarmCreationRecovery
          key={creation.request.requestId}
          requestId={creation.request.requestId}
          knownRunId={creation.request.runId}
          progress={creation.progress}
          onRetry={creation.retry}
          onSeparate={separateSetup}
          onResolved={setResolvedRequest}
        />
      )}
      {previousRequest && (
        <p className="muted">
          <Link href={previousRequest}>Check the previous creation request</Link> before starting
          another environment.
        </p>
      )}
      {creating && (
        <CreateEnvironment
          key={formToken.current}
          blocked={Boolean(creation.request.requestId || creation.request.error)}
          onStart={creation.begin}
        />
      )}
      {list.error && (
        <div className="callout" role="alert">
          {list.error}
          <button className="btn sm" type="button" onClick={list.reload}>
            Retry
          </button>
        </div>
      )}
      {!list.data && list.loading ? (
        <Loading what="Loading environments" />
      ) : environments.length === 0 && !selected && !creating && !list.error ? (
        <section className="warm-empty">
          <div className="warm-empty-icon">
            <IconBox size={28} />
          </div>
          <h2>A workspace for repeated experiments</h2>
          <p>
            Keep dependencies and working files between commands. Label each candidate, review its
            output, and continue in the same container.
          </p>
          <ol className="warm-empty-flow" aria-label="Environment workflow">
            <li className="warm-step-card">
              <span className="warm-step-num">01</span>
              <strong>Start once</strong>
              <span>Boot a Docker workspace with your image, CPU, RAM and optional GPU share.</span>
            </li>
            <li className="warm-step-card">
              <span className="warm-step-num">02</span>
              <strong>Run candidates</strong>
              <span>
                Execute fast iterations inside the warm container and label each candidate.
              </span>
            </li>
            <li className="warm-step-card">
              <span className="warm-step-num">03</span>
              <strong>Review outputs</strong>
              <span>Inspect logs, compare diffs and export winning patches to evaluations.</span>
            </li>
          </ol>
          <button className="btn primary" type="button" onClick={toggleForm}>
            <IconTerminal size={15} /> Create your first environment
          </button>
          <small>Independent benchmark evaluation stays available from Evaluations.</small>
        </section>
      ) : (
        environments.length > 0 && (
          <details className="warm-library card" open={!selected}>
            <summary>
              <span>
                <strong>{selected ? "Switch environment" : "Your environments"}</strong>
                <span className="muted">
                  {selectedRun?.spec.name ??
                    (selected ? selected : `${environments.length} loaded`)}
                </span>
              </span>
            </summary>
            <div className="card-b">
              <label className="warm-search">
                <IconSearch size={15} />
                <input
                  className="input"
                  aria-label="Search loaded environments"
                  placeholder="Search by name, image or Run ID"
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                />
              </label>
              <div className="warm-environment-grid">
                {visible.map((run) => (
                  <button
                    key={run.id}
                    type="button"
                    className={`warm-environment-item${selected === run.id ? " selected" : ""}`}
                    aria-pressed={selected === run.id}
                    onClick={() => setQuery({ environment: run.id })}
                  >
                    <div className="warm-environment-title">
                      <IconBox size={16} />
                      <strong>{run.spec.name ?? run.id}</strong>
                      <StateBadge state={run.state} />
                    </div>
                    <span className="warm-environment-image" title={run.spec.image}>
                      {run.spec.image ?? run.image ?? "Docker environment"}
                    </span>
                    <div className="warm-environment-meta">
                      <span>{run.warm?.steps.length ?? 0} commands</span>
                      <span>
                        {run.spec.resources.cpus} CPU · {run.spec.resources.memGB} GB
                      </span>
                    </div>
                    <code>{run.id}</code>
                  </button>
                ))}
              </div>
              {!visible.length && (
                <p className="muted">
                  No match in the loaded environments. Clear the search or load earlier
                  environments.
                </p>
              )}
              {list.data?.next && (
                <button
                  className="btn sm"
                  type="button"
                  disabled={list.loading}
                  onClick={() => setLimit((current) => current + 60)}
                >
                  {list.loading ? "Loading…" : "Load earlier environments"}
                </button>
              )}
            </div>
          </details>
        )
      )}
      {selected && <EnvironmentDetail key={selected} id={selected} onChange={list.reload} />}
    </div>
  );
}

function CreateEnvironment({
  onStart,
  blocked,
}: {
  onStart: (spec: RunSpecInput, check: (details: string[]) => void) => Promise<void>;
  blocked: boolean;
}) {
  const [draft, setDraft] = useDraft<Draft>("orbit:warm:create", freshDraft);
  const profiles = useAsync(() => api.authProfiles(), []);
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);
  const mounted = useRef(true);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const [error, setError] = useState<string | null>(null);
  const [checks, setChecks] = useState<string[]>([]);
  const update = <K extends keyof Draft>(key: K, value: Draft[K]) =>
    setDraft({ ...draft, [key]: value });
  return (
    <form
      className="card warm-form"
      onSubmit={async (event) => {
        event.preventDefault();
        if (submitting.current || blocked) return;
        submitting.current = true;
        setBusy(true);
        setError(null);
        setChecks([]);
        try {
          await onStart(warmSpec(draft), (details) => {
            if (mounted.current) setChecks(details);
          });
        } catch (cause) {
          const message = (cause as Error).message;
          if (mounted.current) setError(message);
          else toast(`Environment creation: ${message}`);
        } finally {
          submitting.current = false;
          if (mounted.current) setBusy(false);
        }
      }}
    >
      <div className="card-h">
        <IconTerminal size={16} /> Create a warm environment
      </div>
      <fieldset
        className="card-b col"
        disabled={busy}
        style={{ gap: 12, border: 0, margin: 0, minWidth: 0 }}
      >
        <div className="grid-2">
          <label className="preparation-field">
            Name
            <input
              className="input"
              required
              maxLength={200}
              value={draft.name}
              onChange={(e) => update("name", e.target.value)}
            />
          </label>
          <label className="preparation-field">
            Docker image
            <input
              className="input"
              required
              value={draft.image}
              onChange={(e) => update("image", e.target.value)}
              placeholder="Image name or digest"
            />
          </label>
          <label className="preparation-field">
            Project path (optional)
            <input
              className="input"
              value={draft.project}
              onChange={(e) => update("project", e.target.value)}
              placeholder="Absolute Git repository path on this machine"
            />
          </label>
          <label className="preparation-field">
            Agent credentials
            <select
              className="input"
              value={draft.auth}
              onChange={(e) => update("auth", e.target.value)}
            >
              <option value="">No Agent profile</option>
              {profiles.data?.map((p) => (
                <option key={p.name} value={p.name}>
                  {p.name} · {p.harness}
                </option>
              ))}
            </select>
          </label>
        </div>
        {profiles.error && (
          <p className="callout" role="alert">
            Could not load Agent profiles: {profiles.error}{" "}
            <button className="btn sm" type="button" onClick={profiles.reload}>
              Retry profiles
            </button>
          </p>
        )}
        {!profiles.loading && !profiles.error && !profiles.data?.length && (
          <p className="muted">
            To run an Agent here, <Link href="/agents">set up its credentials</Link> first. Shell
            commands can run without a profile.
          </p>
        )}
        <label className="preparation-field">
          Initial command
          <textarea
            className="input"
            required
            aria-label="Initial command"
            rows={3}
            spellCheck={false}
            value={draft.command}
            onChange={(e) => update("command", e.target.value)}
          />
        </label>
        <div className="grid-2">
          <NumberField
            label="Initial command timeout (minutes)"
            value={draft.initialStepTimeoutMin}
            min={0.1}
            max={60}
            onChange={(value) => update("initialStepTimeoutMin", value)}
          />
          <NumberField
            label="Environment lifetime (minutes)"
            value={draft.timeoutMin}
            min={1}
            max={1440}
            onChange={(value) => update("timeoutMin", value)}
          />
          <NumberField
            label="Close after idle (minutes)"
            value={draft.idleTimeoutMin}
            min={0.1}
            max={60}
            onChange={(value) => update("idleTimeoutMin", value)}
          />
        </div>
        <details>
          <summary>Resources and networking</summary>
          <div className="grid-2" style={{ marginTop: 10 }}>
            <NumberField
              label="CPUs"
              value={draft.cpus}
              min={0.1}
              max={1024}
              onChange={(value) => update("cpus", value)}
            />
            <NumberField
              label="Memory (GB)"
              value={draft.memGB}
              min={0.1}
              max={4096}
              onChange={(value) => update("memGB", value)}
            />
            <NumberField
              label="GPUs"
              value={draft.gpus}
              min={0}
              max={128}
              step={1}
              onChange={(value) => update("gpus", value)}
            />
            {draft.gpus > 0 && (
              <>
                <label className="preparation-field">
                  GPU allocation
                  <select
                    className="input"
                    aria-label="GPU allocation"
                    value={draft.gpuAllocation ?? "exclusive"}
                    onChange={(event) =>
                      update("gpuAllocation", event.target.value as "exclusive" | "shared")
                    }
                  >
                    <option value="exclusive">Exclusive GPU</option>
                    <option value="shared">Share available GPU memory</option>
                  </select>
                </label>
                {draft.gpuAllocation === "shared" && (
                  <NumberField
                    label="Peak GPU memory per card (GiB)"
                    value={draft.gpuReservationGB ?? 4}
                    min={0.1}
                    max={1024}
                    onChange={(value) => update("gpuReservationGB", value)}
                  />
                )}
              </>
            )}
            <label className="warm-network-option">
              <input
                type="checkbox"
                checked={draft.network}
                onChange={(e) => update("network", e.target.checked)}
              />{" "}
              Network access
            </label>
          </div>
        </details>
        {draft.gpus > 0 && draft.gpuAllocation === "shared" && (
          <p className="muted">
            Shared placement reserves the declared peak per card, including while idle. Other
            workloads can use the same GPU. This is a scheduling reservation, not an enforced GPU
            memory limit.
          </p>
        )}
        <p className="muted">
          Resources remain reserved while idle. The image must provide a POSIX shell, timeout and
          setsid. Development state stays in this container; benchmark scores require independent
          evaluation.
        </p>
        {checks.length > 0 && (
          <div className="callout">
            {checks.map((text) => (
              <p key={text}>{text}</p>
            ))}
          </div>
        )}
        {error && (
          <div className="callout" role="alert">
            {error}
          </div>
        )}
        {blocked && !busy && (
          <p className="muted">
            An existing creation request is retained above. Check it or explicitly open a separate
            setup; these edits will not change its retry inputs.
          </p>
        )}
        <button className="btn primary" disabled={busy || blocked} type="submit">
          {busy ? "Checking and creating…" : "Create environment"}
        </button>
        {busy && (
          <p className="muted" role="status">
            Hiding this form or switching views does not cancel creation. The result will appear in
            your environments.
          </p>
        )}
      </fieldset>
    </form>
  );
}

function NumberField({
  label,
  value,
  min,
  max,
  step = 0.1,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number | "any";
  onChange: (value: number) => void;
}) {
  return (
    <label className="preparation-field">
      {label}
      <input
        className="input"
        required
        type="number"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => onChange(e.target.valueAsNumber)}
      />
    </label>
  );
}

function EnvironmentDetail({ id, onChange }: { id: string; onChange: () => void }) {
  const detail = useAsync((signal) => api.warm(id, signal), [id], {
    poll: true,
    pollMs: 1500,
    resetKey: id,
  });
  const [busy, setBusy] = useState(false);
  const run = detail.data;
  const refresh = () => {
    detail.reload();
    onChange();
  };
  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await fn();
      refresh();
    } catch (cause) {
      toast((cause as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const statusError = detail.error ? (
    <div className="callout" role="alert">
      {run
        ? "Status update failed; showing the last known state. "
        : "Could not load this environment. "}
      {detail.error}{" "}
      <button className="btn sm" type="button" onClick={detail.reload}>
        Retry status
      </button>
    </div>
  ) : null;
  if (!run) return statusError ?? <Loading what="Loading environment" />;
  const alive = ["queued", "starting", "running"].includes(run.state);
  const runningStep = run.warm?.steps.find(
    (step) => step.state === "pending" || step.state === "running",
  );
  const stepLimitReached = (run.warm?.steps.length ?? 0) >= (run.spec.warm?.maxSteps ?? 0);
  const ready =
    !detail.error &&
    run.state === "running" &&
    Boolean(run.warm?.readyAt) &&
    !run.warm?.closing &&
    !run.stopRequested;
  return (
    <div className="col" style={{ gap: 16 }}>
      {statusError}
      <section className="card warm-detail-card">
        <div className="card-h">
          <IconBox size={17} /> {run.spec.name ?? run.id}
        </div>
        <div className="card-b col" style={{ gap: 10 }}>
          <div className="row" style={{ gap: 18, flexWrap: "wrap" }}>
            <StateBadge state={run.state} large />
            {alive && run.warm?.closing && (
              <span className="muted">Closing after this command</span>
            )}
            <span>Lease: {run.lease?.state ?? (alive ? "awaiting allocation" : "none")}</span>
            <span>Cleanup: {run.cleanup}</span>
            <Link href={`/runs/${encodeURIComponent(run.id)}`}>Run details and artifacts</Link>
          </div>
          {run.reason && <p>{run.reason}</p>}
          <div className="warm-metrics">
            <div>
              <span>Docker startup</span>
              <strong>
                {run.warm?.startupMs == null ? "—" : `${(run.warm.startupMs / 1000).toFixed(2)} s`}
              </strong>
              <small>Measured for this container</small>
            </div>
            <div>
              <span>Reused starts</span>
              <strong>
                {Math.max(0, (run.warm?.steps.filter((step) => step.startedAt).length ?? 0) - 1)}
              </strong>
              <small>Commands after the initial start</small>
            </div>
            <div>
              <span>
                {run.lease?.state === "active" ? "Reserved resources" : "Resource request"}
              </span>
              <strong>
                {run.spec.resources.cpus} <small>CPU</small> · {run.spec.resources.memGB}{" "}
                <small>GB</small>
              </strong>
              <small>
                {run.spec.resources.gpus} GPU ·{" "}
                {run.lease?.state === "released"
                  ? "reservation released"
                  : run.lease?.state === "active"
                    ? alive
                      ? "held while idle"
                      : "held until cleanup completes"
                    : alive
                      ? "awaiting allocation"
                      : "no active reservation"}
              </small>
            </div>
          </div>
          <div className="warm-runtime-meta">
            <span>
              Container{" "}
              <code>
                {run.containerId?.slice(0, 16) ?? (alive ? "Waiting for startup" : "Not retained")}
              </code>
            </span>
            <span>
              Lifetime {run.spec.timeoutMin} min · idle limit {run.spec.warm?.idleTimeoutMin} min
            </span>
          </div>
          {ready && !runningStep && !stepLimitReached && (
            <p className="warm-ready">
              <span className="dot" style={{ background: "var(--st-succeeded)" }} /> Ready for the
              next command
            </p>
          )}
          {alive && (
            <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
              <button
                className="btn"
                type="button"
                disabled={
                  busy || Boolean(detail.error) || run.state !== "running" || run.warm?.closing
                }
                onClick={() => void act(() => api.closeWarm(id))}
              >
                Close after current command
              </button>
              <button
                className="btn danger"
                type="button"
                disabled={busy || Boolean(run.stopRequested)}
                onClick={() => void act(() => api.cancel(id))}
              >
                Stop environment now
              </button>
            </div>
          )}
        </div>
      </section>
      {alive && (
        <CommandForm
          id={id}
          steps={run.warm?.steps ?? []}
          enabled={ready && !runningStep && !stepLimitReached}
          onSubmitted={refresh}
          busyReason={
            detail.error
              ? "Refresh the environment status before submitting another command."
              : runningStep
                ? "Wait for the current command or cancel it below."
                : stepLimitReached
                  ? `This environment has reached its ${run.spec.warm?.maxSteps} command limit. Create a new environment to continue.`
                  : !ready
                    ? "The environment must be ready before submitting a command."
                    : ""
          }
        />
      )}
      <CandidateHistory key={run.id} run={run} />
      <section className="card">
        <div className="card-h">
          Command history{" "}
          <span className="sub">Latest first · {run.warm?.steps.length ?? 0} commands</span>
        </div>
        <div className="card-b col" style={{ gap: 14 }}>
          <p className="muted">
            Workspace reset restores only /workspace to its initial snapshot. Installed packages,
            /tmp and other container state persist. Background command processes are stopped between
            steps.
          </p>
          {(run.warm?.steps ?? [])
            .slice()
            .reverse()
            .map((step) => (
              <Step
                key={step.requestId}
                run={run}
                step={step}
                onCancel={() => void act(() => api.cancelWarmStep(id, step.requestId))}
                busy={busy}
                captureStatusUnavailable={Boolean(detail.error)}
              />
            ))}
          {!run.warm?.steps.length && (
            <p className="muted">The initial command will appear when the container starts.</p>
          )}
        </div>
      </section>
    </div>
  );
}

interface CommandFields {
  name: string;
  command: string;
  resetWorkspace: boolean;
  timeoutMin: number;
  requestId: string;
}

type CommandDraft = CommandFields & { previous?: CommandFields };

export function warmCommandDraft(step: WarmStep, current: CommandDraft): CommandDraft {
  const { previous: _previous, ...previous } = current;
  const command =
    step.command.length === 3 && step.command[0] === "/bin/sh" && step.command[1] === "-c"
      ? (step.command[2] as string)
      : `exec ${shellQuote(step.command)}`;
  return {
    name: step.name ?? "",
    command,
    resetWorkspace: step.resetWorkspace,
    timeoutMin: step.timeoutMin,
    requestId: crypto.randomUUID(),
    previous,
  };
}

type DraftStorage = Pick<Storage, "getItem" | "setItem">;

export function persistWarmCompletion(
  key: string,
  requestId: string,
  nextRequestId: string,
  storage?: DraftStorage,
): boolean {
  try {
    const target = storage ?? sessionStorage;
    const saved = JSON.parse(target.getItem(key) ?? "null") as CommandDraft | null;
    if (saved?.requestId !== requestId) return false;
    const { previous: _previous, ...fields } = saved;
    target.setItem(key, JSON.stringify({ ...fields, requestId: nextRequestId }));
    return true;
  } catch {
    return false;
  }
}

export function currentWarmDraft(
  key: string,
  draft: CommandDraft,
  storage?: DraftStorage,
): CommandDraft {
  try {
    const saved = JSON.parse(
      (storage ?? sessionStorage).getItem(key) ?? "null",
    ) as CommandDraft | null;
    if (
      saved &&
      typeof saved.requestId === "string" &&
      saved.name === draft.name &&
      saved.command === draft.command &&
      saved.resetWorkspace === draft.resetWorkspace &&
      saved.timeoutMin === draft.timeoutMin
    )
      return saved;
  } catch {
    /* Private browsing may disable storage. */
  }
  return draft;
}

function CommandForm({
  id,
  steps,
  enabled,
  onSubmitted,
  busyReason,
}: {
  id: string;
  enabled: boolean;
  onSubmitted: () => void;
  busyReason: string;
  steps: WarmStep[];
}) {
  const storageKey = `orbit:warm:command:${id}`;
  const [draft, setDraft] = useDraft<CommandDraft>(storageKey, {
    name: "",
    command: "",
    resetWorkspace: false,
    timeoutMin: 10,
    requestId: crypto.randomUUID(),
  });
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [source, setSource] = useState<string | null>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const history = steps.filter((step) => ["succeeded", "failed", "cancelled"].includes(step.state));
  const selected = history.find((step) => step.requestId === source) ?? history.at(-1);
  const invalidTimeout =
    !Number.isFinite(draft.timeoutMin) || draft.timeoutMin <= 0 || draft.timeoutMin > 60;
  return (
    <form
      className="card warm-form"
      onSubmit={async (event) => {
        event.preventDefault();
        if (!enabled || submitting.current || invalidTimeout || !draft.command.trim()) return;
        submitting.current = true;
        setBusy(true);
        setError(null);
        try {
          const submitted = currentWarmDraft(storageKey, draft);
          const { previous: _previous, ...fields } = submitted;
          await api.warmStep(id, {
            ...fields,
            name: submitted.name.trim() || undefined,
            command: ["/bin/sh", "-c", submitted.command],
          });
          const nextRequestId = crypto.randomUUID();
          persistWarmCompletion(storageKey, submitted.requestId, nextRequestId);
          setDraft((current) => {
            if (current.requestId !== draft.requestId) return current;
            const { previous: _previous, ...fields } = current;
            return { ...fields, requestId: nextRequestId };
          });
          onSubmitted();
        } catch (cause) {
          setError((cause as Error).message);
        } finally {
          submitting.current = false;
          setBusy(false);
        }
      }}
    >
      <div className="card-h">Next iteration or candidate</div>
      <fieldset
        className="card-b col"
        disabled={busy}
        style={{ gap: 12, border: 0, margin: 0, minWidth: 0 }}
      >
        {selected && (
          <details className="warm-command-history">
            <summary>Use a previous command</summary>
            <div className="warm-command-source">
              <label className="preparation-field">
                Previous command
                <select
                  className="input"
                  aria-label="Previous command"
                  value={selected.requestId}
                  onChange={(event) => setSource(event.target.value)}
                >
                  {history.toReversed().map((step) => (
                    <option key={step.requestId} value={step.requestId}>
                      {step.index + 1}. {step.name ?? step.requestId} · {step.state}
                    </option>
                  ))}
                </select>
              </label>
              <button
                className="btn"
                type="button"
                onClick={() => {
                  setDraft(warmCommandDraft(selected, currentWarmDraft(storageKey, draft)));
                  setError(null);
                  editor.current?.focus();
                }}
              >
                Load into editor
              </button>
            </div>
            <p className="muted">
              Copies the command, label, timeout and workspace reset choice into a new request.
              Loading does not execute it.
            </p>
          </details>
        )}
        {draft.previous && (
          <div className="warm-command-restore" role="status">
            <p className="muted">Review the loaded command and its settings before running.</p>
            <button
              className="btn sm"
              type="button"
              onClick={() => {
                if (!draft.previous) return;
                setDraft(draft.previous);
                setError(null);
                editor.current?.focus();
              }}
            >
              Restore previous draft
            </button>
          </div>
        )}
        <div className="grid-2">
          <label className="preparation-field">
            Label
            <input
              className="input"
              maxLength={200}
              value={draft.name}
              onChange={(e) =>
                setDraft({ ...draft, name: e.target.value, requestId: crypto.randomUUID() })
              }
              placeholder="Candidate B · improve tool use"
            />
          </label>
          <NumberField
            label="Command timeout (minutes)"
            value={draft.timeoutMin}
            min={0}
            max={60}
            step="any"
            onChange={(timeoutMin) =>
              setDraft({ ...draft, timeoutMin, requestId: crypto.randomUUID() })
            }
          />
        </div>
        <label className="preparation-field">
          Command
          <textarea
            className="input"
            required
            aria-label="Command"
            ref={editor}
            rows={4}
            spellCheck={false}
            value={draft.command}
            onChange={(e) =>
              setDraft({ ...draft, command: e.target.value, requestId: crypto.randomUUID() })
            }
            placeholder="Run the next development command"
          />
        </label>
        <label>
          <input
            type="checkbox"
            checked={draft.resetWorkspace}
            onChange={(e) =>
              setDraft({
                ...draft,
                resetWorkspace: e.target.checked,
                requestId: crypto.randomUUID(),
              })
            }
          />{" "}
          Restore /workspace from its initial snapshot before this command
        </label>
        <p className="muted">
          Each step has a separate log and $ORBIT_OUTPUT directory. Unchecked reset continues the
          previous workspace.
        </p>
        {invalidTimeout && (
          <p className="callout">Timeout must be greater than 0 and at most 60 minutes.</p>
        )}
        {busyReason && <p className="muted">{busyReason}</p>}
        {error && (
          <div className="callout" role="alert">
            {error} The request ID is retained so retrying this unchanged command will not execute
            it twice.
          </div>
        )}
        <button
          type="submit"
          className="btn primary"
          disabled={!enabled || busy || invalidTimeout || !draft.command.trim()}
        >
          {busy ? "Submitting…" : "Run command in this container"}
        </button>
      </fieldset>
    </form>
  );
}

function Step({
  run,
  step,
  onCancel,
  busy,
  captureStatusUnavailable,
}: {
  run: Run;
  step: WarmStep;
  onCancel: () => void;
  busy: boolean;
  captureStatusUnavailable: boolean;
}) {
  const pending = step.state === "pending" || step.state === "running";
  const seconds = step.startedAt
    ? Math.max(
        0,
        (Date.parse(step.endedAt ?? new Date().toISOString()) - Date.parse(step.startedAt)) / 1000,
      )
    : null;
  return (
    <article className="warm-step">
      <div className="row" style={{ justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
        <strong>
          {step.index + 1}. {step.name ?? step.requestId}
        </strong>
        <span className="warm-step-status">
          <StateBadge state={step.state === "pending" ? "queued" : step.state} />
          {seconds === null ? "" : duration(seconds * 1000)}
        </span>
      </div>
      <p className="muted">
        {step.resetWorkspace ? "Reset workspace" : "Continue workspace"} · timeout {step.timeoutMin}{" "}
        min · {dateTime(step.submittedAt)}
      </p>
      <div className="warm-command-preview">
        <pre>{shellQuote(step.command)}</pre>
        <CopyButton text={shellQuote(step.command)} label="command" title="Copy command" />
      </div>
      {step.reason && <p>{step.reason}</p>}
      <div className="row" style={{ gap: 10, flexWrap: "wrap" }}>
        <WarmStepLog key={`${run.id}:${step.requestId}`} runId={run.id} step={step} />
        <Link
          href={`/runs/${encodeURIComponent(run.id)}?tab=artifacts&path=${encodeURIComponent(`${step.output}/output`)}`}
        >
          Step outputs: {step.output}
        </Link>
        {pending && run.state === "running" && (
          <button className="btn sm" type="button" disabled={busy} onClick={onCancel}>
            Cancel command
          </button>
        )}
      </div>
      {step.state === "succeeded" && (
        <CandidateExport
          run={run}
          step={step}
          disabled={busy}
          statusUnavailable={captureStatusUnavailable}
        />
      )}
    </article>
  );
}
