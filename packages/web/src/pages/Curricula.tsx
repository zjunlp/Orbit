import type {
  CurriculumEvidence,
  CurriculumEvidenceInput,
  CurriculumInput,
  CurriculumNext,
  CurriculumOptions,
  CurriculumPlan,
  CurriculumView,
  GatePolicy,
  GateRecordSummary,
  GateReportRef,
  Run,
} from "@zjunlp/orbit/contracts";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { CopyButton, Empty, Link } from "../components/ui.tsx";
import { api } from "../lib/api.ts";
import { beginCompletionFocus, type CompletionFocus } from "../lib/completion-focus.ts";
import { curriculumApi } from "../lib/curriculum-api.ts";
import { jobPath, shellQuote } from "../lib/format.ts";
import { setQuery, useLocation } from "../lib/router.ts";
import { useAsync } from "../lib/use.ts";
import {
  activeEvidenceDraft,
  clearEvidenceDraft,
  type EvidenceDraft,
  type EvidenceDraftCache,
  type EvidenceRound,
  evidenceDraftScope,
  loadEvidenceDraft,
  rememberActiveEvidenceDraft,
  saveEvidenceDraft,
} from "./curriculum-evidence-draft.ts";
import "./curricula.css";

const refKey = (r: GateReportRef) => `${r.job}@${r.revision}:${r.method}`;
const fmt = (n: number | null | undefined) =>
  n == null ? "—" : Number(n.toPrecision(5)).toString();
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
type ReportOption = CurriculumOptions["reports"][number];
const draftPrefix = "orbit.curriculum-draft.v1:";
function nextDraftId(prefix: string, used: string[]) {
  let number = used.length + 1;
  while (used.includes(`${prefix}-${number}`)) number++;
  return `${prefix}-${number}`;
}
export function clearSubmittedCurriculumDraft(
  submitted: Record<string, unknown>,
  storage: Pick<Storage, "getItem" | "removeItem">,
): boolean {
  const entries = Object.entries(submitted);
  if (
    !entries.every(([key, value]) => storage.getItem(draftPrefix + key) === JSON.stringify(value))
  )
    return false;
  for (const [key] of entries) storage.removeItem(draftPrefix + key);
  return true;
}
export function curriculumNextCommand(
  plan: string,
  chain?: Pick<CurriculumNext, "order" | "replicate">,
) {
  return shellQuote([
    "orbit",
    "bench",
    "curriculum",
    "next",
    plan,
    ...(chain ? ["--order", chain.order, "--replicate", String(chain.replicate)] : []),
    "--json",
  ]);
}

type PolicyPreview = Pick<GatePolicy, "gate" | "guard" | "final"> &
  Partial<Pick<GatePolicy, "metric" | "alpha" | "min_paired_tasks" | "min_coverage">>;
function parsedPolicy(text: string): PolicyPreview | null {
  try {
    const value = JSON.parse(text) as Partial<GatePolicy>;
    const dataset = (item: GatePolicy["gate"] | undefined) =>
      typeof item?.benchmark === "string" &&
      typeof item.tasks?.file === "string" &&
      typeof item.tasks.sha256 === "string" &&
      (item.metric === undefined || typeof item.metric === "string");
    if (
      !value ||
      typeof value !== "object" ||
      !value.gate ||
      !dataset(value.gate) ||
      (value.guard !== undefined && (!Array.isArray(value.guard) || !value.guard.every(dataset))) ||
      (value.final !== undefined && !Array.isArray(value.final))
    )
      return null;
    if (
      [value.alpha, value.min_paired_tasks, value.min_coverage].some(
        (number) =>
          number !== undefined && (typeof number !== "number" || !Number.isFinite(number)),
      )
    )
      return null;
    if (value.metric !== undefined && typeof value.metric !== "string") return null;
    return { ...value, gate: value.gate, guard: value.guard ?? [], final: value.final ?? [] };
  } catch {
    return null;
  }
}

function Command({ text }: { text: string }) {
  return (
    <div className="curriculum-command">
      <pre>
        <code>{text}</code>
      </pre>
      <CopyButton text={text} label="Copy command" />
    </div>
  );
}
function draftShape(value: unknown, example: unknown): boolean {
  if (Array.isArray(example))
    return (
      Array.isArray(value) &&
      value.length > 0 &&
      value.length <= 100 &&
      value.every((v) => draftShape(v, example[0]))
    );
  if (example && typeof example === "object")
    return Boolean(
      value &&
        typeof value === "object" &&
        Object.entries(example).every(([k, v]) => draftShape(Reflect.get(value as object, k), v)),
    );
  return typeof value === typeof example && (typeof value !== "number" || Number.isFinite(value));
}
function useDraft<T>(key: string, initial: T) {
  const [value, setValue] = useState<T>(() => {
    try {
      const saved: unknown = JSON.parse(sessionStorage.getItem(draftPrefix + key) ?? "null");
      return draftShape(saved, initial) ? (saved as T) : initial;
    } catch {
      return initial;
    }
  });
  useEffect(() => {
    try {
      sessionStorage.setItem(draftPrefix + key, JSON.stringify(value));
    } catch {
      /* Storage can be unavailable in private browser sessions. */
    }
  }, [key, value]);
  return [value, setValue] as const;
}

