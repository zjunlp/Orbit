import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { type OrbitPaths, runDirs } from "../config/paths.ts";
import {
  type CurriculumBudgetBlocker,
  CurriculumEvidence,
  CurriculumEvidenceInput,
  CurriculumInput,
  type CurriculumNext,
  type CurriculumOptions,
  CurriculumPlan,
  CurriculumView,
} from "../contracts/curriculum.ts";
import {
  type BenchJob,
  type BenchReport,
  type GateRecord,
  type GateReportRef,
  isTerminal,
  type MethodRevision,
  type Run,
  TrajectoryExportManifest,
  trialRunIds,
} from "../contracts/index.ts";
import { aggregate, pairedDiff, resolveMetrics } from "../contracts/metrics.ts";
import { inspectBundle } from "../lib/bundle.ts";
import { newId, nowIso } from "../lib/ids.ts";
import { NotFoundError, UserError } from "../runs/service.ts";
import type { Store } from "../store/index.ts";
import { gate, gateBenchmark } from "./gate.ts";
import { contentDigest } from "./samples.ts";
import { evaluationConditions, planDigest } from "./summary.ts";

type Snapshot = CurriculumPlan["stages"][number]["evidence"];
const same = (a: unknown, b: unknown) => contentDigest(a) === contentDigest(b);
const refKey = (ref: GateReportRef) => `${ref.job}@${ref.revision}:${ref.method}`;
function requireValue(value: unknown, message: string): asserts value {
  if (!value) throw new UserError(message);
}
function time(value: string | null) {
  const parsed = value && Date.parse(value);
  requireValue(
    typeof parsed === "number" && Number.isFinite(parsed),
    "valid evidence timestamps required",
  );
  return parsed;
}
function unique(values: string[], label: string) {
  requireValue(new Set(values).size === values.length, `duplicate ${label}`);
}
function basis(revision: MethodRevision | undefined) {
  requireValue(revision, "configuration revision is missing");
  const { bundleDigest: _bundle, ...rest } = revision.basis;
  requireValue(
    !revision.approximate && /^[a-f0-9]{64}$/.test(_bundle ?? ""),
    "exact bundle revisions required",
  );
  requireValue(
    contentDigest(revision.basis).slice(7, 19) === revision.revision,
    "invalid revision digest",
  );
  return rest;
}
function selected(store: Store, ref: GateReportRef): Snapshot {
  const job = store.getJob(ref.job);
  const report = store.reports(ref.job).find((r) => r.revision === ref.revision);
  if (!job || !report) throw new NotFoundError(`report not found: ${refKey(ref)}`);
  const snapshot = { job, report, method: ref.method };
  checkReport(snapshot);
  return snapshot;
}
function checkReport(s: Snapshot) {
  const method = s.report.methods.find((m) => m.method === s.method);
  requireValue(method && s.job.revisions[s.method], "report method is unavailable");
  requireValue(
    s.job.state === "done" && s.job.taskFile && !s.job.source?.dirty,
    "finished, clean-source, task-file evaluations required",
  );
  requireValue(
    !s.job.spec.batchSize && !s.job.spec.samplePlan,
    "curricula currently require unbatched fixed task sets",
  );
  requireValue(
    s.report.aggregator === "orbit-report/1" && s.report.planDigest === planDigest(s.job),
    "report plan differs from the frozen job",
  );
  const samples = s.job.spec.tasks
    .flatMap((task) => Array.from({ length: s.job.spec.seeds ?? 1 }, (_, n) => `${task}#${n + 1}`))
    .sort();
  requireValue(
    same(method.entries.map((e) => e.sample).sort(), samples),
    "incomplete or duplicated report sample matrix",
  );
  unique(
    method.entries.map((e) => e.trial),
    "report trial",
  );
  requireValue(
    method.entries.every((e) => e.sample === `${e.task}#${e.seed}`),
    "report sample identities differ",
  );
  const metric = resolveMetrics(s.job.metrics).find((m) => m.name === s.report.metric);
  requireValue(
    metric &&
      method.entries.every(
        (e) =>
          e.evaluation !== "valid" ||
          (e.value !== null &&
            Number.isFinite(e.value) &&
            (!metric.range || (e.value >= metric.range[0] && e.value <= metric.range[1]))),
      ),
    "report metric values are invalid",
  );
  return method;
}
function validTaskCount(snapshot: Snapshot): number {
  const invalid = new Set(
    checkReport(snapshot)
      .entries.filter((entry) => entry.evaluation !== "valid" || entry.value === null)
      .map((entry) => entry.task),
  );
  return snapshot.job.spec.tasks.filter((task) => !invalid.has(task)).length;
}
function validFinalBaselines(plan: CurriculumPlan): boolean {
  return plan.finals.every(
    ({ evidence }) => validTaskCount(evidence) === evidence.job.spec.tasks.length,
  );
}
function finalSnapshot(row: CurriculumEvidence): Snapshot | null {
  if (row.input.kind !== "final") return null;
  const ref = row.input.report;
  const job = row.jobs.find((job) => job.id === ref.job);
  const report = row.reports.find(
    (report) => report.jobId === ref.job && report.revision === ref.revision,
  );
  return job && report ? { job, report, method: ref.method } : null;
}
function validFinalEvidence(row: CurriculumEvidence): boolean {
  const snapshot = finalSnapshot(row);
  return snapshot !== null && validTaskCount(snapshot) === snapshot.job.spec.tasks.length;
}
function condition(s: Snapshot) {
  return {
    benchmark: gateBenchmark(s.job),
    evaluation: evaluationConditions(s.job, s.job.spec.tasks),
    metrics: resolveMetrics(s.job.metrics),
    metric: s.report.metric,
    official: s.report.official,
    seeds: s.job.spec.seeds,
    tasks: [...s.job.spec.tasks].sort(),
    taskFile: s.job.taskFile?.sha256,
    bindings: s.job.resolvedBindings ?? null,
    checkpoint: s.job.spec.checkpoint ?? null,
    basis: basis(s.job.revisions[s.method]),
  };
}
function planOf(store: Store, id: string) {
  const plan = store.getCurriculum(id);
  if (!plan) throw new NotFoundError("curriculum not found");
  return plan;
}

