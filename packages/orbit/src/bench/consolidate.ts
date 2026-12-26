import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { AuthEntry } from "../auth/index.ts";
import {
  BenchConsolidate,
  type BenchConsolidateInput,
  type BenchConsolidateResult,
  type BenchJob,
  type BenchJobDetail,
  type Benchmark,
  type ExecutionAttempt,
  type Run,
  sampleKey,
  sampleLabel,
  type Trial,
  trialRunIds,
} from "../contracts/index.ts";
import { contentDigest } from "../lib/content-digest.ts";
import { UserError } from "../lib/errors.ts";
import type { AgentFailure } from "../sessions/index.ts";
import { batchConditions } from "./batches.ts";
import { agentFailureIssue, agentFailureKind, shouldCheckAgentFailure } from "./classify.ts";
import { executionCapabilities } from "./library/registry.ts";
import { executionBudget, isValid } from "./summary.ts";
import { taskSetDigest } from "./task-sets.ts";

/** Group of a job's runs, so the run list and notifications see a job as one group. */
export const benchGroup = (jobId: string) => `bench-${jobId}`;

function benchmarkSettings(b: Benchmark) {
  return {
    adapter: b.adapter,
    path: b.path,
    config: b.config,
    env: b.env,
    passEnv: b.passEnv,
    resources: b.resources,
  };
}

export const sameMethodSetup = (a: BenchJob, b: BenchJob) => {
  if (
    a.benchmarkContent?.digest !== b.benchmarkContent?.digest ||
    a.benchmarkContentIssue ||
    b.benchmarkContentIssue
  )
    return false;
  if (!isDeepStrictEqual(a.revisions, b.revisions)) return false;
  if (a.spec.benchmark !== b.spec.benchmark || !isDeepStrictEqual(a.spec.methods, b.spec.methods))
    return false;
  if (!a.benchmarkSnapshot && !b.benchmarkSnapshot) return true;
  return Boolean(
    a.benchmarkSnapshot &&
      b.benchmarkSnapshot &&
      isDeepStrictEqual(
        benchmarkSettings(a.benchmarkSnapshot),
        benchmarkSettings(b.benchmarkSnapshot),
      ) &&
      isDeepStrictEqual(a.source, b.source) &&
      isDeepStrictEqual(
        executionCapabilities(a.capabilities),
        executionCapabilities(b.capabilities),
      ),
  );
};

export function consolidateOptions(id: string, input: BenchConsolidateInput) {
  const f = BenchConsolidate.parse(input);
  if (f.appendTasks && f.pruneInvalid)
    throw new UserError(
      "appendTasks preserves invalid artifacts; do not combine it with pruneInvalid",
    );
  if (f.replaceFailed && f.pruneInvalid)
    throw new UserError(
      "replaceFailed preserves retry artifacts; do not combine it with pruneInvalid",
    );
  const sources = [...new Set(f.sources)];
  if (sources.includes(id)) throw new UserError("target cannot also be a source");
  return { ...f, sources };
}

export function equivalentTransport(a: BenchJob, b: BenchJob, transport: Transport): boolean {
  if (
    a.benchmarkContent?.digest !== b.benchmarkContent?.digest ||
    a.benchmarkContentIssue ||
    b.benchmarkContentIssue
  )
    return false;
  if (!isDeepStrictEqual(a.revisions, b.revisions)) return false;
  if (Boolean(a.benchmarkSnapshot) !== Boolean(b.benchmarkSnapshot)) return false;
  const left = a.benchmarkSnapshot ?? transport.benchmarks.get(a.spec.benchmark);
  const right = b.benchmarkSnapshot ?? transport.benchmarks.get(b.spec.benchmark);
  if (!left || !right || !isDeepStrictEqual(a.source, b.source)) return false;
  if (
    !isDeepStrictEqual(executionCapabilities(a.capabilities), executionCapabilities(b.capabilities))
  )
    return false;
  const env = (v: Record<string, string>) =>
    Object.fromEntries(Object.entries(v).filter(([k]) => !/^(https?|all|no)_proxy$/i.test(k)));
  const benchmark = (v: Benchmark) => ({ ...benchmarkSettings(v), env: env(v.env) });
  if (!isDeepStrictEqual(benchmark(left), benchmark(right))) return false;
  if (a.spec.methods.length !== b.spec.methods.length) return false;
  return a.spec.methods.every((m, i) => {
    const n = b.spec.methods[i];
    if (!n || !isDeepStrictEqual({ ...m, auth: undefined }, { ...n, auth: undefined }))
      return false;
    if (m.auth === n.auth) return true;
    const x = m.auth ? transport.profiles.get(m.auth) : null;
    const y = n.auth ? transport.profiles.get(n.auth) : null;
    if (!x || !y || x.secret !== y.secret) return false;
    const profile = (v: typeof x.profile) => ({
      harness: v.harness,
      kind: v.kind,
      model: v.model,
      baseUrl: v.baseUrl,
      env: env(v.env),
    });
    return isDeepStrictEqual(profile(x.profile), profile(y.profile));
  });
}