export function Curricula() {
  const { query } = useLocation();
  const selected = query.get("curriculum");
  const [creating, setCreating] = useState(false);
  const heading = useRef<HTMLDivElement>(null);
  const plans = useAsync(() => curriculumApi.list(), []);
  const options = useAsync(() => curriculumApi.options(), []);
  const view = useAsync(
    (signal) => (selected ? curriculumApi.show(selected, signal) : Promise.resolve(null)),
    [selected],
    { resetKey: selected ?? "" },
  );
  const choose = (id: string) => {
    setQuery({ curriculum: id });
    setCreating(false);
  };
  return (
    <div className="curricula col">
      <div className="curriculum-heading" ref={heading} tabIndex={-1}>
        <div>
          <h1>Benchmark order</h1>
          <p className="muted">
            Compare A → B with B → A while the Agent carries its accepted changes into the next
            environment.
          </p>
        </div>
        <div className="row">
          <button
            type="button"
            className="btn"
            onClick={() => {
              plans.reload();
              options.reload();
              view.reload();
            }}
          >
            Refresh evidence
          </button>
          <button type="button" className="btn primary" onClick={() => setCreating(!creating)}>
            {creating ? "Close editor" : "New comparison"}
          </button>
        </div>
      </div>
      {plans.loading && (
        <p className="curriculum-loading" role="status">
          {plans.data
            ? "Refreshing comparisons… Saved comparisons remain available."
            : "Loading comparisons…"}
        </p>
      )}
      {plans.error && !plans.loading && (
        <div className="curriculum-error curriculum-load-error" role="alert">
          <span>
            Could not {plans.data ? "refresh" : "load"} comparisons: {plans.error}
            {plans.data && " Showing the previously loaded list."}
          </span>
          <button type="button" className="btn" onClick={plans.reload}>
            Retry comparisons
          </button>
        </div>
      )}
      {options.error && !options.loading && (
        <div className="curriculum-error curriculum-load-error" role="alert">
          <span>
            Could not {options.data ? "refresh" : "load"} comparison inputs: {options.error}
            {options.data && " Showing the previously loaded inputs; your draft is preserved."}
          </span>
          <button type="button" className="btn" onClick={options.reload}>
            Retry comparison inputs
          </button>
        </div>
      )}
      {creating && options.loading && (
        <p className="curriculum-loading" role="status">
          {options.data
            ? "Refreshing comparison inputs… Your draft stays open."
            : "Loading comparison inputs… Fetching frozen evaluation reports and gate policies for setup."}
        </p>
      )}
      {creating && options.data && (
        <CurriculumEditor
          options={options.data}
          onStored={plans.reload}
          onSaved={(plan) => {
            plans.reload();
            choose(plan.id);
          }}
        />
      )}
      {plans.data?.length === 0 && !creating && !selected && (
        <Empty title="Choose the environments, then compare their order">
          <p>
            Start each order from the same instruction bundle. Freeze the same practice budget for
            each benchmark, and compare the resulting versions on common held-out tasks.
          </p>
          <ol className="curriculum-steps">
            <li>Register at least two benchmarks and prepare evolve / gate / final task splits.</li>
            <li>
              Run the same starting configuration on each evolve and gate split and on the common
              final split.
            </li>
            <li>
              Create a comparison here. Your Agent follows the plan and attaches its editor Runs and
              gate records.
            </li>
          </ol>
          <div className="row">
            <Link className="btn" href="/benchmarks">
              Choose benchmarks
            </Link>
            <Link className="btn" href="/bench/new">
              Create baseline evaluation
            </Link>
            <button type="button" className="btn primary" onClick={() => setCreating(true)}>
              Set up orders
            </button>
          </div>
          <details>
            <summary>Task split command</summary>
            <pre>
              orbit bench split BENCHMARK --evolve 0.5 --gate 0.25 --final 0.25 --seed 1 --out
              /path/to/new-split
            </pre>
            <p className="muted">
              Submit baseline evaluations with <code>--tasks-file</code> using these frozen files.
              Keep sufficient gate tasks for the chosen statistical policy.
            </p>
          </details>
        </Empty>
      )}
      {(Boolean(plans.data?.length) || selected) && (
        <div className="curriculum-layout">
          <aside className="curriculum-list">
            {(plans.data ?? []).map((plan) => (
              <button
                type="button"
                key={plan.id}
                className={`curriculum-plan ${selected === plan.id ? "selected" : ""}`}
                onClick={() => choose(plan.id)}
              >
                <strong>{plan.input.name}</strong>
                <span>
                  {plan.input.orders.length} orders · {plan.input.replicates} replicate
                  {plan.input.replicates === 1 ? "" : "s"}
                </span>
                <small>{plan.input.orders.map((o) => o.stages.join(" → ")).join(" / ")}</small>
              </button>
            ))}
          </aside>
          <div>
            {view.error && !view.loading && (
              <div className="curriculum-error curriculum-load-error" role="alert">
                <span>
                  Could not {view.data ? "refresh" : "load"} this comparison: {view.error}
                  {view.data && " Showing the previously loaded evidence."}
                </span>
                <button type="button" className="btn" onClick={view.reload}>
                  Retry this comparison
                </button>
              </div>
            )}
            {selected && view.loading && (
              <p className="curriculum-loading" role="status">
                {view.data ? "Refreshing comparison evidence…" : "Loading comparison…"}
              </p>
            )}
            {view.data ? (
              <CurriculumDetail
                key={view.data.plan.id}
                view={view.data}
                options={options.data}
                reload={view.reload}
                onNewComparison={() => {
                  setCreating(true);
                  heading.current?.scrollIntoView({ block: "start" });
                  heading.current?.focus({ preventScroll: true });
                }}
              />
            ) : (
              !selected &&
              Boolean(plans.data?.length) && (
                <Empty title="Select a frozen comparison">
                  <p>Each order keeps its own version continuation and stage evidence.</p>
                </Empty>
              )
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function ReportSelect({
  reports,
  value,
  onChange,
  label,
  required = true,
  disabled = false,
}: {
  reports: ReportOption[];
  value: string;
  onChange: (value: string) => void;
  label: string;
  required?: boolean;
  disabled?: boolean;
}) {
  const selected = reports.find((report) => refKey(report.ref) === value);
  return (
    <label className="curriculum-field">
      <span>{label}</span>
      <select
        aria-label={label}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        required={required}
        disabled={disabled}
      >
        <option value="">Select a saved report</option>
        {value && !selected && (
          <option value={value} disabled>
            {value} · not in current matching reports
          </option>
        )}
        {reports.map((r) => (
          <option key={refKey(r.ref)} value={refKey(r.ref)}>
            {r.registration} · {r.name} · {r.ref.method} · {r.metric} · r{r.ref.revision} ·{" "}
            {r.validTasks}/{r.tasks} valid tasks
          </option>
        ))}
      </select>
      {selected && (
        <small className="muted">
          Metric: <code>{selected.metric}</code>
        </small>
      )}
    </label>
  );
}

export function curriculumAdmissionReports(
  reports: ReportOption[],
  dataset: GatePolicy["gate"],
  policyMetric = "score",
) {
  return reports.filter(
    (report) =>
      report.partition === "gate" &&
      report.benchmark === dataset.benchmark &&
      report.taskFile === dataset.tasks.sha256 &&
      report.metric === (dataset.metric ?? policyMetric),
  );
}

type StageDraft = {
  id: string;
  registration: string;
  report: string;
  policy: string;
  admission: string[];
  rounds: number;
  tokens: number;
};
function admissionDatasets(text: string): GatePolicy["gate"][] {
  const policy = parsedPolicy(text);
  return policy ? [policy.gate, ...policy.guard] : [];
}
export function CurriculumEditor({
  options,
  onSaved,
  onStored,
}: {
  options: CurriculumOptions;
  onSaved: (plan: CurriculumPlan) => void;
  onStored?: () => void;
}) {
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const benchmarks = useAsync(() => api.benchmarks(), []);
  const [name, setName] = useDraft("name", "Benchmark order comparison");
  const [initial, setInitial] = useDraft("initial", "");
  const [stages, setStages] = useDraft<StageDraft[]>("stages", [
    {
      id: "a",
      registration: "",
      report: "",
      policy: "",
      admission: [""],
      rounds: 1,
      tokens: 200000,
    },
    {
      id: "b",
      registration: "",
      report: "",
      policy: "",
      admission: [""],
      rounds: 1,
      tokens: 200000,
    },
  ]);
  const [orders, setOrders] = useDraft("orders", [
    { key: "order-a", id: "a-then-b", stages: ["a", "b"] },
    { key: "order-b", id: "b-then-a", stages: ["b", "a"] },
  ]);
  const [replicates, setReplicates] = useDraft("replicates", 1);
  const [finalRefs, setFinalRefs] = useDraft("finals", [{ id: "final-1", ref: "" }]);
  const [finalTokens, setFinalTokens] = useDraft("finalTokens", 200000);
  const [model, setModel] = useDraft("model", "");
  const [effort, setEffort] = useDraft("effort", "medium");
  const [editorTokens, setEditorTokens] = useDraft("editorTokens", 40000);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const base = options.reports.find((r) => refKey(r.ref) === initial);
  const compatible = options.reports.filter((r) => r.revision === base?.revision);
  const practiceReady = stages.filter((stage) => {
    const report = compatible.find((r) => refKey(r.ref) === stage.report);
    const policy = parsedPolicy(stage.policy);
    return (
      report?.partition === "evolve" &&
      report.registration === stage.registration &&
      policy?.gate.benchmark === report.benchmark &&
      !policy.final.length &&
      admissionDatasets(stage.policy).every((dataset, i) => {
        const candidates = curriculumAdmissionReports(compatible, dataset, policy.metric);
        return stage.admission[i]
          ? candidates.some((r) => refKey(r.ref) === stage.admission[i])
          : candidates.length === 1;
      })
    );
  }).length;
  const finalsReady = finalRefs.filter((item) =>
    compatible.some(
      (r) => r.partition === "final" && r.validTasks === r.tasks && refKey(r.ref) === item.ref,
    ),
  ).length;
  const uniqueOrders =
    new Set(orders.map((order) => order.stages.join("/"))).size === orders.length;
  const setup = [
    {
      id: "baseline",
      label: "Starting version",
      ready: Boolean(base),
      detail: base ? "Selected" : "Choose a report",
    },
    {
      id: "practice",
      label: "Practice",
      ready: practiceReady === stages.length,
      detail: `${practiceReady} / ${stages.length} configured`,
    },
    {
      id: "orders",
      label: "Orders",
      ready: uniqueOrders,
      detail: uniqueOrders ? `${orders.length} distinct orders` : "Duplicate orders",
    },
    {
      id: "finals",
      label: "Final tasks",
      ready: finalsReady === finalRefs.length,
      detail: `${finalsReady} / ${finalRefs.length} selected`,
    },
    {
      id: "editor",
      label: "Editor & budget",
      ready: Boolean(model.trim()),
      detail: model.trim() || "Choose a model",
    },
  ];
  const reservedTokens =
    (stages.reduce((sum, stage) => sum + stage.tokens, 0) + finalTokens) *
    orders.length *
    replicates;
  const update = (id: string, changes: Partial<StageDraft>) =>
    setStages((old) => old.map((s) => (s.id === id ? { ...s, ...changes } : s)));
  function reorder(order: number, position: number, delta: number) {
    setOrders((old) =>
      old.map((o, i) => {
        if (i !== order) return o;
        const ids = [...o.stages];
        const target = position + delta;
        if (target < 0 || target >= ids.length) return o;
        const from = ids[position],
          to = ids[target];
        if (from === undefined || to === undefined) return o;
        [ids[position], ids[target]] = [to, from];
        return { ...o, stages: ids };
      }),
    );
  }
  return (
    <form
      className="card curriculum-editor col"
      onSubmit={async (e) => {
        e.preventDefault();
        setError(null);
        setSaving(true);
        const submitted = {
          name,
          initial,
          stages,
          orders,
          replicates,
          finals: finalRefs,
          finalTokens,
          model,
          effort,
          editorTokens,
        };
        try {
          if (!base) throw new Error("Choose a starting report.");
          const find = (key: string) => {
            const report = options.reports.find((r) => refKey(r.ref) === key);
            if (!report) throw new Error("Choose a report for every stage and final dataset.");
            return report.ref;
          };
          const input: CurriculumInput = {
            name,
            initial: base.ref,
            stages: stages.map((s) => ({
              id: s.id,
              template: find(s.report),
              admission: admissionDatasets(s.policy).map((dataset, i) => {
                const candidates = curriculumAdmissionReports(
                  compatible,
                  dataset,
                  parsedPolicy(s.policy)?.metric,
                );
                const key =
                  s.admission[i] ||
                  (candidates.length === 1 && candidates[0] ? refKey(candidates[0].ref) : "");
                if (!candidates.some((report) => refKey(report.ref) === key))
                  throw new Error(
                    `Choose the ${dataset.benchmark} admission baseline for stage ${s.id} using metric ${dataset.metric ?? parsedPolicy(s.policy)?.metric ?? "score"}.`,
                  );
                return find(key);
              }),
              policy: JSON.parse(s.policy) as GatePolicy,
              rounds: s.rounds,
              tokens: s.tokens,
            })),
            orders: orders.map(({ id, stages }) => ({ id, stages })),
            replicates,
            finals: finalRefs.map(({ id, ref }) => ({ id, baseline: find(ref) })),
            finalTokens,
            editor: { model, effort, tokens: editorTokens },
          };
          const result = await curriculumApi.create(input);
          onStored?.();
          try {
            clearSubmittedCurriculumDraft(submitted, sessionStorage);
          } catch {
            /* Draft persistence is optional. */
          }
          if (mounted.current) onSaved(result);
        } catch (err) {
          if (mounted.current) setError(errorText(err));
        } finally {
          if (mounted.current) setSaving(false);
        }
      }}
    >
      <fieldset className="curriculum-editor-fields" disabled={saving}>
        <div>
          <h2>Freeze a fair order comparison</h2>
          <p className="muted">
            Each order uses every stage once. Stage budgets, starting bundle and final tasks stay
            identical. Freezing saves the plan; the host Agent executes it.
          </p>
        </div>
        <nav className="curriculum-setup-nav" aria-label="Comparison setup">
          {setup.map((step, index) => (
            <a key={step.id} href={`#curriculum-${step.id}`} className={step.ready ? "ready" : ""}>
              <span className="curriculum-step-number">{index + 1}</span>
              <span>
                <strong>{step.label}</strong>
                <small>{step.detail}</small>
              </span>
            </a>
          ))}
        </nav>
        <p className="muted curriculum-freeze-note">
          This tracks selected inputs. The daemon validates the full policy, evidence and conditions
          when you freeze.
        </p>
        <section className="curriculum-setup-section" id="curriculum-baseline">
          <div className="curriculum-section-title">
            <h3>1. Choose the shared starting version</h3>
          </div>
          <p className="muted">
            Every order starts from this exact instruction bundle. Reports below are filtered to the
            same revision.
          </p>
          <label className="curriculum-field">
            <span>Name</span>
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              required
              maxLength={160}
            />
          </label>
          <ReportSelect
            label="Common starting configuration"
            reports={options.reports.filter((r) => r.partition === "evolve")}
            value={initial}
            onChange={(value) => {
              setInitial(value);
              setStages((old) => old.map((s) => ({ ...s, report: "", admission: [""] })));
              setFinalRefs([{ id: "final-1", ref: "" }]);
            }}
          />
          {!options.reports.some((r) => r.partition === "evolve") && (
            <div className="curriculum-help">
              No evolve reports yet. <Link href="/bench/new">Create baseline evaluations</Link> with
              the frozen evolve task files, then reopen this editor. Existing evaluations without a
              frozen E1 split cannot be used as practice templates.
            </div>
          )}
        </section>
        <section className="curriculum-setup-section" id="curriculum-practice">
          <div className="curriculum-section-title">
            <h3>2. Set each benchmark's practice budget</h3>
            <button
              type="button"
              className="btn"
              disabled={stages.length >= 12}
              onClick={() => {
                const id = nextDraftId(
                  "stage",
                  stages.map((stage) => stage.id),
                );
                setStages([
                  ...stages,
                  {
                    id,
                    registration: "",
                    report: "",
                    policy: "",
                    admission: [""],
                    rounds: 1,
                    tokens: 200000,
                  },
                ]);
                setOrders(orders.map((o) => ({ ...o, stages: [...o.stages, id] })));
              }}
            >
              Add benchmark
            </button>
          </div>
          <p className="muted">
            Choose a saved evolve report and reuse an admission policy. Each benchmark keeps the
            same budget in every order.
          </p>
          {stages.map((stage) => {
            const policy = parsedPolicy(stage.policy);
            const savedPolicy = options.policies.find(
              (item) => JSON.stringify(item.policy) === JSON.stringify(policy),
            );
            return (
              <fieldset key={stage.id} className="curriculum-stage-editor">
                <legend>Stage {stage.id.toUpperCase()}</legend>
                {stages.length > 2 && (
                  <button
                    type="button"
                    className="btn ghost sm curriculum-remove"
                    aria-label={`Remove benchmark ${stage.id}`}
                    onClick={() => {
                      setStages(stages.filter((item) => item.id !== stage.id));
                      setOrders(
                        orders.map((order) => ({
                          ...order,
                          stages: order.stages.filter((id) => id !== stage.id),
                        })),
                      );
                    }}
                  >
                    Remove benchmark
                  </button>
                )}
                <div className="curriculum-fields">
                  <label className="curriculum-field">
                    <span>Registered benchmark</span>
                    <select
                      required
                      value={stage.registration}
                      onChange={(e) => {
                        const registration = e.target.value;
                        const report = compatible.find(
                          (r) => r.registration === registration && r.partition === "evolve",
                        );
                        const policy = options.policies.find(
                          (p) => p.policy.gate.benchmark === report?.benchmark,
                        );
                        update(stage.id, {
                          registration,
                          report: report ? refKey(report.ref) : "",
                          policy: policy ? JSON.stringify(policy.policy, null, 2) : "",
                          admission: [""],
                        });
                      }}
                    >
                      <option value="">Choose benchmark</option>
                      {benchmarks.data?.map((b) => (
                        <option key={b.name} value={b.name}>
                          {b.labels?.identity?.name ?? b.name} ({b.name})
                        </option>
                      ))}
                    </select>
                  </label>
                  <ReportSelect
                    label="Practice template at the starting version"
                    reports={compatible.filter(
                      (r) => r.registration === stage.registration && r.partition === "evolve",
                    )}
                    value={stage.report}
                    onChange={(report) => update(stage.id, { report })}
                  />
                </div>
                <div className="curriculum-fields">
                  <label className="curriculum-field">
                    <span>Rounds per visit</span>
                    <input
                      type="number"
                      min={1}
                      max={100}
                      required
                      value={stage.rounds}
                      onChange={(e) => update(stage.id, { rounds: Number(e.target.value) })}
                    />
                  </label>
                  <label className="curriculum-field">
                    <span>Total token budget per visit</span>
                    <input
                      type="number"
                      min={1}
                      required
                      value={stage.tokens}
                      onChange={(e) => update(stage.id, { tokens: Number(e.target.value) })}
                    />
                  </label>
                </div>
                <label className="curriculum-field">
                  <span>Reuse a saved admission policy</span>
                  <select
                    value={savedPolicy?.id ?? ""}
                    onChange={(e) => {
                      const policy = options.policies.find((p) => p.id === e.target.value);
                      if (policy)
                        update(stage.id, {
                          policy: JSON.stringify(policy.policy, null, 2),
                          admission: [""],
                        });
                    }}
                  >
                    <option value="">
                      {policy ? "Custom admission policy" : "Choose a saved policy"}
                    </option>
                    {options.policies
                      .filter(
                        (p) =>
                          p.policy.gate.benchmark ===
                          options.reports.find((r) => refKey(r.ref) === stage.report)?.benchmark,
                      )
                      .map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.policy.gate.benchmark} · {p.id}
                        </option>
                      ))}
                  </select>
                </label>
                {policy && (
                  <div className="curriculum-policy-summary">
                    <strong>
                      {policy.gate.benchmark} · {policy.gate.metric ?? policy.metric ?? "score"}
                    </strong>
                    <span>
                      Paired task minimum: {policy.min_paired_tasks ?? "policy default"} · coverage:{" "}
                      {policy.min_coverage === undefined
                        ? "policy default"
                        : `${Math.round(policy.min_coverage * 100)}%`}{" "}
                      · α {policy.alpha ?? "policy default"}
                    </span>
                    <span>
                      {policy.guard.length
                        ? `${policy.guard.length} guard dataset${policy.guard.length === 1 ? "" : "s"}`
                        : "No guard datasets"}{" "}
                      · bundle changes only
                    </span>
                  </div>
                )}
                <details open={!stage.policy}>
                  <summary>
                    {stage.policy ? "Inspect frozen policy JSON" : "Add the stage admission policy"}
                  </summary>
                  <p className="muted">
                    Use the benchmark's gate partition and optional guards from the declared
                    environments. Final tasks remain separate.
                  </p>
                  <textarea
                    aria-label={`Stage ${stage.id} admission policy JSON`}
                    rows={7}
                    value={stage.policy}
                    onChange={(e) => update(stage.id, { policy: e.target.value })}
                    placeholder={
                      '{"version":1,"gate":{"benchmark":"identity","tasks":{"file":"gate.txt","sha256":"..."}}}'
                    }
                    required
                  />
                </details>
                {admissionDatasets(stage.policy).map((dataset, i) => {
                  const candidates = curriculumAdmissionReports(
                    compatible,
                    dataset,
                    policy?.metric,
                  );
                  const value =
                    stage.admission[i] ||
                    (candidates.length === 1 && candidates[0] ? refKey(candidates[0].ref) : "");
                  return (
                    <div key={`${dataset.benchmark}/${dataset.tasks.sha256}`}>
                      <ReportSelect
                        label={`${i ? "Guard" : "Admission"} baseline · ${dataset.benchmark}`}
                        reports={candidates}
                        value={value}
                        onChange={(ref) => {
                          const admission = [...stage.admission];
                          admission[i] = ref;
                          update(stage.id, { admission });
                        }}
                      />
                      <p className="muted">
                        Required metric: <code>{dataset.metric ?? policy?.metric ?? "score"}</code>.
                        {!candidates.length &&
                          " Run the common starting configuration on this frozen gate partition using that metric before saving the comparison."}
                      </p>
                    </div>
                  );
                })}
              </fieldset>
            );
          })}
        </section>
        <section className="curriculum-setup-section" id="curriculum-orders">
          <div className="curriculum-section-title">
            <h3>3. Arrange the orders</h3>
            <button
              type="button"
              className="btn"
              disabled={orders.length >= 12}
              onClick={() => {
                const id = nextDraftId(
                  "order",
                  orders.flatMap((order) => [order.id, order.key]),
                );
                setOrders([
                  ...orders,
                  {
                    key: id,
                    id,
                    stages: [...(orders[0]?.stages ?? [])].reverse(),
                  },
                ]);
              }}
            >
              Add reversed copy
            </button>
          </div>
          <p className="muted">
            Move benchmarks earlier or later. Each order must visit every benchmark once.
          </p>
          <div className="curriculum-orders">
            {orders.map((order, i) => (
              <div key={order.key} className="curriculum-order">
                <label className="curriculum-field">
                  <span>Order name</span>
                  <input
                    required
                    pattern="[a-z0-9][a-z0-9-]{0,63}"
                    value={order.id}
                    onChange={(e) =>
                      setOrders(orders.map((o, j) => (j === i ? { ...o, id: e.target.value } : o)))
                    }
                  />
                </label>
                <ol>
                  {order.stages.map((id, position) => (
                    <li key={id}>
                      <span>
                        {position + 1}.{" "}
                        {stages.find((s) => s.id === id)?.registration ||
                          `Stage ${id.toUpperCase()}`}
                      </span>
                      <div>
                        <button
                          type="button"
                          className="btn"
                          aria-label={`Move stage ${id} earlier in ${order.id}`}
                          disabled={position === 0}
                          onClick={() => reorder(i, position, -1)}
                        >
                          ↑
                        </button>
                        <button
                          type="button"
                          className="btn"
                          aria-label={`Move stage ${id} later in ${order.id}`}
                          disabled={position === order.stages.length - 1}
                          onClick={() => reorder(i, position, 1)}
                        >
                          ↓
                        </button>
                      </div>
                    </li>
                  ))}
                </ol>
                {orders.length > 2 && (
                  <button
                    type="button"
                    className="btn ghost sm curriculum-remove"
                    aria-label={`Remove order ${order.id}`}
                    onClick={() => setOrders(orders.filter((item) => item.key !== order.key))}
                  >
                    Remove order
                  </button>
                )}
              </div>
            ))}
          </div>
          {!uniqueOrders && (
            <p className="curriculum-error">
              Two orders have the same sequence. Reorder a benchmark before freezing.
            </p>
          )}
          <div className="curriculum-fields">
            <label className="curriculum-field">
              <span>Replicates per order</span>
              <input
                type="number"
                min={1}
                max={20}
                required
                value={replicates}
                onChange={(e) => setReplicates(Number(e.target.value))}
              />
            </label>
            <label className="curriculum-field">
              <span>Final token reserve per replicate</span>
              <input
                type="number"
                min={1}
                required
                value={finalTokens}
                onChange={(e) => setFinalTokens(Number(e.target.value))}
              />
            </label>
          </div>
        </section>
        <section className="curriculum-setup-section" id="curriculum-finals">
          <div className="curriculum-section-title">
            <h3>4. Choose common final evaluations</h3>
            <button
              type="button"
              className="btn"
              disabled={finalRefs.length >= 12}
              onClick={() =>
                setFinalRefs([
                  ...finalRefs,
                  {
                    id: nextDraftId(
                      "final",
                      finalRefs.map((item) => item.id),
                    ),
                    ref: "",
                  },
                ])
              }
            >
              Add final dataset
            </button>
          </div>
          <p className="muted">
            Final tasks stay out of the editor and run only after every order finishes practice.
            Every baseline task and seed must have a valid evaluation before freezing. These
            baseline scores may already be visible to the operator.
          </p>
          {finalRefs.map((item, i) => (
            <div key={item.id} className="curriculum-final-editor">
              <ReportSelect
                label={`Held-out baseline ${i + 1}`}
                reports={compatible.filter(
                  (r) => r.partition === "final" && r.validTasks === r.tasks,
                )}
                value={item.ref}
                onChange={(value) =>
                  setFinalRefs(finalRefs.map((r, j) => (i === j ? { ...r, ref: value } : r)))
                }
              />
              {finalRefs.length > 1 && (
                <button
                  type="button"
                  className="btn ghost sm"
                  aria-label={`Remove final dataset ${i + 1}`}
                  onClick={() => setFinalRefs(finalRefs.filter((ref) => ref.id !== item.id))}
                >
                  Remove dataset
                </button>
              )}
            </div>
          ))}
        </section>
        <section className="curriculum-setup-section" id="curriculum-editor">
          <h3>5. Use the same editor for every order</h3>
          <div className="curriculum-fields">
            <label className="curriculum-field">
              <span>Editor model</span>
              <input
                required
                value={model}
                onChange={(e) => setModel(e.target.value)}
                placeholder="Exact model used by the isolated editor"
              />
            </label>
            <label className="curriculum-field">
              <span>Reasoning effort</span>
              <select value={effort} onChange={(e) => setEffort(e.target.value)}>
                {["minimal", "low", "medium", "high", "xhigh"].map((v) => (
                  <option key={v}>{v}</option>
                ))}
              </select>
            </label>
            <label className="curriculum-field">
              <span>Editor token reservation per round</span>
              <input
                type="number"
                required
                min={1}
                value={editorTokens}
                onChange={(e) => setEditorTokens(Number(e.target.value))}
              />
            </label>
          </div>
        </section>
        <div className="curriculum-freeze-summary">
          <div>
            <span className="muted">Maximum reserved tokens</span>
            <strong>{reservedTokens.toLocaleString()}</strong>
            <small>
              {orders.length} orders × {replicates} replicates · {stages.length} practice benchmarks
            </small>
          </div>
          <p className="muted">
            Includes each stage's total budget and the final reserve. Editor usage belongs within
            the stage budget. Historical baselines are separate; the host checks reservations before
            each Run.
          </p>
        </div>
        {error && (
          <div className="curriculum-error" role="alert">
            {error}
          </div>
        )}
        <button type="submit" className="btn primary" disabled={saving || !base}>
          {saving ? "Freezing…" : "Freeze comparison"}
        </button>
        <p className="muted curriculum-freeze-note">
          Saving validates and freezes the selected evidence and conditions. It does not start any
          Agent or evaluation.
        </p>
      </fieldset>
    </form>
  );
}

export function correctionInputs(
  plan: CurriculumPlan,
  chain: CurriculumNext,
  row: Pick<CurriculumEvidence, "input">,
): CurriculumNext {
  const stageIndex = row.input.kind === "stage" ? row.input.stage : null;
  const stageId =
    stageIndex === null
      ? null
      : plan.input.orders.find((order) => order.id === chain.order)?.stages[stageIndex];
  const stage = plan.input.stages.find((item) => item.id === stageId);
  return {
    ...chain,
    status: row.input.kind === "stage" ? "stage" : "final",
    stage: stageIndex,
    template: plan.stages.find((item) => item.id === stageId)?.evidence ?? null,
    benchmark: stage?.policy.gate.benchmark ?? null,
    policy: stage?.policy ?? null,
    rounds: stage?.rounds ?? 0,
    tokens: stage?.tokens ?? plan.input.finalTokens,
  };
}

function hasWarmEvidence(row: CurriculumEvidence): boolean {
  return row.runs.some((run) => Boolean(run.spec.warm));
}

function completeEvidence(row: CurriculumEvidence): boolean {
  return row.complete && !hasWarmEvidence(row);
}

function incompleteFinalBaseline(view: CurriculumView): boolean {
  return view.comparison.some((cell) => (cell.baseline?.tasks ?? 0) < cell.plannedTasks);
}
function incompleteFinalEvaluation(view: CurriculumView, row: CurriculumEvidence): boolean {
  return (
    row.input.kind === "final" &&
    view.comparison.some(
      (cell) => cell.evidence === row.id && (cell.result?.tasks ?? 0) < cell.plannedTasks,
    )
  );
}

export function remainingCurriculumFinals(view: CurriculumView, chain: CurriculumNext) {
  return view.plan.input.finals.filter(
    (final) =>
      !view.evidence.some(
        (row) =>
          row.input.kind === "final" &&
          row.input.order === chain.order &&
          row.input.replicate === chain.replicate &&
          row.input.dataset === final.id,
      ),
  );
}

export function curriculumFinalReports(
  view: CurriculumView,
  chain: CurriculumNext,
  options: CurriculumOptions,
  dataset: string,
) {
  const frozen = view.plan.finals.find((final) => final.id === dataset);
  const cell = view.comparison.find(
    (cell) =>
      cell.order === chain.order && cell.replicate === chain.replicate && cell.dataset === dataset,
  );
  return options.reports.filter(
    (report) =>
      report.partition === "final" &&
      report.revision === chain.parent.revision &&
      report.benchmark === cell?.benchmark &&
      report.taskFile === frozen?.evidence.job.taskFile?.sha256 &&
      report.metric === frozen?.evidence.report.metric,
  );
}

export function curriculumTrainingReports(
  chain: CurriculumNext,
  options: CurriculumOptions,
  parent: string | null,
) {
  return options.reports.filter(
    (report) =>
      report.partition === "evolve" &&
      report.benchmark === chain.benchmark &&
      report.revision === parent &&
      report.taskFile === chain.template?.job.taskFile?.sha256 &&
      report.metric === chain.template?.report.metric,
  );
}

function NextAction({
  view,
  chain,
  onNewComparison,
}: {
  view: CurriculumView;
  chain: CurriculumNext;
  onNewComparison?: () => void;
}) {
  const plan = view.plan;
  const rows = view.evidence.filter(
    (row) => row.input.order === chain.order && row.input.replicate === chain.replicate,
  );
  const warmEvidence = rows.some(hasWarmEvidence);
  const budgetExceeded = (chain.budgetBlockers ?? []).length > 0;
  const invalidBaseline = incompleteFinalBaseline(view);
  const invalidFinal = rows.some((row) => incompleteFinalEvaluation(view, row));
  const incomplete = invalidBaseline || invalidFinal || rows.some((row) => !completeEvidence(row));
  const waiting = chain.status === "blocked" && !incomplete && !budgetExceeded;
  const stageId = plan.input.orders.find((order) => order.id === chain.order)?.stages[
    chain.stage ?? -1
  ];
  const stage = plan.stages.find((item) => item.id === stageId);
  const finals = plan.finals.filter(
    (item) =>
      !rows.some(
        (row) =>
          row.input.kind === "final" && row.input.dataset === item.id && completeEvidence(row),
      ),
  );
  return (
    <div className={`curriculum-next-action ${waiting ? "waiting" : chain.status}`}>
      <span className="curriculum-eyebrow">Next action</span>
      <h4>
        {budgetExceeded
          ? "Budget exceeded"
          : warmEvidence || invalidBaseline
            ? "Start a new comparison"
            : invalidFinal
              ? "Complete the final evaluations"
              : chain.status === "stage"
                ? `Practice on ${chain.template?.job.spec.benchmark ?? chain.benchmark}`
                : chain.status === "final"
                  ? "Evaluate the accepted endpoint"
                  : chain.status === "done"
                    ? "Review the common final results"
                    : waiting
                      ? "Wait for the remaining practice stages"
                      : "Complete the missing evidence"}
      </h4>
      <p>
        {budgetExceeded
          ? "The recorded charges exceed this comparison's frozen budget. Reattaching the same evidence or running more evaluations does not remove earlier costs. Start a new comparison and review its limits; this plan and its evidence remain archived."
          : invalidBaseline
            ? "The frozen final baseline lacks valid evaluations for every planned task and seed. Create a new comparison with a complete baseline. The original plan and evidence remain archived."
            : warmEvidence
              ? "Historical warm records remain archived, but their total usage and editor isolation cannot be established. Review the blocking reasons below and create a new comparison with isolated editor evidence. A correction cannot replace these retained Runs."
              : invalidFinal
                ? "Attach a corrected or replacement final report with the same endpoint and frozen conditions. All earlier attempts and costs remain recorded; valid final results cannot be replaced."
                : chain.status === "stage"
                  ? `${chain.rounds} round${chain.rounds === 1 ? "" : "s"} · ${chain.tokens.toLocaleString()} token budget. Give the command below to the host Agent to retrieve this chain's frozen inputs.`
                  : chain.status === "final"
                    ? `${finals.length} final dataset${finals.length === 1 ? "" : "s"} remaining. Use the saved endpoint and the exact final conditions; do not feed final scores back into editing.`
                    : chain.status === "done"
                      ? "All required evidence has been attached. Inspect the matrix for measurement coverage and shared baseline reuse."
                      : waiting
                        ? "Every order and replicate must finish practice before any final evaluation starts. Continue a chain marked ready above or below."
                        : "Wait for pending jobs or usage records, then attach a correction below. Earlier rounds and their costs remain recorded."}
      </p>
      {budgetExceeded && onNewComparison && (
        <button type="button" className="btn primary" onClick={onNewComparison}>
          New comparison
        </button>
      )}
      {chain.status !== "done" && (
        <>
          <Command text={curriculumNextCommand(plan.id, chain)} />
          <small className="muted">
            Reads the frozen plan and current state; starts no Runs. Pass evolve-only exports to the
            isolated editor.
          </small>
        </>
      )}
      {chain.status === "stage" && stage && (
        <div className="curriculum-source-links">
          <span className="muted">Frozen source reports</span>
          <Link href={`${jobPath(stage.evidence.job.id)}?report=${stage.evidence.report.revision}`}>
            Practice · {stage.evidence.method} · r{stage.evidence.report.revision}
          </Link>
          {stage.admission.map(({ set, evidence }) => (
            <Link key={set} href={`${jobPath(evidence.job.id)}?report=${evidence.report.revision}`}>
              {set === "gate" ? "Admission" : "Guard"} · {evidence.job.spec.benchmark} · r
              {evidence.report.revision}
            </Link>
          ))}
        </div>
      )}
      {chain.status === "final" && (
        <div className="curriculum-source-links">
          {finals.map((item) => (
            <Link
              key={item.id}
              href={`${jobPath(item.evidence.job.id)}?report=${item.evidence.report.revision}`}
            >
              Final template · {item.evidence.job.spec.benchmark} · r{item.evidence.report.revision}
            </Link>
          ))}
        </div>
      )}
      {(chain.status === "stage" || chain.status === "final") && (
        <details>
          <summary>Execution checklist</summary>
          <ol className="curriculum-steps">
            {chain.instructions.map((instruction) => (
              <li key={instruction}>{instruction}</li>
            ))}
          </ol>
        </details>
      )}
    </div>
  );
}

function BudgetBlockers({ chain, rows }: { chain: CurriculumNext; rows: CurriculumEvidence[] }) {
  const blockers = chain.budgetBlockers ?? [];
  if (!blockers.length) return null;
  return (
    <section className="curriculum-budget" aria-label="Exceeded frozen budgets">
      {blockers.map((blocker) => {
        const evidence = rows.filter((row) => blocker.evidence.includes(row.id));
        const partial = evidence.some((row) => row.unknownRuns.length || row.pendingJobs.length);
        return (
          <div key={`${blocker.kind}:${blocker.stage}`}>
            <strong>
              {blocker.kind === "final"
                ? "Final reserve · all final datasets"
                : `Stage ${(blocker.stage ?? 0) + 1} · ${blocker.stageId}`}
            </strong>
            <dl>
              <div>
                <dt>{partial ? "Known charges" : "Charged"}</dt>
                <dd>{blocker.charged.toLocaleString()} tokens</dd>
              </div>
              <div>
                <dt>Frozen limit</dt>
                <dd>{blocker.limit.toLocaleString()} tokens</dd>
              </div>
              <div>
                <dt>{partial ? "At least over" : "Over by"}</dt>
                <dd>{blocker.excess.toLocaleString()} tokens</dd>
              </div>
            </dl>
            {partial && (
              <p>
                Some usage or jobs are still unresolved. These known charges already exceed the
                limit; total usage is not yet established.
              </p>
            )}
          </div>
        );
      })}
    </section>
  );
}

const finalStatus = {
  not_run: { label: "Final not run", detail: "No final report attached" },
  unchanged: { label: "Baseline reused", detail: "Same starting version; no new sample or Δ" },
  measured: { label: "Measured", detail: "Complete paired task evidence" },
  incomplete: { label: "Incomplete evidence", detail: "Usage, budget or paired tasks need review" },
} as const;

export function CurriculumDetail({
  view,
  options,
  reload,
  onNewComparison,
}: {
  view: CurriculumView;
  options?: CurriculumOptions;
  reload: () => void;
  onNewComparison?: () => void;
}) {
  const plan = view.plan;
  const [recording, setRecording] = useState(() => activeEvidenceDraft(plan.id));
  const [notice, setNotice] = useState("");
  const chainHeadings = useRef(new Map<string, HTMLHeadingElement>());
  const matrix = useRef<HTMLElement>(null);
  const [matrixOverflow, setMatrixOverflow] = useState(false);
  const matrixHint = useId();
  useEffect(() => {
    const element = matrix.current;
    if (!element) return;
    const measure = () => setMatrixOverflow(element.scrollWidth > element.clientWidth + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    if (element.firstElementChild) observer.observe(element.firstElementChild);
    return () => observer.disconnect();
  }, []);
  const recorded = (scope: string, chain: CurriculumNext, focus: CompletionFocus) => {
    focus.finish(chainHeadings.current.get(`${chain.order}/${chain.replicate}`) ?? null);
    setNotice(
      `Evidence recorded for ${chain.order}, replicate ${chain.replicate}. Review the updated chain status.`,
    );
    setRecording((current) => (current === scope ? null : current));
  };
  const drafts = useRef<EvidenceDraftCache>(new Map());
  const recordable = view.next.flatMap((chain) => {
    const rows = view.evidence.filter(
      (row) => row.input.order === chain.order && row.input.replicate === chain.replicate,
    );
    if (rows.some(hasWarmEvidence) || incompleteFinalBaseline(view)) return [];
    return [
      ...(chain.status === "stage" || chain.status === "final"
        ? [evidenceDraftScope(plan.id, chain)]
        : []),
      ...rows
        .filter((row) => !row.complete || incompleteFinalEvaluation(view, row))
        .map((row) => evidenceDraftScope(plan.id, correctionInputs(plan, chain, row), row)),
    ];
  });
  const availableRecording = recording !== null && recordable.includes(recording);
  useEffect(() => {
    if (recording !== null && !availableRecording) setRecording(null);
    rememberActiveEvidenceDraft(plan.id, availableRecording ? recording : null);
  }, [plan.id, recording, availableRecording]);
  const completedStages = view.evidence.filter(
    (row) => row.input.kind === "stage" && completeEvidence(row),
  ).length;
  const plannedStages = plan.input.orders.length * plan.input.replicates * plan.input.stages.length;
  const completedFinals = view.comparison.filter(
    (cell) => cell.status === "measured" || cell.status === "unchanged",
  ).length;
  return (
    <div className="col curriculum-detail">
      <div>
        <h2>{plan.input.name}</h2>
        <p className="muted">
          Frozen {new Date(plan.createdAt).toLocaleString()} · initial{" "}
          <code>{plan.initial.revision}</code>
        </p>
      </div>
      <section className="curriculum-overview" aria-label="Comparison progress">
        <div>
          <span>Orders × replicates</span>
          <strong>
            {plan.input.orders.length} × {plan.input.replicates}
          </strong>
        </div>
        <div>
          <span>Practice evidence complete</span>
          <strong>
            {completedStages} / {plannedStages}
          </strong>
        </div>
        <div>
          <span>Final evidence complete</span>
          <strong>
            {completedFinals} / {view.comparison.length}
          </strong>
        </div>
      </section>
      <p className="curriculum-completion" role="status" aria-live="polite">
        {notice}
      </p>
      <details className="curriculum-limits">
        <summary>Agent handoff and version continuation</summary>
        <p>
          The host Agent follows the plan. Only accepted changes continue into the next benchmark. A
          stage with rejected changes still records an attempt; missing editor or lineage evidence
          cannot mark it complete.
        </p>
        <Command text={curriculumNextCommand(plan.id)} />
      </details>
      {view.next.map((chain) => {
        const rows = view.evidence.filter(
          (row) => row.input.order === chain.order && row.input.replicate === chain.replicate,
        );
        const warmEvidence = rows.some(hasWarmEvidence);
        const budgetExceeded = (chain.budgetBlockers ?? []).length > 0;
        const invalidBaseline = incompleteFinalBaseline(view);
        const invalidFinal = rows.some((row) => incompleteFinalEvaluation(view, row));
        const complete = rows.filter(
          (row) => row.input.kind === "stage" && completeEvidence(row),
        ).length;
        const waiting =
          chain.status === "blocked" &&
          !invalidBaseline &&
          !invalidFinal &&
          !budgetExceeded &&
          rows.every(completeEvidence);
        return (
          <section
            className="card curriculum-chain"
            key={`${chain.order}/${chain.replicate}`}
            aria-label={`${chain.order}, replicate ${chain.replicate}`}
          >
            <div className="curriculum-section-title">
              <h3
                tabIndex={-1}
                ref={(element) => {
                  const key = `${chain.order}/${chain.replicate}`;
                  if (element) chainHeadings.current.set(key, element);
                  else chainHeadings.current.delete(key);
                }}
              >
                {chain.order} · replicate {chain.replicate}
              </h3>
              <span className={`curriculum-status ${waiting ? "waiting" : chain.status}`}>
                {budgetExceeded
                  ? "Budget exceeded"
                  : chain.status === "stage"
                    ? "Ready for next stage"
                    : chain.status === "final"
                      ? "Ready for finals"
                      : chain.status === "done"
                        ? "Evidence recorded"
                        : waiting
                          ? "Waiting for other orders"
                          : "Needs attention"}
              </span>
            </div>
            <div className="curriculum-chain-progress">
              <progress
                value={complete}
                max={plan.input.stages.length}
                aria-label={`${chain.order} replicate ${chain.replicate} completed practice stages`}
              />
              <span>
                {complete} / {plan.input.stages.length} practice stages complete
              </span>
            </div>
            <ol className="curriculum-timeline">
              {plan.input.orders
                .find((o) => o.id === chain.order)
                ?.stages.map((stageId, index) => {
                  const row = view.evidence.find(
                    (r) =>
                      r.input.kind === "stage" &&
                      r.input.order === chain.order &&
                      r.input.replicate === chain.replicate &&
                      r.input.stage === index,
                  );
                  const stage = plan.stages.find((s) => s.id === stageId);
                  const stageExceeded = (chain.budgetBlockers ?? []).some(
                    (blocker) => blocker.kind === "stage" && blocker.stage === index,
                  );
                  if (!stage) return null;
                  return (
                    <li
                      key={stageId}
                      className={
                        row
                          ? completeEvidence(row)
                            ? "completed"
                            : "incomplete"
                          : index === chain.stage
                            ? "current"
                            : ""
                      }
                    >
                      <strong>
                        {index + 1}. {stage.evidence.job.spec.benchmark}
                      </strong>
                      <span>
                        {row
                          ? hasWarmEvidence(row)
                            ? `Needs review · ${row.accepted} accepted · total usage unknown`
                            : `${stageExceeded ? "Budget exceeded" : row.complete ? "Complete" : "Incomplete"} · ${row.accepted} accepted · ${row.tokens.toLocaleString()} tokens`
                          : "Not run"}
                      </span>
                      {row && (
                        <>
                          <code>
                            {row.parent} → {row.endpoint}
                          </code>
                          <span>
                            {row.gates.map((g) => (
                              <Link
                                key={g.id}
                                href={`/configurations/gates/${encodeURIComponent(g.id)}`}
                              >
                                {g.verdict.decision} ↗{" "}
                              </Link>
                            ))}
                          </span>
                        </>
                      )}
                    </li>
                  );
                })}
            </ol>
            <p>
              Current version: <code>{chain.parent.revision}</code>
            </p>
            <BudgetBlockers chain={chain} rows={rows} />
            <NextAction view={view} chain={chain} onNewComparison={onNewComparison} />
            {chain.reasons.map((reason) => (
              <p key={reason} className={waiting ? "muted" : "curriculum-error"}>
                {reason}
              </p>
            ))}
            {view.evidence
              .filter(
                (r) =>
                  !warmEvidence &&
                  !invalidBaseline &&
                  (!r.complete || incompleteFinalEvaluation(view, r)) &&
                  r.input.order === chain.order &&
                  r.input.replicate === chain.replicate,
              )
              .map((row) => {
                const correction = correctionInputs(plan, chain, row);
                const scope = evidenceDraftScope(plan.id, correction, row);
                const overBudget = (chain.budgetBlockers ?? []).some((blocker) =>
                  blocker.evidence.includes(row.id),
                );
                return (
                  <div key={row.id}>
                    {(row.unknownRuns.length > 0 || row.pendingJobs.length > 0 || !overBudget) && (
                      <p className="muted">
                        {row.unknownRuns.length} Runs have unknown usage; {row.pendingJobs.length}{" "}
                        jobs are pending. A correction retains all previous rounds and charged
                        attempts.
                      </p>
                    )}
                    {overBudget && (
                      <p className="muted">
                        Update accounting evidence only after the underlying usage records have been
                        corrected or resolved. Earlier attempts remain charged and the frozen limit
                        cannot change. Submitting unchanged evidence will leave the budget exceeded.
                      </p>
                    )}
                    {incompleteFinalEvaluation(view, row) && (
                      <p className="muted">
                        Final evaluation coverage is incomplete. Cost accounting is{" "}
                        {row.complete ? "complete" : "incomplete"}; correcting the report does not
                        remove earlier costs.
                      </p>
                    )}
                    <button
                      type="button"
                      className="btn"
                      onClick={() => setRecording(recording === scope ? null : scope)}
                    >
                      {incompleteFinalEvaluation(view, row)
                        ? "Correct final evaluation"
                        : overBudget
                          ? "Update accounting evidence"
                          : "Correct incomplete evidence"}
                    </button>
                    {recording === scope && options && (
                      <EvidenceForm
                        key={scope}
                        scope={scope}
                        drafts={drafts.current}
                        view={view}
                        chain={correction}
                        options={options}
                        repair={row}
                        onStored={reload}
                        onSaved={(focus) => recorded(scope, chain, focus)}
                      />
                    )}
                  </div>
                );
              })}
            {(chain.status === "stage" || chain.status === "final") && options && (
              <>
                <button
                  type="button"
                  className="btn"
                  onClick={() =>
                    setRecording(
                      recording === evidenceDraftScope(plan.id, chain)
                        ? null
                        : evidenceDraftScope(plan.id, chain),
                    )
                  }
                >
                  Attach existing {chain.status === "stage" ? "stage" : "final"} evidence
                </button>
                {recording === evidenceDraftScope(plan.id, chain) && (
                  <EvidenceForm
                    key={evidenceDraftScope(plan.id, chain)}
                    scope={evidenceDraftScope(plan.id, chain)}
                    drafts={drafts.current}
                    view={view}
                    chain={chain}
                    options={options}
                    onStored={reload}
                    onSaved={(focus) => recorded(evidenceDraftScope(plan.id, chain), chain, focus)}
                  />
                )}
              </>
            )}
          </section>
        );
      })}
      <section className="card curriculum-comparison">
        <h3>Common final tasks</h3>
        <p className="muted">
          Native metrics and paired differences from the same starting configuration. Missing cells
          remain unmeasured.
        </p>
        {matrixOverflow && (
          <p className="curriculum-scroll-hint muted" id={matrixHint}>
            Scroll horizontally to compare scores. Order and dataset stay visible on narrow screens.
          </p>
        )}
        <section
          className="curriculum-table-wrap"
          ref={matrix}
          aria-label="Final evaluation comparison"
          tabIndex={matrixOverflow ? 0 : undefined}
          aria-describedby={matrixOverflow ? matrixHint : undefined}
        >
          <table>
            <thead>
              <tr>
                <th className="curriculum-row-identity" scope="col">
                  Order / replicate<small>Final dataset</small>
                </th>
                <th>Benchmark</th>
                <th>Status</th>
                <th>Starting score</th>
                <th>Endpoint score</th>
                <th>Δ (95% task interval)</th>
                <th>Paired tasks</th>
              </tr>
            </thead>
            <tbody>
              {view.comparison.map((cell) => (
                <tr key={`${cell.order}/${cell.replicate}/${cell.dataset}`}>
                  <th className="curriculum-row-identity" scope="row">
                    <span>
                      {cell.order} / {cell.replicate}
                    </span>
                    <small>
                      Dataset: <code>{cell.dataset}</code>
                    </small>
                  </th>
                  <td>
                    {cell.benchmark}
                    <small>{cell.metric}</small>
                  </td>
                  <td>
                    <span className={`curriculum-status ${cell.status}`}>
                      {finalStatus[cell.status].label}
                    </span>
                    <small>{finalStatus[cell.status].detail}</small>
                  </td>
                  <td>{fmt(cell.baseline?.mean)}</td>
                  <td>
                    {fmt(cell.result?.mean)}
                    {cell.status === "incomplete" && cell.result && <small>Provisional</small>}
                  </td>
                  <td>
                    {cell.status === "measured" ? fmt(cell.diff?.mean) : "—"}
                    {cell.status === "measured" && cell.diff?.ci && (
                      <small>[{cell.diff.ci.map(fmt).join(", ")}]</small>
                    )}
                  </td>
                  <td>
                    {cell.status === "unchanged"
                      ? "Shared baseline"
                      : `${cell.pairedTasks} / ${cell.plannedTasks}`}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      </section>
      <details className="curriculum-limits">
        <summary>What this comparison establishes</summary>
        {view.notes.map((note) => (
          <p key={note}>{note}</p>
        ))}
        {view.superseded.length > 0 && (
          <p>{view.superseded.length} previous evidence revision(s) retained in the API record.</p>
        )}
      </details>
    </div>
  );
}

type RoundContext = {
  parent: string | null;
  benchmark: string | null;
  policy: GatePolicy | null;
  editor: CurriculumPlan["input"]["editor"];
  training?: ReportOption;
  trainingJobs: string[];
};

export function curriculumGateIssues(record: GateRecordSummary, context: RoundContext): string[] {
  const issues: string[] = [];
  if (!context.parent) issues.push("Choose the preceding round's admission verdict first.");
  else if (record.verdict.inputs.parent !== context.parent)
    issues.push("The gate uses a different parent revision.");
  if (record.mode !== "promotion") issues.push("This is not a promotion gate.");
  if (
    record.policy.gate.benchmark !== context.benchmark ||
    record.policy.gate.tasks.sha256 !== context.policy?.gate.tasks.sha256
  )
    issues.push("The gate does not use this stage's benchmark and frozen admission tasks.");
  return issues;
}

export function curriculumEditorIssues(run: Run, context: RoundContext): string[] {
  const issues: string[] = [];
  if (run.spec.warm)
    issues.push("A reusable development environment cannot serve as the formal isolated editor.");
  if (run.state !== "succeeded" || run.cleanup !== "done")
    issues.push("The editor must have succeeded with cleanup confirmed.");
  if (!context.parent) issues.push("Choose the preceding round's admission verdict first.");
  else if (run.spec.tags["evolve-parent"] !== context.parent)
    issues.push("The editor uses a different parent revision.");
  if (
    run.spec.tags["editor-model"] !== context.editor.model ||
    run.spec.tags["editor-effort"] !== context.editor.effort
  )
    issues.push("The editor model or effort differs from the frozen plan.");
  if (!context.training) issues.push("Choose the evolve report used by this editor first.");
  else if (
    context.training.partition !== "evolve" ||
    context.training.benchmark !== context.benchmark ||
    context.training.revision !== context.parent
  )
    issues.push("The evolve report does not match this benchmark and parent revision.");
  if (context.training && !context.trainingJobs.includes(run.spec.tags["evolve-job"] ?? ""))
    issues.push("The editor names a different evolve job.");
  return issues;
}

export function curriculumRoundParents(
  rounds: EvidenceRound[],
  initial: string,
  gates: GateRecordSummary[],
  context: Omit<RoundContext, "parent">,
): (string | null)[] {
  let parent: string | null = initial;
  return rounds.map((round) => {
    const current = parent;
    const record = gates.find((gate) => gate.id === round.gate);
    parent =
      record && !curriculumGateIssues(record, { ...context, parent }).length
        ? record.verdict.decision === "accept"
          ? record.verdict.inputs.child
          : parent
        : null;
    return current;
  });
}

export function updateCurriculumRound(
  rounds: EvidenceRound[],
  index: number,
  field: "training" | "editorRun" | "gate",
  value: string,
  initial: string,
  gates: GateRecordSummary[],
  context: Omit<RoundContext, "parent">,
): EvidenceRound[] {
  if (rounds[index]?.[field] === value) return rounds;
  const before = curriculumRoundParents(rounds, initial, gates, context);
  const next = rounds.map((round, i) =>
    i === index
      ? {
          ...round,
          ...(field === "training"
            ? { editorRun: "", gate: "" }
            : field === "editorRun"
              ? { gate: "" }
              : {}),
          [field]: value,
        }
      : round,
  );
  for (let i = index + 1; i < next.length; i++) {
    if (before[i] === curriculumRoundParents(next, initial, gates, context)[i]) continue;
    const round = next[i];
    if (round) next[i] = { ...round, editorRun: "", training: "", gate: "" };
  }
  return next;
}

function EvidenceLookup<T extends { id: string }>({
  label,
  contextKey,
  load,
  issues,
  describe,
  onUse,
}: {
  label: string;
  contextKey: string;
  load: (id: string, signal: AbortSignal) => Promise<T>;
  issues: (record: T) => string[];
  describe: (record: T) => ReactNode;
  onUse: (record: T) => void;
}) {
  const [query, setQuery] = useState("");
  const [submitted, setSubmitted] = useState({ id: "", attempt: 0 });
  const id = query.trim() === submitted.id ? submitted.id : "";
  const result = useAsync(
    async (signal) => {
      if (!id) return null;
      const record = await load(id, signal);
      if (record.id !== id) throw new Error("The returned record does not match the requested ID.");
      return record;
    },
    [id, submitted.attempt, contextKey],
    { resetKey: JSON.stringify([id, submitted.attempt, contextKey]) },
  );
  const found = result.data;
  const problems = found ? issues(found) : [];
  return (
    <details className="curriculum-lookup">
      <summary>Find {label} by ID</summary>
      <div className="curriculum-lookup-search">
        <label className="curriculum-field">
          <span>{label} ID</span>
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Paste the complete ID"
            autoComplete="off"
          />
        </label>
        <button
          type="button"
          className="btn"
          disabled={!query.trim()}
          onClick={() => setSubmitted({ id: query.trim(), attempt: submitted.attempt + 1 })}
        >
          Find {label}
        </button>
      </div>
      {id && result.loading && <p role="status">Looking up {label}…</p>}
      {result.error && (
        <p className="curriculum-error" role="alert">
          {result.error}
        </p>
      )}
      {found && (
        <div className="curriculum-lookup-result">
          {describe(found)}
          {problems.length ? (
            <ul className="curriculum-lookup-issues">
              {problems.map((problem) => (
                <li key={problem}>{problem}</li>
              ))}
            </ul>
          ) : (
            <p className="muted">
              Basic fields match. Full policy, bundle artifacts, provenance and costs are checked
              when you attach evidence.
            </p>
          )}
          <button
            type="button"
            className="btn"
            disabled={problems.length > 0}
            onClick={() => onUse(found)}
          >
            Use {label}
          </button>
        </div>
      )}
    </details>
  );
}

function EvidenceForm({
  view,
  chain,
  options,
  scope,
  drafts,
  onSaved,
  onStored,
  repair,
}: {
  view: CurriculumView;
  chain: CurriculumNext;
  options: CurriculumOptions;
  scope: string;
  drafts: EvidenceDraftCache;
  onSaved: (focus: CompletionFocus) => void;
  onStored: () => void;
  repair?: CurriculumEvidence;
}) {
  const mounted = useRef(false);
  const completion = useRef<CompletionFocus | null>(null);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      completion.current?.cancel();
      completion.current = null;
    };
  }, []);
  const availableFinals = remainingCurriculumFinals(view, chain);
  const finalRepair = repair?.input.kind === "final" ? repair.input : null;
  const replaceFinal = repair ? incompleteFinalEvaluation(view, repair) : false;
  const [draft, setDraft] = useState(() =>
    loadEvidenceDraft(
      scope,
      {
        rounds:
          repair?.input.kind === "stage"
            ? repair.input.rounds.map((r, i) => ({
                key: `round-${i + 1}`,
                editorRun: r.editorRun,
                training: r.training[0] ? refKey(r.training[0]) : "",
                gate: r.gate,
              }))
            : [{ key: "round-1", editorRun: "", training: "", gate: "" }],
        dataset: finalRepair?.dataset ?? availableFinals[0]?.id ?? "",
        report: finalRepair ? refKey(finalRepair.report) : "",
        stop: repair?.input.kind === "stage" ? repair.input.stop : "rounds-complete",
        extraRuns: repair?.input.extraRuns.join(", ") ?? "",
        extraJobs: repair?.input.extraJobs.join(", ") ?? "",
      },
      drafts,
    ),
  );
  const { rounds, dataset, report, stop, extraRuns, extraJobs } = draft.entry.value;
  const latestDraft = useRef(draft);
  const updateDraft = <K extends keyof EvidenceDraft>(
    field: K,
    value: EvidenceDraft[K] | ((current: EvidenceDraft[K]) => EvidenceDraft[K]),
  ) => {
    const current = latestDraft.current.entry.value;
    const next = saveEvidenceDraft(
      scope,
      {
        ...current,
        [field]: typeof value === "function" ? value(current[field]) : value,
      },
      drafts,
    );
    latestDraft.current = next;
    setDraft(next);
  };
  const setRounds = (value: EvidenceRound[] | ((current: EvidenceRound[]) => EvidenceRound[])) =>
    updateDraft("rounds", value);
  const setDataset = (value: string) => updateDraft("dataset", value);
  const setReport = (value: string) => updateDraft("report", value);
  const setStop = (value: EvidenceDraft["stop"]) => updateDraft("stop", value);
  const setExtraRuns = (value: string) => updateDraft("extraRuns", value);
  const setExtraJobs = (value: string) => updateDraft("extraJobs", value);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const editors = useAsync(() => api.runs(), []);
  const gates = useAsync(() => api.benchGates(), []);
  const [foundEditors, setFoundEditors] = useState<Run[]>([]);
  const [foundGates, setFoundGates] = useState<GateRecordSummary[]>([]);
  const knownEditors = [
    ...new Map(
      [...(repair?.runs ?? []), ...(editors.data ?? []), ...foundEditors].map((run) => [
        run.id,
        run,
      ]),
    ).values(),
  ];
  const knownGates = [
    ...new Map(
      [...(repair?.gates ?? []), ...(gates.data ?? []), ...foundGates].map((gate) => [
        gate.id,
        gate,
      ]),
    ).values(),
  ];
  const missingEditors = [
    ...new Set(
      rounds
        .map((round) => round.editorRun)
        .filter((id) => id && !knownEditors.some((run) => run.id === id)),
    ),
  ];
  const missingGates = [
    ...new Set(
      rounds
        .map((round) => round.gate)
        .filter((id) => id && !knownGates.some((gate) => gate.id === id)),
    ),
  ];
  const lookupKey = JSON.stringify([missingEditors, missingGates]);
  const restoredRecords = useAsync(
    async (signal) => {
      const [runs, gates] = await Promise.all([
        Promise.all(
          missingEditors.map(async (id) => {
            try {
              return { id, value: await api.run(id, signal) };
            } catch (error) {
              return { id, error: errorText(error) };
            }
          }),
        ),
        Promise.all(
          missingGates.map(async (id) => {
            try {
              return { id, value: await api.benchGateRecord(id) };
            } catch (error) {
              return { id, error: errorText(error) };
            }
          }),
        ),
      ]);
      return { runs, gates };
    },
    [lookupKey],
    { resetKey: lookupKey },
  );
  const editorOptions = [
    ...knownEditors,
    ...(restoredRecords.data?.runs.flatMap((item) => (item.value ? [item.value] : [])) ?? []),
  ];
  const gateOptions = [
    ...knownGates,
    ...(restoredRecords.data?.gates.flatMap((item) => (item.value ? [item.value] : [])) ?? []),
  ];
  const finalDatasets = finalRepair
    ? view.plan.input.finals.filter((final) => final.id === finalRepair.dataset)
    : availableFinals;
  const matchingFinalReports = curriculumFinalReports(view, chain, options, dataset);
  const initialParent = repair?.input.kind === "stage" ? repair.parent : chain.parent.revision;
  const baseContext = {
    benchmark: chain.benchmark,
    policy: chain.policy,
    editor: view.plan.input.editor,
    trainingJobs: [],
  };
  const parents = curriculumRoundParents(rounds, initialParent, gateOptions, baseContext);
  const changeRound = (
    index: number,
    field: "training" | "editorRun" | "gate",
    value: string,
    available = gateOptions,
  ) =>
    setRounds((current) =>
      updateCurriculumRound(current, index, field, value, initialParent, available, baseContext),
    );
  const find = (key: string) => {
    const r = options.reports.find((r) => refKey(r.ref) === key);
    if (!r) throw new Error("Choose a saved report.");
    return r.ref;
  };
  const roundContext = (index: number): RoundContext => {
    const round = rounds[index];
    const training = options.reports.find((report) => refKey(report.ref) === round?.training);
    const previous = repair?.input.kind === "stage" ? repair.input.rounds[index] : undefined;
    return {
      ...baseContext,
      parent: parents[index] ?? null,
      training,
      trainingJobs:
        previous?.training[0] && refKey(previous.training[0]) === round?.training
          ? previous.training.map((report) => report.job)
          : training
            ? [training.ref.job]
            : [],
    };
  };
  const roundIssues = (round: EvidenceRound, index: number): string[] => {
    if (repair?.input.kind === "stage" && repair.input.rounds[index]) return [];
    const context = roundContext(index);
    const editor = editorOptions.find((run) => run.id === round.editorRun);
    const gate = gateOptions.find((record) => record.id === round.gate);
    return [
      ...(!curriculumTrainingReports(chain, options, context.parent).some(
        (report) => refKey(report.ref) === round.training,
      )
        ? ["Choose an evolve report matching the frozen task file, metric and parent revision."]
        : []),
      ...(editor
        ? curriculumEditorIssues(editor, context)
        : ["The selected editor Run has not been checked. Find it by ID or choose another Run."]),
      ...(gate
        ? curriculumGateIssues(gate, context)
        : [
            "The selected gate record has not been checked. Find it by ID or choose another record.",
          ]),
    ];
  };
  return (
    <form
      className="curriculum-evidence col"
      onSubmit={async (event) => {
        event.preventDefault();
        completion.current?.cancel();
        completion.current = beginCompletionFocus();
        setSaving(true);
        setError(null);
        try {
          if (chain.status === "final") {
            if (!finalDatasets.some((final) => final.id === dataset))
              throw new Error("Choose a remaining final dataset for this chain.");
            if (
              (!finalRepair || replaceFinal) &&
              !matchingFinalReports.some((item) => refKey(item.ref) === report)
            )
              throw new Error(
                "Choose a currently matching final report; a restored selection is not verified evidence.",
              );
          } else {
            for (const [index, round] of rounds.entries()) {
              if (!round.editorRun && !round.training && !round.gate) continue;
              const issues = roundIssues(round, index);
              if (issues.length) throw new Error(`Round ${index + 1}: ${issues.join(" ")}`);
            }
          }
          const common = {
            order: chain.order,
            replicate: chain.replicate,
            extraRuns: extraRuns.split(/[\s,]+/).filter(Boolean),
            extraJobs: extraJobs.split(/[\s,]+/).filter(Boolean),
            ...(repair ? { supersedes: repair.id } : {}),
          };
          const input: CurriculumEvidenceInput =
            chain.status === "stage"
              ? {
                  ...common,
                  kind: "stage",
                  stage: chain.stage ?? -1,
                  rounds: rounds
                    .filter((r) => r.editorRun || r.gate || r.training)
                    .map((r, i) => {
                      const previous =
                        repair?.input.kind === "stage" ? repair.input.rounds[i] : null;
                      return {
                        editorRun: r.editorRun,
                        training:
                          previous?.training[0] && refKey(previous.training[0]) === r.training
                            ? previous.training
                            : [find(r.training)],
                        gate: r.gate,
                      };
                    }),
                  stop,
                }
              : {
                  ...common,
                  kind: "final",
                  dataset,
                  report:
                    repair?.input.kind === "final" && refKey(repair.input.report) === report
                      ? repair.input.report
                      : find(report),
                };
          await curriculumApi.evidence(view.plan.id, input);
          clearEvidenceDraft(draft, drafts);
          onStored();
          if (mounted.current && completion.current) {
            const focus = completion.current;
            completion.current = null;
            onSaved(focus);
          }
        } catch (err) {
          completion.current?.cancel();
          completion.current = null;
          if (mounted.current) setError(errorText(err));
        } finally {
          if (mounted.current) setSaving(false);
        }
      }}
    >
      <fieldset
        className="col"
        disabled={saving}
        style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}
      >
        <p className="muted curriculum-draft-note" role="status">
          {draft.storageAvailable
            ? "Draft kept for this chain and version. Restored selections still require current evidence checks."
            : "Browser draft storage is unavailable. You can continue in this page; refresh may lose these inputs."}
          {draft.lostEdits &&
            " Previous unsaved edits could not be recovered. Re-enter all required evidence and additional costs before attaching."}
        </p>
        {chain.status === "stage" ? (
          <>
            <p className="muted">
              Lists show recent records. Find older evidence by its exact ID. Changing the evolve
              report or editor clears dependent selections; later rounds reset when their continuing
              parent changes.
            </p>
            {(editors.error || gates.error) && (
              <div className="curriculum-error" role="alert">
                Recent lists could not be fully loaded. ID lookup remains available.
                <br />
                {editors.error ?? gates.error}
              </div>
            )}
            {(missingEditors.length > 0 || missingGates.length > 0) && (
              <div className="muted" role="status">
                {restoredRecords.loading
                  ? "Checking saved evidence IDs…"
                  : "Saved selections are checked against the current chain; full validation remains with the daemon."}
                {restoredRecords.data &&
                  [...restoredRecords.data.runs, ...restoredRecords.data.gates]
                    .filter((item) => item.error)
                    .map((item) => (
                      <p key={item.id}>
                        {item.id} · not verified: {item.error}
                      </p>
                    ))}
                <button
                  type="button"
                  className="btn sm"
                  disabled={restoredRecords.loading}
                  onClick={restoredRecords.reload}
                >
                  Recheck saved IDs
                </button>
              </div>
            )}
            {rounds.map((round, index) => {
              const previous =
                repair?.input.kind === "stage" ? repair.input.rounds[index] : undefined;
              const context = roundContext(index);
              const issues =
                round.training || round.editorRun || round.gate ? roundIssues(round, index) : [];
              const contextKey = JSON.stringify([
                context.parent,
                context.benchmark,
                context.policy,
                context.editor,
                round.training,
                round.editorRun,
              ]);
              const selectedEditor = editorOptions.find((run) => run.id === round.editorRun);
              const selectedGate = gateOptions.find((gate) => gate.id === round.gate);
              return (
                <fieldset key={round.key} disabled={Boolean(previous)}>
                  <legend>Round {index + 1}</legend>
                  <p className="muted">
                    Parent: <code>{context.parent ?? "Choose the preceding round's verdict"}</code>
                    {previous && " · Existing round retained by this correction."}
                  </p>
                  <ReportSelect
                    label="Evolve report used by this editor"
                    required={false}
                    reports={curriculumTrainingReports(chain, options, context.parent)}
                    value={round.training}
                    onChange={(value) => changeRound(index, "training", value)}
                  />
                  <p className="muted">
                    Frozen practice metric:{" "}
                    <code>{chain.template?.report.metric ?? "Unavailable"}</code>. Reports must
                    match the frozen evolve task file and this round's parent.
                  </p>
                  <label className="curriculum-field">
                    <span>Isolated editor Run</span>
                    <select
                      value={round.editorRun}
                      onChange={(e) => changeRound(index, "editorRun", e.target.value)}
                    >
                      <option value="">Choose an editor Run</option>
                      {round.editorRun && !selectedEditor && (
                        <option value={round.editorRun}>{round.editorRun} · not verified</option>
                      )}
                      {editorOptions
                        .filter((r) => r.spec.tags["evolve-parent"])
                        .map((r) => (
                          <option
                            key={r.id}
                            value={r.id}
                            disabled={curriculumEditorIssues(r, context).length > 0}
                          >
                            {r.id} · {r.state} · parent {r.spec.tags["evolve-parent"]}
                          </option>
                        ))}
                    </select>
                  </label>
                  {!previous && (
                    <EvidenceLookup
                      label="editor Run"
                      contextKey={contextKey}
                      load={(id, signal) => api.run(id, signal)}
                      issues={(run) => curriculumEditorIssues(run, context)}
                      describe={(run) => (
                        <p>
                          <strong>{run.id}</strong> · {run.state} · cleanup {run.cleanup}
                          <br />
                          Parent {run.spec.tags["evolve-parent"] ?? "missing"} ·{" "}
                          {run.spec.tags["editor-model"] ?? "model missing"}
                          <br />
                          Evolve job {run.spec.tags["evolve-job"] ?? "missing"}
                        </p>
                      )}
                      onUse={(run) => {
                        setFoundEditors((current) => [
                          ...current.filter((item) => item.id !== run.id),
                          run,
                        ]);
                        changeRound(index, "editorRun", run.id);
                      }}
                    />
                  )}
                  <label className="curriculum-field">
                    <span>Saved admission verdict</span>
                    <select
                      value={round.gate}
                      onChange={(e) => changeRound(index, "gate", e.target.value)}
                    >
                      <option value="">Choose a gate record</option>
                      {round.gate && !selectedGate && (
                        <option value={round.gate}>{round.gate} · not verified</option>
                      )}
                      {gateOptions
                        .filter(
                          (g) =>
                            g.policy.gate.benchmark === chain.benchmark && g.mode === "promotion",
                        )
                        .map((g) => (
                          <option
                            key={g.id}
                            value={g.id}
                            disabled={curriculumGateIssues(g, context).length > 0}
                          >
                            {g.id} · {g.verdict.decision} · {g.verdict.inputs.parent} →{" "}
                            {g.verdict.inputs.child}
                          </option>
                        ))}
                    </select>
                  </label>
                  {!previous && (
                    <EvidenceLookup
                      label="gate record"
                      contextKey={contextKey}
                      load={(id) => api.benchGateRecord(id)}
                      issues={(gate) => curriculumGateIssues(gate, context)}
                      describe={(gate) => (
                        <p>
                          <strong>{gate.id}</strong> · {gate.verdict.decision}
                          <br />
                          {gate.verdict.inputs.parent} → {gate.verdict.inputs.child}
                          <br />
                          {gate.policy.gate.benchmark} · {gate.mode}
                        </p>
                      )}
                      onUse={(gate) => {
                        const available = [
                          ...gateOptions.filter((item) => item.id !== gate.id),
                          gate,
                        ];
                        setFoundGates((current) => [
                          ...current.filter((item) => item.id !== gate.id),
                          gate,
                        ]);
                        changeRound(index, "gate", gate.id, available);
                      }}
                    />
                  )}
                  {issues.length > 0 && (
                    <p className="curriculum-error" role="status">
                      {[...new Set(issues)].join(" ")}
                    </p>
                  )}
                </fieldset>
              );
            })}
            <button
              type="button"
              className="btn"
              disabled={rounds.length >= chain.rounds}
              onClick={() =>
                setRounds([
                  ...rounds,
                  { key: `round-${rounds.length + 1}`, editorRun: "", training: "", gate: "" },
                ])
              }
            >
              Add round
            </button>
            <label className="curriculum-field">
              <span>Stage closure</span>
              <select value={stop} onChange={(e) => setStop(e.target.value as typeof stop)}>
                {["rounds-complete", "budget", "editor-failed", "no-change", "user-stop"].map(
                  (s) => (
                    <option key={s}>{s}</option>
                  ),
                )}
              </select>
            </label>
          </>
        ) : (
          <>
            <label className="curriculum-field">
              <span>Final dataset</span>
              <select
                aria-label="Final dataset"
                value={dataset}
                disabled={repair?.input.kind === "final"}
                onChange={(e) => {
                  setDataset(e.target.value);
                  setReport("");
                }}
              >
                {dataset && !finalDatasets.some((final) => final.id === dataset) && (
                  <option value={dataset} disabled>
                    {dataset} · unavailable for this chain
                  </option>
                )}
                {finalDatasets.map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.id} ·{" "}
                    {view.plan.finals.find((s) => s.id === f.id)?.evidence.job.spec.benchmark}
                  </option>
                ))}
              </select>
            </label>
            <ReportSelect
              label="Endpoint's final report"
              reports={matchingFinalReports}
              value={report}
              disabled={repair?.input.kind === "final" && !replaceFinal}
              onChange={setReport}
            />
            {dataset && !finalDatasets.some((final) => final.id === dataset) && (
              <p className="curriculum-error" role="status">
                The saved dataset is no longer available for this chain. Choose a remaining dataset;
                its report must be selected again.
              </p>
            )}
            <p className="muted">
              Frozen final metric:{" "}
              <code>
                {view.plan.finals.find((final) => final.id === dataset)?.evidence.report.metric ??
                  "Unavailable"}
              </code>
              . Reports are filtered by benchmark, frozen task file, metric and endpoint. The daemon
              checks all execution conditions and preserves earlier attempts and costs.
            </p>
            {repair?.input.kind === "final" && (
              <p className="muted">
                {replaceFinal
                  ? "Only an evaluation with incomplete valid coverage can be replaced. Keep the same final dataset and endpoint."
                  : "This report has valid evaluations for all planned samples. Only its accounting can be corrected; the report remains fixed."}
              </p>
            )}
          </>
        )}
        <details>
          <summary>Additional failed attempts and costs</summary>
          <label className="curriculum-field">
            <span>Additional Run IDs (comma or space separated)</span>
            <input value={extraRuns} onChange={(e) => setExtraRuns(e.target.value)} />
          </label>
          <label className="curriculum-field">
            <span>Additional job IDs, including failed smoke/retries</span>
            <input value={extraJobs} onChange={(e) => setExtraJobs(e.target.value)} />
          </label>
        </details>
        {error && (
          <div className="curriculum-error" role="alert">
            {error}
          </div>
        )}
        <button type="submit" className="btn primary" disabled={saving}>
          {saving ? "Checking evidence…" : "Check and attach evidence"}
        </button>
      </fieldset>
    </form>
  );
}