export function curriculumOptions(store: Store): CurriculumOptions {
  return {
    reports: store.curriculumOptionJobs().flatMap((job) =>
      store.reports(job.id).flatMap((report) =>
        report.methods
          .filter((method) => {
            try {
              checkReport({ job, report, method: method.method });
              basis(job.revisions[method.method]);
              return Boolean(job.taskFile?.frozen);
            } catch {
              return false;
            }
          })
          .map((method) => ({
            ref: { job: job.id, revision: report.revision, method: method.method },
            benchmark: gateBenchmark(job),
            registration: job.spec.benchmark,
            name: job.spec.name ?? job.id,
            metric: report.metric,
            revision: job.revisions[method.method]?.revision ?? "unknown",
            tasks: job.spec.tasks.length,
            validTasks: validTaskCount({ job, report, method: method.method }),
            taskFile: job.taskFile?.sha256 ?? null,
            partition: job.taskFile?.frozen?.partition ?? null,
            createdAt: report.createdAt,
          })),
      ),
    ),
    policies: store
      .listGates(undefined, 500)
      .filter((g) => g.mode === "promotion")
      .map((g) => ({ id: g.id, policy: { ...g.policy, final: [] } })),
  };
}

export function createCurriculum(store: Store, raw: unknown, createdAt = nowIso()): CurriculumPlan {
  const input = CurriculumInput.parse(raw);
  const start = selected(store, input.initial);
  const initial = start.job.revisions[start.method];
  requireValue(initial, "initial revision is missing");
  basis(initial);
  requireValue(
    initial.basis.agent === "codex",
    "the isolated curriculum editor currently supports Codex instruction bundles",
  );
  unique(
    input.stages.map((s) => s.id),
    "stage id",
  );
  unique(
    input.orders.map((s) => s.id),
    "order id",
  );
  unique(
    input.orders.map((s) => s.stages.join("/")),
    "benchmark order",
  );
  unique(
    input.finals.map((s) => s.id),
    "final id",
  );
  const expected = input.stages.map((s) => s.id).sort();
  for (const order of input.orders)
    requireValue(
      same([...order.stages].sort(), expected),
      "every order must contain each stage exactly once",
    );
  let automatic: Snapshot[] | undefined;
  const automaticCandidates = () =>
    (automatic ??= store
      .listJobs(-1)
      .flatMap((job) =>
        store
          .reports(job.id)
          .flatMap((report) => report.methods.map((m) => ({ job, report, method: m.method }))),
      ));
  const stages = input.stages.map((s) => {
    const datasets = [
      { set: "gate", dataset: s.policy.gate },
      ...s.policy.guard.map((dataset, i) => ({ set: `guard:${i}`, dataset })),
    ];
    const explicit = s.admission.map((ref) => selected(store, ref));
    const admission = datasets.map(({ set, dataset }) => {
      const matches = (snapshot: Snapshot) =>
        gateBenchmark(snapshot.job) === dataset.benchmark &&
        snapshot.job.taskFile?.sha256 === dataset.tasks.sha256 &&
        snapshot.report.metric === (dataset.metric ?? s.policy.metric) &&
        snapshot.job.revisions[snapshot.method]?.revision === initial.revision;
      const candidates = explicit.length
        ? explicit.filter(matches)
        : automaticCandidates().filter(matches);
      requireValue(
        candidates.length === 1,
        `${s.id}/${set} needs one explicit initial-revision admission report; found ${candidates.length}. Run the baseline first or select its exact report.`,
      );
      const evidence = candidates[0];
      requireValue(evidence, "admission baseline missing");
      checkReport(evidence);
      requireValue(
        evidence.job.taskFile?.frozen?.partition === "gate" &&
          time(evidence.report.createdAt) <= time(createdAt),
        "admission baseline must use the frozen gate partition before plan creation",
      );
      return { set, evidence };
    });
    requireValue(
      !explicit.length || explicit.length === admission.length,
      "admission references must cover each gate/guard exactly once",
    );
    return { id: s.id, evidence: selected(store, s.template), admission };
  });
  const finals = input.finals.map((s) => ({ id: s.id, evidence: selected(store, s.baseline) }));
  for (const { id, evidence } of finals)
    requireValue(
      validTaskCount(evidence) === evidence.job.spec.tasks.length,
      `${id}: final baseline requires valid evaluations for every planned task and seed; repair or rerun the baseline before freezing`,
    );
  unique(
    stages.map((s) => gateBenchmark(s.evidence.job)),
    "training benchmark; use one fixed dose per benchmark",
  );
  for (const { id, evidence } of [...stages, ...finals]) {
    requireValue(
      evidence.job.revisions[evidence.method]?.revision === initial.revision,
      "all templates and final baselines must use the common initial revision",
    );
    requireValue(
      time(evidence.report.createdAt) <= time(createdAt),
      "template report is from the future",
    );
    const role = stages.some((s) => s.id === id && s.evidence === evidence) ? "evolve" : "final";
    requireValue(
      evidence.job.taskFile?.frozen?.partition === role,
      `${role} template must use its frozen E1 partition`,
    );
  }
  for (const stage of input.stages) {
    const training = stages.find((s) => s.id === stage.id)?.evidence;
    requireValue(training, "stage template is missing");
    requireValue(
      stage.policy.final.length === 0,
      "stage admission policies must not include final datasets",
    );
    requireValue(
      stage.policy.gate.benchmark === gateBenchmark(training.job),
      "stage policy targets a different benchmark",
    );
    for (const dataset of [stage.policy.gate, ...stage.policy.guard]) {
      const matched = stages.find((s) => gateBenchmark(s.evidence.job) === dataset.benchmark);
      requireValue(
        matched &&
          dataset.tasks.sha256 ===
            matched.evidence.job.taskFile?.frozen?.manifest.files.gate.sha256,
        "admission and guard tasks must use frozen gate partitions of the declared benchmarks",
      );
    }
    requireValue(
      stage.tokens >= input.editor.tokens,
      "stage budget must cover one editor reservation",
    );
  }
  for (const final of finals)
    for (const training of stages) {
      if (gateBenchmark(final.evidence.job) !== gateBenchmark(training.evidence.job)) continue;
      requireValue(
        same(
          final.evidence.job.taskFile?.frozen?.manifest,
          training.evidence.job.taskFile?.frozen?.manifest,
        ),
        "same-family final and training tasks must share the frozen split",
      );
      requireValue(
        !final.evidence.job.spec.tasks.some((t) => training.evidence.job.spec.tasks.includes(t)),
        "final tasks overlap training",
      );
    }
  const frozen = { input, initial, stages, finals };
  const plan = CurriculumPlan.parse({
    id: newId(),
    createdAt,
    digest: contentDigest(frozen),
    ...frozen,
  });
  store.addCurriculum(plan);
  return plan;
}