export interface Transport {
  benchmarks: ReadonlyMap<string, Benchmark>;
  profiles: ReadonlyMap<string, AuthEntry>;
}

const origin = (t: Trial) => t.source ?? { jobId: t.jobId, trialId: t.id };

function priorAttempt(t: Trial): ExecutionAttempt {
  return {
    source: origin(t),
    solveRunId: t.solveRunId,
    verifyRunId: t.verifyRunId,
    ...(t.batch && { batch: t.batch }),
    ...(t.verification && { verification: t.verification }),
    outcome: t.outcome,
    history: t.history,
  };
}

/** Drop only invalid artifacts. Keep each scoring and attempt in its original position. */
function pruneInvalidRuns(attempt: ExecutionAttempt) {
  for (const h of attempt.history) if (h.outcome.evaluation === "invalid") h.verifyRunId = null;
  if (attempt.outcome?.evaluation === "invalid") {
    attempt.verifyRunId = null;
    if (attempt.history.every((h) => h.outcome.evaluation === "invalid")) attempt.solveRunId = null;
  }
}

export function planConsolidation(input: {
  target: Pick<BenchJobDetail, "job" | "trials">;
  donors: Pick<BenchJobDetail, "job" | "trials">[];
  reportRevisions?: ReadonlyMap<string, number | null>;
  oldRuns: ReadonlyMap<string, Run>;
  failures: ReadonlyMap<string, AgentFailure>;
  flags: BenchConsolidateInput;
  transport?: Transport;
}) {
  if ([input.target, ...input.donors].some((d) => d.job.spec.calibration?.mode === "policy"))
    throw new UserError(
      "policy integration checks must retain their own bounded execution; consolidation is not supported",
    );
  const target = structuredClone(input.target);
  const donors = structuredClone(input.donors);
  const { oldRuns, failures } = input;
  const transport = input.transport ?? { benchmarks: new Map(), profiles: new Map() };
  const id = target.job.id;
  const f = consolidateOptions(id, input.flags);
  const sources = f.sources;
  const all = [target, ...donors];
  const reclassified: BenchConsolidateResult["reclassified"] = [];
  for (const d of all)
    for (const t of d.trials) {
      const failure = t.solveRunId ? failures.get(t.solveRunId) : null;
      const run = t.solveRunId ? oldRuns.get(t.solveRunId) : null;
      if (!failure || !run || !shouldCheckAgentFailure(run)) continue;
      const issue = agentFailureIssue(failure);
      let changed = false;
      // A valid score, or an unknown one (e.g. its verify run was lost), that only measures the setup.
      for (const outcome of [t.outcome, ...t.history.map((h) => h.outcome)]) {
        if (outcome?.evaluation !== "valid" && outcome?.evaluation !== "unknown") continue;
        outcome.evaluation = "invalid";
        outcome.failure = agentFailureKind(failure);
        outcome.issues = [...new Set([...outcome.issues, issue])];
        changed = true;
      }
      if (changed)
        reclassified.push({ job: d.job.id, trial: t.id, task: t.task, kind: failure.kind });
    }
  const newlyInvalid = new Set(reclassified.map((r) => r.trial));
  const key = (t: Trial) => JSON.stringify([t.method, sampleKey(t)]);
  const trials = new Map(target.trials.map((t) => [key(t), structuredClone(t)]));
  const adopted: BenchConsolidateResult["adopted"] = [];
  const adoptedKeys = new Set<string>();
  const taskIds = new Set(target.job.spec.tasks);
  const originalTaskIds = new Set(taskIds);
  const resources = { ...target.job.resources };
  const prompts = target.job.spec.taskPrompts ? { ...target.job.spec.taskPrompts } : undefined;
  let next = target.trials.length;
  const ids = new Set(target.trials.map((t) => t.id));
  for (const d of donors) {
    if (
      (!sameMethodSetup(d.job, target.job) &&
        !(f.allowTransportDifferences && equivalentTransport(target.job, d.job, transport))) ||
      Boolean(d.job.spec.samplePlan) !== Boolean(target.job.spec.samplePlan) ||
      (Boolean(d.job.spec.samplePlan) &&
        !isDeepStrictEqual(d.job.spec.samplePlan, target.job.spec.samplePlan)) ||
      d.job.spec.seeds !== target.job.spec.seeds ||
      d.job.spec.timeoutMin !== target.job.spec.timeoutMin ||
      d.job.spec.batchSize !== target.job.spec.batchSize ||
      !isDeepStrictEqual(d.job.spec.options, target.job.spec.options) ||
      Boolean(d.job.spec.taskPrompts) !== Boolean(prompts) ||
      !isDeepStrictEqual(d.job.metrics, target.job.metrics)
    )
      throw new UserError(`incompatible source job ${d.job.id}`);
    for (const t of d.trials) {
      if (prompts) {
        const prompt = d.job.spec.taskPrompts?.[t.task];
        if (!prompt || (taskIds.has(t.task) && !isDeepStrictEqual(prompts[t.task], prompt)))
          throw new UserError(`incompatible source prompt for ${t.task}`);
        prompts[t.task] = prompt;
      }
      if (adoptedKeys.has(key(t)))
        throw new UserError(
          `duplicate ${originalTaskIds.has(t.task) ? "source" : "appended"} trial ${t.task} / ${t.method} / ${sampleLabel(t)}`,
        );
      const prev = trials.get(key(t));
      if (prev && !isDeepStrictEqual(batchConditions(prev), batchConditions(t)))
        throw new UserError(
          "retry batch prefix or random-stream scope differs from the original attempt",
        );
      if (!prev) {
        if (!f.appendTasks || originalTaskIds.has(t.task))
          throw new UserError(`source trial ${t.id} is not in the target matrix`);
        let newId: string;
        do {
          newId = `${id}.${String(++next).padStart(5, "0")}`;
        } while (ids.has(newId));
        ids.add(newId);
        taskIds.add(t.task);
        const override = d.job.resources?.[t.task];
        if (override) resources[t.task] = override;
        trials.set(key(t), { ...t, source: origin(t), id: newId, jobId: id });
        adopted.push({ task: t.task, sourceJob: d.job.id, sourceTrial: t.id, trial: newId });
        adoptedKeys.add(key(t));
        continue;
      }
      if (!originalTaskIds.has(t.task))
        throw new UserError(`duplicate appended trial ${t.task} / ${t.method} / ${sampleLabel(t)}`);
      const protectedTarget =
        isValid(prev) || prev.history.some((h) => h.outcome.evaluation === "valid");
      const retrySucceeded = t.solveRunId && oldRuns.get(t.solveRunId)?.state === "succeeded";
      const replaceFailed =
        f.replaceFailed &&
        (!prev.batch || !protectedTarget) &&
        retrySucceeded &&
        prev.solveRunId &&
        oldRuns.get(prev.solveRunId)?.state === "failed";
      const retainInvalid =
        f.replaceFailed &&
        !protectedTarget &&
        t.solveRunId &&
        ["succeeded", "failed"].includes(oldRuns.get(t.solveRunId)?.state ?? "") &&
        t.outcome?.evaluation === "invalid" &&
        !t.history.some((h) => h.outcome.evaluation === "valid");
      if (isValid(t) || retainInvalid) {
        if (!isDeepStrictEqual(executionBudget(d.job, t.task), executionBudget(target.job, t.task)))
          throw new UserError(
            `incompatible source job ${d.job.id}: execution budget for ${t.task}`,
          );
        if (f.pruneInvalid && newlyInvalid.has(prev.id))
          throw new UserError(
            `trial ${prev.id} was just reclassified; review it without sources before pruning`,
          );
        if (protectedTarget && !replaceFailed)
          throw new UserError(`refusing to replace valid trial ${prev.id}`);
        trials.set(key(t), {
          ...t,
          source: origin(t),
          id: prev.id,
          jobId: id,
          createdAt: prev.createdAt,
          priorAttempts: [
            ...(prev.priorAttempts ?? []),
            priorAttempt(prev),
            ...(t.priorAttempts ?? []),
          ],
        });
        adopted.push({ task: t.task, sourceJob: d.job.id, sourceTrial: t.id, trial: prev.id });
        adoptedKeys.add(key(t));
      } else if (
        !f.pruneInvalid ||
        newlyInvalid.has(t.id) ||
        t.outcome?.evaluation !== "invalid" ||
        t.history.some((h) => h.outcome.evaluation !== "invalid") ||
        t.priorAttempts?.some(
          (attempt) =>
            attempt.outcome?.evaluation !== "invalid" ||
            attempt.history.some((h) => h.outcome.evaluation !== "invalid"),
        )
      ) {
        throw new UserError(`source trial ${t.id} has no valid result to adopt`);
      }
    }
  }
  if (f.pruneInvalid) {
    const solveOwners = (rows: Iterable<Trial>) => {
      const owners = new Map<string, Set<string>>();
      for (const trial of rows) {
        const member = key(trial);
        for (const { solveRunId } of [trial, ...(trial.priorAttempts ?? [])]) {
          if (!solveRunId) continue;
          const members = owners.get(solveRunId) ?? new Set<string>();
          members.add(member);
          owners.set(solveRunId, members);
        }
      }
      return owners;
    };
    const before = solveOwners(all.flatMap((detail) => detail.trials));
    for (const t of trials.values()) {
      if (newlyInvalid.has(t.id)) continue;
      pruneInvalidRuns(t);
      for (const attempt of t.priorAttempts ?? []) pruneInvalidRuns(attempt);
    }
    for (const [run, members] of solveOwners(trials.values())) {
      const original = before.get(run);
      if (original && [...original].some((member) => !members.has(member)))
        throw new UserError(`refusing to prune only part of shared Solve ${run}`);
    }
  }
  const retained = new Set([...trials.values()].flatMap(trialRunIds));
  const removedRuns = [...oldRuns.keys()].filter((rid) => !retained.has(rid));
  // A rescore can keep every adoption and deletion ID. Pin the original attempts and
  // verdicts too, including jobs that do not yet have a published report.
  const results = [input.target, ...input.donors]
    .map(({ job, trials }) => ({
      id: job.id,
      revision: input.reportRevisions?.get(job.id) ?? null,
      pending: job.reportDue,
      trials: trials.map(contentDigest).sort(),
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
  const digest = createHash("sha256")
    .update(
      JSON.stringify({
        target: id,
        results,
        adopted: [...adopted].sort((a, b) => a.trial.localeCompare(b.trial)),
        reclassified: [...reclassified].sort((a, b) => a.trial.localeCompare(b.trial)),
        removedRuns: [...removedRuns].sort(),
        removedJobs: [...sources].sort(),
      }),
    )
    .digest("hex");
  if (!f.dryRun && f.expect !== undefined && f.expect !== digest)
    throw new UserError("plan changed since preview; preview again");
  const out: BenchConsolidateResult = {
    digest,
    dryRun: f.dryRun,
    adopted,
    reclassified,
    removedJobs: sources,
    removedRuns,
    leftovers: [],
  };
  const moved: Run[] = [];
  const movedIds = new Set(target.trials.flatMap(trialRunIds));
  const byId = new Map([...trials.values()].map((t) => [t.id, t]));
  const benchmarks = new Map(donors.map((d) => [d.job.id, d.job.spec.benchmark]));
  for (const a of adopted) {
    const t = byId.get(a.trial) as Trial;
    for (const rid of trialRunIds(t)) {
      if (movedIds.has(rid)) continue;
      movedIds.add(rid);
      const r = structuredClone(oldRuns.get(rid) as Run);
      r.folder = target.job.folder;
      r.spec.group = benchGroup(id);
      r.spec.tags = {
        ...r.spec.tags,
        ...(t.sampleRef
          ? {
              execution_trial:
                r.spec.tags.execution_trial ??
                r.spec.tags.source_trial ??
                r.spec.tags.trial ??
                a.sourceTrial,
            }
          : {}),
        job: id,
        trial: t.id,
        source_job: r.spec.tags.source_job ?? a.sourceJob,
        source_trial: r.spec.tags.source_trial ?? a.sourceTrial,
        source_benchmark: r.spec.tags.source_benchmark ?? benchmarks.get(a.sourceJob) ?? "",
      };
      r.note = [
        r.note,
        `Consolidated from ${a.sourceJob} / ${a.sourceTrial}; run ID and artifacts retained.`,
      ]
        .filter(Boolean)
        .join("\n");
      moved.push(r);
    }
  }
  const previousTaskSet = taskSetDigest(target.job.spec.tasks);
  const taskSet = taskSetDigest(taskIds);
  const appended = taskSet !== previousTaskSet;
  if (target.job.taskFile && appended)
    throw new UserError(
      "cannot append tasks to a job submitted from a task file; submit a new job",
    );
  const job = {
    ...target.job,
    ...(appended && !target.job.submittedTaskSet ? { submittedTaskSet: previousTaskSet } : {}),
    ...(target.job.taskSet !== undefined || appended ? { taskSet } : {}),
    spec: { ...target.job.spec, tasks: [...taskIds], ...(prompts && { taskPrompts: prompts }) },
    resources: Object.keys(resources).length ? resources : null,
    state: "done" as const,
    endedAt:
      [...trials.values()]
        .map((t) => t.endedAt)
        .filter((x): x is string => !!x)
        .sort()
        .at(-1) ?? target.job.endedAt,
  };
  return { ...out, job, trials: [...trials.values()], moved };
}
