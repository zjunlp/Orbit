import type {
  CurriculumEvidence,
  CurriculumEvidenceInput,
  CurriculumInput,
  CurriculumNext,
  CurriculumOptions,
  CurriculumPlan,
  CurriculumView,
  GatePolicy,
  GateReportRef,
} from "@zjunlp/orbit/contracts";
import { useEffect, useState } from "react";
import { Empty, Link, Loading } from "../components/ui.tsx";
import { api } from "../lib/api.ts";
import { curriculumApi } from "../lib/curriculum-api.ts";
import { setQuery, useLocation } from "../lib/router.ts";
import { useAsync } from "../lib/use.ts";
import "./curricula.css";

const refKey = (r: GateReportRef) => `${r.job}@${r.revision}:${r.method}`;
const fmt = (n: number | null | undefined) =>
  n == null ? "—" : Number(n.toPrecision(5)).toString();
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
type ReportOption = CurriculumOptions["reports"][number];
const draftPrefix = "orbit.curriculum-draft.v1:";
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
      <div className="curriculum-heading">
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
      {(plans.error || options.error) && (
        <div className="curriculum-error" role="alert">
          {plans.error || options.error}
          <button
            type="button"
            className="btn"
            onClick={() => {
              plans.reload();
              options.reload();
            }}
          >
            Retry
          </button>
        </div>
      )}
      {creating && options.data && (
        <CurriculumEditor
          options={options.data}
          onSaved={(plan) => {
            plans.reload();
            choose(plan.id);
          }}
        />
      )}
      {!plans.data ? (
        <Loading />
      ) : !plans.data.length && !creating ? (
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
      ) : (
        <div className="curriculum-layout">
          <aside className="curriculum-list">
            {plans.data.map((plan) => (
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
            {view.error ? (
              <div className="curriculum-error" role="alert">
                {view.error}
              </div>
            ) : selected && !view.data ? (
              <Loading />
            ) : view.data ? (
              <CurriculumDetail view={view.data} options={options.data} reload={view.reload} />
            ) : (
              plans.data.length > 0 && (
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
}: {
  reports: ReportOption[];
  value: string;
  onChange: (value: string) => void;
  label: string;
}) {
  return (
    <label className="curriculum-field">
      <span>{label}</span>
      <select value={value} onChange={(e) => onChange(e.target.value)} required>
        <option value="">Select a saved report</option>
        {reports.map((r) => (
          <option key={refKey(r.ref)} value={refKey(r.ref)}>
            {r.registration} · {r.name} · {r.ref.method} · r{r.ref.revision} · {r.tasks} tasks
          </option>
        ))}
      </select>
    </label>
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
  try {
    const policy = JSON.parse(text) as GatePolicy;
    const datasets = [policy.gate, ...(Array.isArray(policy.guard) ? policy.guard : [])];
    return datasets.every(
      (d) => typeof d?.benchmark === "string" && typeof d?.tasks?.sha256 === "string",
    )
      ? datasets
      : [];
  } catch {
    return [];
  }
}
function CurriculumEditor({
  options,
  onSaved,
}: {
  options: CurriculumOptions;
  onSaved: (plan: CurriculumPlan) => void;
}) {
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
                const candidates = compatible.filter(
                  (r) =>
                    r.partition === "gate" &&
                    r.benchmark === dataset.benchmark &&
                    r.taskFile === dataset.tasks.sha256,
                );
                const key =
                  s.admission[i] ||
                  (candidates.length === 1 && candidates[0] ? refKey(candidates[0].ref) : "");
                if (!key)
                  throw new Error(
                    `Choose the ${dataset.benchmark} admission baseline for stage ${s.id}.`,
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
          try {
            for (const key of Object.keys(sessionStorage))
              if (key.startsWith(draftPrefix)) sessionStorage.removeItem(key);
          } catch {
            /* Draft persistence is optional. */
          }
          onSaved(result);
        } catch (err) {
          setError(errorText(err));
        } finally {
          setSaving(false);
        }
      }}
    >
      <div>
        <h2>Freeze a fair order comparison</h2>
        <p className="muted">
          Each order uses every stage once. Stage budgets, starting bundle and final tasks stay
          identical. Freezing saves the plan; the host Agent executes it.
        </p>
      </div>
      <label className="curriculum-field">
        <span>Name</span>
        <input value={name} onChange={(e) => setName(e.target.value)} required maxLength={160} />
      </label>
      <ReportSelect
        label="Common starting configuration"
        reports={options.reports.filter((r) => r.partition === "evolve")}
        value={initial}
        onChange={(value) => {
          setInitial(value);
          setStages((old) => old.map((s) => ({ ...s, report: "" })));
          setFinalRefs([{ id: "final-1", ref: "" }]);
        }}
      />
      {!options.reports.some((r) => r.partition === "evolve") && (
        <div className="curriculum-help">
          No evolve reports yet. <Link href="/bench/new">Create baseline evaluations</Link> with the
          frozen evolve task files, then reopen this editor. Existing evaluations without a frozen
          E1 split cannot be used as practice templates.
        </div>
      )}
      <div className="curriculum-section-title">
        <h3>Practice environments</h3>
        <button
          type="button"
          className="btn"
          disabled={stages.length >= 12}
          onClick={() => {
            const id = `stage-${stages.length + 1}`;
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
      {stages.map((stage) => (
        <fieldset key={stage.id} className="curriculum-stage-editor">
          <legend>Stage {stage.id.toUpperCase()}</legend>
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
              value=""
              onChange={(e) => {
                const policy = options.policies.find((p) => p.id === e.target.value);
                if (policy) update(stage.id, { policy: JSON.stringify(policy.policy, null, 2) });
              }}
            >
              <option value="">Choose policy, or paste one below</option>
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
          <details open={!stage.policy}>
            <summary>
              {stage.policy ? "Inspect frozen policy JSON" : "Add the stage admission policy"}
            </summary>
            <p className="muted">
              Use the benchmark's gate partition and optional guards from the declared environments.
              Final tasks remain separate.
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
            const candidates = compatible.filter(
              (r) =>
                r.partition === "gate" &&
                r.benchmark === dataset.benchmark &&
                r.taskFile === dataset.tasks.sha256,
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
                {!candidates.length && (
                  <p className="muted">
                    Run the common starting configuration on this frozen gate partition before
                    saving the comparison.
                  </p>
                )}
              </div>
            );
          })}
        </fieldset>
      ))}
      <div className="curriculum-section-title">
        <h3>Orders to compare</h3>
        <button
          type="button"
          className="btn"
          disabled={orders.length >= 12}
          onClick={() =>
            setOrders([
              ...orders,
              {
                key: `order-${orders.length + 1}`,
                id: `order-${orders.length + 1}`,
                stages: [...(orders[0]?.stages ?? [])].reverse(),
              },
            ])
          }
        >
          Add reversed copy
        </button>
      </div>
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
                    {stages.find((s) => s.id === id)?.registration || `Stage ${id.toUpperCase()}`}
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
          </div>
        ))}
      </div>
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
      <div className="curriculum-section-title">
        <h3>Common final evaluations</h3>
        <button
          type="button"
          className="btn"
          disabled={finalRefs.length >= 12}
          onClick={() =>
            setFinalRefs([...finalRefs, { id: `final-${finalRefs.length + 1}`, ref: "" }])
          }
        >
          Add final dataset
        </button>
      </div>
      {finalRefs.map((item, i) => (
        <ReportSelect
          key={item.id}
          label={`Held-out baseline ${i + 1}`}
          reports={compatible.filter((r) => r.partition === "final")}
          value={item.ref}
          onChange={(value) =>
            setFinalRefs(finalRefs.map((r, j) => (i === j ? { ...r, ref: value } : r)))
          }
        />
      ))}
      <h3>Same editor for every order</h3>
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
      <p className="muted">
        Maximum reserved tokens:{" "}
        {(
          (stages.reduce((s, stage) => s + stage.tokens, 0) + finalTokens) *
          orders.length *
          replicates
        ).toLocaleString()}
        . Historical baseline costs are separate. The host must check reservations before submitting
        each Run.
      </p>
      {error && (
        <div className="curriculum-error" role="alert">
          {error}
        </div>
      )}
      <button type="submit" className="btn primary" disabled={saving || !base}>
        {saving ? "Freezing…" : "Freeze comparison"}
      </button>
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

export function CurriculumDetail({
  view,
  options,
  reload,
}: {
  view: CurriculumView;
  options?: CurriculumOptions;
  reload: () => void;
}) {
  const [recording, setRecording] = useState<string | null>(null);
  const plan = view.plan;
  return (
    <div className="col curriculum-detail">
      <div>
        <h2>{plan.input.name}</h2>
        <p className="muted">
          Frozen {new Date(plan.createdAt).toLocaleString()} · initial{" "}
          <code>{plan.initial.revision}</code>
        </p>
      </div>
      <div className="curriculum-help">
        The Agent follows this plan outside the daemon.{" "}
        <code>orbit bench curriculum next {plan.id} --json</code>
        <p>
          Only accepted changes continue into the next benchmark. A stage with rejected changes
          still records a real attempt; missing editor or lineage evidence cannot mark it complete.
        </p>
      </div>
      {view.next.map((chain) => (
        <section className="card curriculum-chain" key={`${chain.order}/${chain.replicate}`}>
          <div className="curriculum-section-title">
            <h3>
              {chain.order} · replicate {chain.replicate}
            </h3>
            <span className={`curriculum-status ${chain.status}`}>
              {chain.status === "stage"
                ? "Ready for next stage"
                : chain.status === "final"
                  ? "Ready for finals"
                  : chain.status === "done"
                    ? "Evidence recorded"
                    : "Needs attention"}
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
                if (!stage) return null;
                return (
                  <li
                    key={stageId}
                    className={
                      row
                        ? row.complete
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
                        ? `${row.accepted} accepted · ${row.tokens.toLocaleString()} tokens`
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
          {chain.reasons.map((reason) => (
            <p key={reason} className="curriculum-error">
              {reason}
            </p>
          ))}
          {view.evidence
            .filter(
              (r) =>
                !r.complete &&
                r.input.order === chain.order &&
                r.input.replicate === chain.replicate,
            )
            .map((row) => {
              const correction = correctionInputs(plan, chain, row);
              return (
                <div key={row.id}>
                  <p className="muted">
                    {row.unknownRuns.length} Runs have unknown usage; {row.pendingJobs.length} jobs
                    are pending. A correction retains all previous rounds and charged attempts.
                  </p>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => setRecording(recording === row.id ? null : row.id)}
                  >
                    Correct incomplete evidence
                  </button>
                  {recording === row.id && options && (
                    <EvidenceForm
                      view={view}
                      chain={correction}
                      options={options}
                      repair={row}
                      onSaved={() => {
                        setRecording(null);
                        reload();
                      }}
                    />
                  )}
                </div>
              );
            })}
          {chain.status === "stage" && (
            <details>
              <summary>Next stage instructions</summary>
              <ol className="curriculum-steps">
                {chain.instructions.map((s) => (
                  <li key={s}>{s}</li>
                ))}
              </ol>
              <p>
                {chain.rounds} rounds · {chain.tokens.toLocaleString()} stage tokens
              </p>
            </details>
          )}
          {(chain.status === "stage" || chain.status === "final") && options && (
            <>
              <button
                type="button"
                className="btn"
                onClick={() =>
                  setRecording(
                    recording === `${chain.order}/${chain.replicate}`
                      ? null
                      : `${chain.order}/${chain.replicate}`,
                  )
                }
              >
                Attach existing {chain.status === "stage" ? "stage" : "final"} evidence
              </button>
              {recording === `${chain.order}/${chain.replicate}` && (
                <EvidenceForm
                  view={view}
                  chain={chain}
                  options={options}
                  onSaved={() => {
                    setRecording(null);
                    reload();
                  }}
                />
              )}
            </>
          )}
        </section>
      ))}
      <section className="card curriculum-comparison">
        <h3>Common final tasks</h3>
        <p className="muted">
          Native metrics and paired differences from the same starting configuration. Missing cells
          remain unmeasured.
        </p>
        <div className="curriculum-table-wrap">
          <table>
            <thead>
              <tr>
                <th>Order / replicate</th>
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
                  <td>
                    {cell.order} / {cell.replicate}
                  </td>
                  <td>
                    {cell.benchmark}
                    <small>{cell.metric}</small>
                  </td>
                  <td>{cell.status.replaceAll("_", " ")}</td>
                  <td>{fmt(cell.baseline?.mean)}</td>
                  <td>{fmt(cell.result?.mean)}</td>
                  <td>
                    {fmt(cell.diff?.mean)}
                    {cell.diff?.ci && <small>[{cell.diff.ci.map(fmt).join(", ")}]</small>}
                  </td>
                  <td>
                    {cell.pairedTasks} / {cell.plannedTasks}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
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

function EvidenceForm({
  view,
  chain,
  options,
  onSaved,
  repair,
}: {
  view: CurriculumView;
  chain: CurriculumNext;
  options: CurriculumOptions;
  onSaved: () => void;
  repair?: CurriculumEvidence;
}) {
  const [rounds, setRounds] = useState(
    repair?.input.kind === "stage"
      ? repair.input.rounds.map((r, i) => ({
          key: `round-${i + 1}`,
          editorRun: r.editorRun,
          training: r.training[0] ? refKey(r.training[0]) : "",
          gate: r.gate,
        }))
      : [{ key: "round-1", editorRun: "", training: "", gate: "" }],
  );
  const [dataset, setDataset] = useState(
    repair?.input.kind === "final" ? repair.input.dataset : (view.plan.input.finals[0]?.id ?? ""),
  );
  const [report, setReport] = useState(
    repair?.input.kind === "final" ? refKey(repair.input.report) : "",
  );
  const [stop, setStop] = useState<
    "rounds-complete" | "budget" | "editor-failed" | "no-change" | "user-stop"
  >(repair?.input.kind === "stage" ? repair.input.stop : "rounds-complete");
  const [extraRuns, setExtraRuns] = useState(repair?.input.extraRuns.join(", ") ?? "");
  const [extraJobs, setExtraJobs] = useState(repair?.input.extraJobs.join(", ") ?? "");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const editors = useAsync(() => api.runs(), []);
  const gates = useAsync(() => api.benchGates(), []);
  const find = (key: string) => {
    const r = options.reports.find((r) => refKey(r.ref) === key);
    if (!r) throw new Error("Choose a saved report.");
    return r.ref;
  };
  return (
    <form
      className="curriculum-evidence col"
      onSubmit={async (event) => {
        event.preventDefault();
        setSaving(true);
        setError(null);
        try {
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
              : { ...common, kind: "final", dataset, report: find(report) };
          await curriculumApi.evidence(view.plan.id, input);
          onSaved();
        } catch (err) {
          setError(errorText(err));
        } finally {
          setSaving(false);
        }
      }}
    >
      {chain.status === "stage" ? (
        <>
          {rounds.map((round, index) => (
            <fieldset key={round.key}>
              <legend>Round {index + 1}</legend>
              <label className="curriculum-field">
                <span>Isolated editor Run</span>
                <select
                  value={round.editorRun}
                  onChange={(e) =>
                    setRounds(
                      rounds.map((r, i) => (i === index ? { ...r, editorRun: e.target.value } : r)),
                    )
                  }
                >
                  <option value="">Choose an editor Run</option>
                  {editors.data
                    ?.filter((r) => r.spec.tags["evolve-parent"])
                    .map((r) => (
                      <option key={r.id} value={r.id}>
                        {r.id} · {r.state} · parent {r.spec.tags["evolve-parent"]}
                      </option>
                    ))}
                </select>
              </label>
              <ReportSelect
                label="Evolve report used by this editor"
                reports={options.reports.filter(
                  (r) => r.partition === "evolve" && r.benchmark === chain.benchmark,
                )}
                value={round.training}
                onChange={(value) =>
                  setRounds(rounds.map((r, i) => (i === index ? { ...r, training: value } : r)))
                }
              />
              <label className="curriculum-field">
                <span>Saved admission verdict</span>
                <select
                  value={round.gate}
                  onChange={(e) =>
                    setRounds(
                      rounds.map((r, i) => (i === index ? { ...r, gate: e.target.value } : r)),
                    )
                  }
                >
                  <option value="">Choose a gate record</option>
                  {gates.data
                    ?.filter(
                      (g) => g.policy.gate.benchmark === chain.benchmark && g.mode === "promotion",
                    )
                    .map((g) => (
                      <option key={g.id} value={g.id}>
                        {g.id} · {g.verdict.decision} · {g.verdict.inputs.parent} →{" "}
                        {g.verdict.inputs.child}
                      </option>
                    ))}
                </select>
              </label>
            </fieldset>
          ))}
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
              {["rounds-complete", "budget", "editor-failed", "no-change", "user-stop"].map((s) => (
                <option key={s}>{s}</option>
              ))}
            </select>
          </label>
        </>
      ) : (
        <>
          <label className="curriculum-field">
            <span>Final dataset</span>
            <select
              value={dataset}
              onChange={(e) => {
                setDataset(e.target.value);
                setReport("");
              }}
            >
              {view.plan.input.finals.map((f) => (
                <option key={f.id} value={f.id}>
                  {f.id} ·{" "}
                  {view.plan.finals.find((s) => s.id === f.id)?.evidence.job.spec.benchmark}
                </option>
              ))}
            </select>
          </label>
          <ReportSelect
            label="Endpoint's final report"
            reports={options.reports.filter(
              (r) => r.partition === "final" && r.revision === chain.parent.revision,
            )}
            value={report}
            onChange={setReport}
          />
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
    </form>
  );
}