function chainRows(rows: CurriculumEvidence[], order: string, replicate: number) {
  return rows.filter((r) => r.input.order === order && r.input.replicate === replicate);
}
function currentEvidence(rows: CurriculumEvidence[]) {
  const superseded = new Set(rows.flatMap((r) => (r.input.supersedes ? [r.input.supersedes] : [])));
  return rows.filter((r) => !superseded.has(r.id));
}
function hasWarmEvidence(row: CurriculumEvidence): boolean {
  return row.runs.some((run) => Boolean(run.spec.warm));
}
function budgetBlockersFor(
  plan: CurriculumPlan,
  rows: CurriculumEvidence[],
  order: CurriculumPlan["input"]["orders"][number],
): CurriculumBudgetBlocker[] {
  if (rows.some(hasWarmEvidence)) return [];
  const blockers: CurriculumBudgetBlocker[] = [];
  for (const row of rows) {
    if (row.input.kind !== "stage") continue;
    const index = row.input.stage;
    const stage = plan.input.stages.find((item) => item.id === order.stages[index]);
    if (stage && row.tokens > stage.tokens)
      blockers.push({
        kind: "stage",
        stage: index,
        stageId: stage.id,
        evidence: [row.id],
        charged: row.tokens,
        limit: stage.tokens,
        excess: row.tokens - stage.tokens,
      });
  }
  const finals = rows.filter((row) => row.input.kind === "final");
  const charged = finals.reduce((sum, row) => sum + row.tokens, 0);
  if (charged > plan.input.finalTokens)
    blockers.push({
      kind: "final",
      stage: null,
      stageId: null,
      evidence: finals.map((row) => row.id),
      charged,
      limit: plan.input.finalTokens,
      excess: charged - plan.input.finalTokens,
    });
  return blockers;
}
function revisionAt(
  plan: CurriculumPlan,
  rows: CurriculumEvidence[],
  revision: string,
): MethodRevision {
  if (revision === plan.initial.revision) return plan.initial;
  for (const row of rows)
    for (const job of row.jobs)
      for (const r of Object.values(job.revisions)) if (r.revision === revision) return r;
  throw new UserError("endpoint revision is missing from frozen evidence");
}
function nextFor(
  plan: CurriculumPlan,
  all: CurriculumEvidence[],
  order: CurriculumPlan["input"]["orders"][number],
  replicate: number,
): CurriculumNext {
  const rows = chainRows(all, order.id, replicate);
  const stages = rows.filter((r) => r.input.kind === "stage");
  const last = stages.at(-1);
  const parent = revisionAt(plan, rows, last?.endpoint ?? plan.initial.revision);
  const stage = order.stages[stages.length];
  const spec = plan.input.stages.find((s) => s.id === stage);
  const template = plan.stages.find((s) => s.id === stage)?.evidence ?? null;
  const warmEvidence = rows.some(hasWarmEvidence);
  const invalidBaseline = !validFinalBaselines(plan);
  const invalidFinal = rows.some((row) => row.input.kind === "final" && !validFinalEvidence(row));
  const budgetBlockers = budgetBlockersFor(plan, rows, order);
  const blocked = invalidBaseline || warmEvidence || invalidFinal || rows.some((s) => !s.complete);
  const allClosed =
    all.filter((r) => r.input.kind === "stage" && r.complete && !hasWarmEvidence(r)).length ===
    plan.input.orders.length * plan.input.replicates * plan.input.stages.length;
  const pendingJobs = new Set(rows.flatMap((row) => row.pendingJobs));
  const unknownRuns = new Set(rows.flatMap((row) => row.unknownRuns));
  const stoppedEarly = rows.some(
    (row) => row.input.kind === "stage" && row.input.stop !== "rounds-complete",
  );
  const overBudget = budgetBlockers.length > 0;
  const reasons = budgetBlockers.map(
    (item) =>
      `${item.kind === "stage" ? `Stage ${item.stageId} (position ${(item.stage ?? 0) + 1})` : "Final evaluations in this chain"}: ${item.charged} recorded tokens exceed the frozen ${item.limit}-token ${item.kind === "stage" ? "limit" : "shared reserve"} by ${item.excess}.`,
  );
  if (overBudget)
    reasons.push(
      "Retained costs already exceed the budget. Waiting, resubmitting unchanged evidence or adding evaluation attempts cannot remove those costs.",
    );
  if (invalidBaseline)
    reasons.push(
      "The frozen final baseline lacks valid evaluations for every planned task and seed. Create a new comparison with a complete baseline; the original plan and evidence remain archived.",
    );
  if (warmEvidence)
    reasons.push(
      "Recorded warm development usage does not provide independent editor evidence or complete costs. Create a new comparison; the original evidence remains archived.",
    );
  if (invalidFinal)
    reasons.push(
      overBudget
        ? "A final report also lacks valid evaluations for every planned task and seed. Repairing evaluation validity does not remove earlier attempts or their charged costs."
        : "A final report lacks valid evaluations for every planned task and seed. Attach an append-only correction with the same endpoint and frozen conditions; previous attempts and their costs remain recorded.",
    );
  if (pendingJobs.size)
    reasons.push(
      `${pendingJobs.size} declared job(s) are still pending; their costs are not complete.${overBudget ? " Known charges already exceed the budget." : " Wait for completion before correcting eligible incomplete evidence."}`,
    );
  if (unknownRuns.size)
    reasons.push(
      `${unknownRuns.size} Run(s) have unknown usage; recorded tokens are only a known lower bound.${overBudget ? " That lower bound already exceeds the budget." : " Resolve the missing usage before correcting eligible incomplete evidence."}`,
    );
  if (stoppedEarly)
    reasons.push(
      `A practice stage was recorded with an early-stop reason rather than rounds-complete.${overBudget ? " Additional rounds cannot repair the budget excess." : " An eligible correction must retain every previously assessed round and charged attempt."}`,
    );
  if (blocked && !reasons.length)
    reasons.push(
      "Round or cost accounting is incomplete. Attach an eligible correction before continuing; the original evidence remains archived.",
    );
  if (!blocked && !spec && !allClosed)
    reasons.push(
      "Wait until every order and replicate has closed its training stages before final evaluation.",
    );
  return {
    order: order.id,
    replicate,
    parent,
    status: blocked
      ? "blocked"
      : spec
        ? "stage"
        : rows.filter((r) => r.input.kind === "final").length === plan.input.finals.length
          ? "done"
          : allClosed
            ? "final"
            : "blocked",
    stage: spec ? stages.length : null,
    benchmark: template ? gateBenchmark(template.job) : null,
    template,
    policy: spec?.policy ?? null,
    rounds: spec?.rounds ?? 0,
    tokens: spec?.tokens ?? plan.input.finalTokens,
    budgetBlockers,
    reasons,
    instructions: overBudget
      ? [
          "Create a new comparison with an appropriate frozen budget if more experiments are needed; preserve this plan and its evidence.",
          "Only if underlying usage is demonstrably incorrect, repair it and append a correction to an already eligible record. Complete valid records remain frozen; unchanged resubmission does not reduce costs.",
        ]
      : spec
        ? [
            `Continue from exact revision ${parent.revision}; retain its exact bundle.`,
            "Run the current parent on this stage's frozen evolve tasks using the template conditions and --expect-revision. Reuse historical evidence only when revision and conditions match.",
            "Use the isolated orbit-evolve editor with the frozen editor model/effort and evolve-only failure export. Inspect its candidate and retain its Run.",
            "Evaluate each candidate with the frozen stage gate/guards; only accept advances the parent. Retain rejected and insufficient candidates, failed attempts and costs.",
            "Record the stage's editor Runs, training report selections and gate IDs after all rounds. No model call is started by this plan.",
          ]
        : [
            "Evaluate the saved endpoint on every common frozen final dataset after all chains close. Submit exact immutable report references; final scores never feed back into editing.",
          ],
  };
}

function boundedJson(file: string) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    requireValue(
      stat.isFile() && stat.size <= 16 * 1024 * 1024,
      "editor evidence file is not bounded regular JSON",
    );
    return JSON.parse(readFileSync(fd, "utf8")) as unknown;
  } finally {
    closeSync(fd);
  }
}
function editorArtifacts(
  paths: OrbitPaths,
  editor: Run,
  parent: MethodRevision,
  child: MethodRevision,
  trialIds: Set<string>,
) {
  const mount = editor.spec.mounts[0];
  requireValue(
    !editor.remote &&
      editor.spec.backend === "docker" &&
      !editor.spec.hostNetwork &&
      !editor.spec.project &&
      !editor.spec.root &&
      !editor.spec.agentBundle &&
      editor.spec.mounts.length === 1 &&
      mount?.mode === "ro" &&
      mount.target === "/evolve-input" &&
      mount.source,
    "editor must use the existing isolated local V3 Run",
  );
  requireValue(
    inspectBundle(join(mount.source, "parent"), undefined, { confined: true }).digest ===
      parent.basis.bundleDigest,
    "editor input parent differs from continued revision",
  );
  const output = runDirs(paths, editor.id).output;
  const candidate = join(output, "bundle");
  const inside = relative(realpathSync(output), realpathSync(candidate));
  requireValue(
    inside !== ".." && !inside.startsWith(`..${sep}`),
    "editor bundle leaves its output",
  );
  requireValue(
    inspectBundle(candidate, undefined, { confined: true }).digest === child.basis.bundleDigest,
    "editor output bundle differs from evaluated candidate",
  );
  const manifest = TrajectoryExportManifest.parse(
    boundedJson(join(mount.source, "evidence", "manifest.json")),
  );
  const contexts = manifest.entries.flatMap((e) => e.contexts);
  requireValue(
    contexts.length &&
      same([...new Set(contexts.map((c) => c.trial))].sort(), [...trialIds].sort()),
    "editor manifest provenance differs from candidate lineage",
  );
  requireValue(
    contexts.every(
      (c) =>
        c.revision === parent.revision && c.phase === "solve" && c.outcome?.evaluation === "valid",
    ),
    "editor manifest is not valid parent solve evidence",
  );
  const config = boundedJson(join(mount.source, "editor.json")) as {
    model?: string;
    effort?: string;
  };
  requireValue(
    config.model === editor.spec.tags["editor-model"] &&
      config.effort === editor.spec.tags["editor-effort"],
    "editor config differs from submitted metadata",
  );
}

export function recordCurriculumEvidence(
  store: Store,
  paths: OrbitPaths,
  id: string,
  raw: unknown,
): CurriculumEvidence {
  const input = CurriculumEvidenceInput.parse(raw);
  return store.tx(() => {
    const plan = planOf(store, id);
    const allHistory = store.curriculumEvidence(id);
    const active = currentEvidence(allHistory);
    const replaced = input.supersedes ? active.find((r) => r.id === input.supersedes) : null;
    const replaceInvalidFinal = replaced?.input.kind === "final" && !validFinalEvidence(replaced);
    if (input.supersedes) {
      requireValue(
        replaced &&
          (!replaced.complete || replaceInvalidFinal) &&
          replaced.input.order === input.order &&
          replaced.input.replicate === input.replicate &&
          replaced.input.kind === input.kind,
        "only incomplete accounting or an invalid final report in the same chain can be corrected",
      );
      requireValue(
        input.kind === "final" ||
          !active.some(
            (r) =>
              r.input.order === input.order &&
              r.input.replicate === input.replicate &&
              time(r.createdAt) > time(replaced.createdAt),
          ),
        "cannot correct evidence after later chain evidence",
      );
      if (input.kind === "stage" && replaced.input.kind === "stage")
        requireValue(
          input.stage === replaced.input.stage &&
            same(input.rounds.slice(0, replaced.input.rounds.length), replaced.input.rounds),
          "a correction must retain every previously assessed round",
        );
      if (input.kind === "final" && replaced.input.kind === "final")
        requireValue(
          input.dataset === replaced.input.dataset &&
            (replaceInvalidFinal || same(input.report, replaced.input.report)),
          "a correction must retain its final dataset and cannot replace a valid final report",
        );
    }
    const history = active.filter((r) => r.id !== replaced?.id);
    const order = plan.input.orders.find((o) => o.id === input.order);
    requireValue(order && input.replicate <= plan.input.replicates, "unknown order or replicate");
    const next = nextFor(
      plan,
      replaced && input.kind === "final"
        ? history.filter((row) => row.input.kind === "stage")
        : history,
      order,
      input.replicate,
    );
    requireValue(
      next.status !== "blocked" && next.status !== "done",
      next.reasons[0] ?? "chain is already complete",
    );
    const rows = chainRows(history, input.order, input.replicate);
    const jobs = new Map<string, BenchJob>(
      (replaced?.jobs ?? []).map((job) => [job.id, store.getJob(job.id) ?? job]),
    );
    const reports = new Map<string, BenchReport>(
      (replaced?.reports ?? []).map((report) => [`${report.jobId}@${report.revision}`, report]),
    );
    const gates: GateRecord[] = [];
    const runIds = new Set(input.extraRuns);
    for (const run of replaced?.runs ?? []) runIds.add(run.id);
    for (const run of replaced?.unknownRuns ?? []) runIds.add(run);
    const include = (s: Snapshot) => {
      jobs.set(s.job.id, s.job);
      reports.set(`${s.report.jobId}@${s.report.revision}`, s.report);
    };
    for (const jobId of input.extraJobs) {
      const job = store.getJob(jobId);
      requireValue(job, "extra job is unavailable");
      jobs.set(jobId, job);
    }
    let endpoint = next.parent;
    let accepted = 0;
    let complete = true;
    let ended = time(rows.at(-1)?.createdAt ?? plan.createdAt);
    if (input.kind === "stage") {
      requireValue(
        next.status === "stage" && input.stage === next.stage && next.template && next.policy,
        "record the next stage in the frozen order",
      );
      const stage = plan.input.stages.find((s) => s.id === order.stages[input.stage]);
      requireValue(stage, "stage is missing from the frozen plan");
      requireValue(input.rounds.length <= stage.rounds, "stage round budget exceeded");
      requireValue(
        input.stop !== "rounds-complete" || input.rounds.length === stage.rounds,
        "all frozen rounds need RSI evidence",
      );
      requireValue(
        input.rounds.length > 0 ||
          input.extraRuns.length > 0 ||
          input.stop === "budget" ||
          input.stop === "user-stop",
        "an empty stage is not an evolution attempt",
      );
      for (const round of input.rounds) {
        requireValue(
          !history.some(
            (h) =>
              h.input.kind === "stage" &&
              h.input.rounds.some((r) => r.editorRun === round.editorRun || r.gate === round.gate),
          ),
          "editor or gate evidence already belongs to another stage",
        );
        requireValue(
          !input.rounds
            .slice(0, input.rounds.indexOf(round))
            .some((r) => r.editorRun === round.editorRun),
          "duplicate editor Run",
        );
        runIds.add(round.editorRun);
        const editor = store.getRun(round.editorRun);
        requireValue(
          editor &&
            editor.state === "succeeded" &&
            editor.cleanup === "done" &&
            time(editor.createdAt) >= ended,
          "editor must succeed after the preceding stage or round",
        );
        requireValue(
          !editor.spec.warm,
          "warm development environments cannot be formal editor Runs",
        );
        requireValue(
          editor.spec.tags["evolve-parent"] === endpoint.revision &&
            editor.spec.tags["editor-model"] === plan.input.editor.model &&
            editor.spec.tags["editor-effort"] === plan.input.editor.effort,
          "editor parent/model/effort differs from the frozen continuation",
        );
        requireValue(
          editor.tokens?.input != null &&
            editor.tokens.output != null &&
            editor.tokens.input + editor.tokens.output <= plan.input.editor.tokens,
          "editor usage is unknown or over its reservation",
        );
        const training = round.training.map((ref) => selected(store, ref));
        requireValue(
          training.some((s) => s.job.id === editor.spec.tags["evolve-job"]),
          "editor training job is not declared",
        );
        for (const s of training) {
          requireValue(
            same(condition(s), condition(next.template)) &&
              s.job.revisions[s.method]?.revision === endpoint.revision,
            "training must use this benchmark's frozen tasks/conditions and the preceding endpoint",
          );
          requireValue(
            time(s.report.createdAt) <= time(editor.createdAt),
            "training report follows the editor",
          );
          include(s);
        }
        const record = store.getGate(round.gate);
        requireValue(
          record && record.mode === "promotion" && same(record.policy, next.policy),
          "gate must use the frozen stage admission policy",
        );
        const verdict = gate(
          record.verdict.inputs.parent,
          record.verdict.inputs.child,
          record.policy,
          record.evidence,
          record.mode,
        );
        requireValue(
          same(verdict, record.verdict) && verdict.inputs.parent === endpoint.revision,
          "gate does not continue the preceding endpoint",
        );
        requireValue(
          time(record.createdAt) >= time(editor.endedAt) &&
            verdict.inputs.taskSets.every((s) => !s.excluded.length),
          "gate chronology or held-out provenance is invalid",
        );
        const candidate = record.evidence.jobs
          .flatMap((j) => Object.values(j.revisions))
          .find((r) => r.revision === verdict.inputs.child);
        requireValue(
          candidate && same(basis(candidate), basis(plan.initial)),
          "candidate changes the frozen subject conditions",
        );
        const informed = new Set(
          record.evidence.jobs.flatMap((job) =>
            Object.entries(job.revisions)
              .filter(([, r]) => r.revision === candidate.revision)
              .flatMap(([method]) => job.spec.lineage[method]?.informedBy ?? []),
          ),
        );
        requireValue(
          informed.size > 0 &&
            [...informed].every((trial) =>
              training.some((s) =>
                checkReport(s).entries.some((e) => e.trial === trial && e.evaluation === "valid"),
              ),
            ),
          "candidate must learn from declared valid evolve trials",
        );
        editorArtifacts(paths, editor, endpoint, candidate, informed);
        for (const selection of record.evidence.selections)
          for (const side of ["parent", "child"] as const) {
            const ref = selection[side];
            const job = record.evidence.jobs.find((j) => j.id === ref.job);
            const report = record.evidence.reports.find(
              (r) => r.jobId === ref.job && r.revision === ref.revision,
            );
            requireValue(job && report, "selected gate report is unavailable");
            const frozenAdmission = plan.stages
              .find((s) => s.id === stage.id)
              ?.admission.find((s) => s.set === selection.set)?.evidence;
            requireValue(
              frozenAdmission &&
                same(condition({ job, report, method: ref.method }), condition(frozenAdmission)),
              "admission execution conditions changed from the frozen baseline",
            );
            if (side === "child")
              requireValue(
                time(job.createdAt) >= time(editor.endedAt),
                "candidate evaluation preceded its editor",
              );
            include({ job, report, method: ref.method });
          }
        gates.push(record);
        ended = time(record.createdAt);
        if (verdict.decision === "accept") {
          endpoint = candidate;
          accepted++;
        }
      }
      complete = input.stop === "rounds-complete";
    } else {
      requireValue(next.status === "final", "finish every training order before final evaluation");
      requireValue(
        !rows.some((r) => r.input.kind === "final" && r.input.dataset === input.dataset),
        "final dataset already recorded",
      );
      const template = plan.finals.find((f) => f.id === input.dataset)?.evidence;
      requireValue(template, "unknown final dataset");
      const result = selected(store, input.report);
      requireValue(
        result.job.revisions[result.method]?.revision === endpoint.revision &&
          same(condition(result), condition(template)),
        "final report differs from the endpoint or common frozen conditions",
      );
      const baseline = plan.input.finals.find((f) => f.id === input.dataset)?.baseline;
      requireValue(baseline, "final baseline is missing");
      const reused = refKey(input.report) === refKey(baseline);
      const allClosed = Math.max(
        ...history.filter((r) => r.input.kind === "stage").map((r) => time(r.createdAt)),
      );
      requireValue(
        reused
          ? endpoint.revision === plan.initial.revision
          : time(result.job.createdAt) >= allClosed,
        "final evaluation started before every training chain closed",
      );
      if (!reused)
        requireValue(
          !checkReport(template).entries.some((a) =>
            checkReport(result).entries.some(
              (b) => a.trial === b.trial || (a.solveRunId && a.solveRunId === b.solveRunId),
            ),
          ),
          "final attempts reuse baseline executions",
        );
      if (!reused)
        for (const previous of allHistory.filter(
          (r) =>
            r.input.kind === "final" &&
            !(
              replaced &&
              r.input.order === input.order &&
              r.input.replicate === input.replicate &&
              r.input.dataset === input.dataset
            ),
        )) {
          const previousRef = previous.input.kind === "final" ? previous.input.report : null;
          if (!previousRef) continue;
          const previousReport = previous.reports.find(
            (r) => r.jobId === previousRef.job && r.revision === previousRef.revision,
          );
          const previousMethod = previousReport?.methods.find(
            (m) => m.method === previousRef.method,
          );
          requireValue(
            !previousMethod?.entries.some((a) =>
              checkReport(result).entries.some(
                (b) => a.trial === b.trial || (a.solveRunId && a.solveRunId === b.solveRunId),
              ),
            ),
            "final executions cannot be reused across orders or replicates",
          );
        }
      include(result);
    }
    const pendingJobs: string[] = [];
    for (const job of jobs.values()) {
      const current = store.getJob(job.id) ?? job;
      const trials = store.trials(job.id);
      jobs.set(job.id, current);
      if (
        (current.state !== "done" && current.state !== "cancelled") ||
        trials.some((trial) => trial.state !== "done") ||
        (current.state !== "cancelled" &&
          !trials.length &&
          ![...reports.values()].some((r) => r.jobId === job.id))
      )
        pendingJobs.push(job.id);
      for (const trial of trials) for (const run of trialRunIds(trial)) runIds.add(run);
    }
    for (const report of reports.values())
      for (const method of report.methods) {
        for (const cost of method.costs ?? []) {
          runIds.add(cost.run);
        }
      }
    const previouslyCharged = new Set(history.flatMap((r) => r.runs.map((run) => run.id)));
    const runs: Run[] = [];
    const unknownRuns: string[] = [];
    let tokens = 0;
    for (const runId of runIds) {
      const run = store.getRun(runId);
      if (!run) {
        unknownRuns.push(runId);
        continue;
      }
      const chargeable =
        time(run.createdAt) >= time(plan.createdAt) && !previouslyCharged.has(runId);
      if (chargeable) runs.push(run);
      if (!isTerminal(run.state) || run.cleanup !== "done") {
        unknownRuns.push(runId);
        continue;
      }
      if (run.spec.warm) {
        unknownRuns.push(runId);
        continue;
      }
      if (!chargeable) continue;
      if (run.tokens?.input != null && run.tokens.output != null)
        tokens += run.tokens.input + run.tokens.output;
      else if (run.spec.auth || run.spec.agent) unknownRuns.push(runId);
    }
    const budget = input.kind === "stage" ? next.tokens : plan.input.finalTokens;
    const finalPrior =
      input.kind === "final"
        ? rows.filter((r) => r.input.kind === "final").reduce((sum, r) => sum + r.tokens, 0)
        : 0;
    complete &&=
      pendingJobs.length === 0 && unknownRuns.length === 0 && tokens + finalPrior <= budget;
    const result = CurriculumEvidence.parse({
      id: newId(),
      curriculum: id,
      createdAt: nowIso(),
      input,
      parent: next.parent.revision,
      endpoint: endpoint.revision,
      accepted,
      tokens,
      unknownRuns,
      pendingJobs,
      complete,
      jobs: [...jobs.values()],
      reports: [...reports.values()],
      gates,
      runs,
    });
    store.addCurriculumEvidence(result);
    return result;
  });
}

function means(s: Snapshot) {
  const entries = checkReport(s).entries;
  return new Map(
    s.job.spec.tasks.flatMap((task) => {
      const rows = entries.filter((e) => e.task === task);
      return rows.length === (s.job.spec.seeds ?? 1) &&
        rows.every((e) => e.evaluation === "valid" && e.value !== null)
        ? [
            [
              task,
              {
                mean: rows.reduce((sum, e) => sum + (e.value ?? 0), 0) / rows.length,
                n: rows.length,
              },
            ] as const,
          ]
        : [];
    }),
  );
}
export function curriculumView(store: Store, id: string): CurriculumView {
  const plan = planOf(store, id);
  const history = store.curriculumEvidence(id);
  const evidence = currentEvidence(history);
  const next = plan.input.orders.flatMap((order) =>
    Array.from({ length: plan.input.replicates }, (_, n) => nextFor(plan, evidence, order, n + 1)),
  );
  const invalidBaseline = !validFinalBaselines(plan);
  const comparison = next.flatMap((chain) =>
    plan.finals.map((final) => {
      const warmEvidence = chainRows(evidence, chain.order, chain.replicate).some(hasWarmEvidence);
      const row = evidence.find(
        (r) =>
          r.input.kind === "final" &&
          r.input.order === chain.order &&
          r.input.replicate === chain.replicate &&
          r.input.dataset === final.id,
      );
      const ref = row?.input.kind === "final" ? row.input.report : null;
      const job = row?.jobs.find((j) => j.id === ref?.job);
      const report = row?.reports.find((r) => r.jobId === ref?.job && r.revision === ref?.revision);
      const result = ref && job && report ? { job, report, method: ref.method } : null;
      const baselineRef = plan.input.finals.find((f) => f.id === final.id)?.baseline;
      const unchanged = Boolean(
        result && ref && baselineRef && refKey(ref) === refKey(baselineRef),
      );
      const a = means(final.evidence),
        b = result ? means(result) : new Map();
      const diff =
        result && !unchanged && !warmEvidence && !invalidBaseline ? pairedDiff(a, b) : null;
      const status =
        warmEvidence || invalidBaseline
          ? ("incomplete" as const)
          : !result
            ? ("not_run" as const)
            : row && !row.complete
              ? ("incomplete" as const)
              : unchanged
                ? ("unchanged" as const)
                : diff?.tasks === final.evidence.job.spec.tasks.length && row?.complete
                  ? ("measured" as const)
                  : ("incomplete" as const);
      return {
        order: chain.order,
        replicate: chain.replicate,
        dataset: final.id,
        benchmark: gateBenchmark(final.evidence.job),
        metric: final.evidence.report.metric,
        endpoint: chain.parent.revision,
        status,
        baseline: aggregate(a),
        result: result ? aggregate(b) : null,
        diff: status === "measured" ? diff : null,
        pairedTasks: diff?.tasks ?? 0,
        plannedTasks: final.evidence.job.spec.tasks.length,
        evidence: row?.id ?? null,
      };
    }),
  );
  return CurriculumView.parse({
    plan,
    evidence,
    superseded: history.filter((r) => !evidence.includes(r)),
    next,
    comparison,
    notes: [
      ...(invalidBaseline
        ? [
            "A historical frozen final baseline has incomplete valid coverage. The plan and evidence are preserved, but this comparison cannot continue or claim complete final results; create a new comparison.",
          ]
        : []),
      ...(evidence.some(hasWarmEvidence)
        ? [
            "Historical warm development records are preserved, but do not satisfy independent editor isolation or complete cost accounting. Affected chains are blocked and their comparisons are incomplete; create a new comparison.",
          ]
        : []),
      "Orders share a starting bundle, benchmark doses and final conditions. Each stage requires isolated editor output and gate evidence; static evaluations alone do not establish RSI.",
      "This is an observational comparison. Task intervals are conditional on each endpoint; they do not establish a causal order effect or treat shared baselines as independent replicates.",
      "All chains share this daemon's gate history and alpha spending. Admission power can therefore depend on submission order; use a separately preregistered study for causal claims.",
      "Final baseline reports were measured before freezing and may have been seen by the operator. They are withheld from the isolated editor; no claim is made that no person has viewed final scores.",
      "Costs cover declared editor/evaluation Runs, with shared Runs charged once. External calls or omitted jobs cannot be inferred. Token reservations are checked after execution, not enforced within model calls.",
      "Editor bundles and manifests are checked against retained local artifacts. This checks consistency, not independent attestation of an operator's prior access to held-outs.",
    ],
  });
}
