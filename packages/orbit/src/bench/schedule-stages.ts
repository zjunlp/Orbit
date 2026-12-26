import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type {
  BenchJobSpec,
  Run,
  RunEvent,
  ScheduleRun,
  ScheduleSpan,
  Trial,
} from "../contracts/index.ts";
import { SchedulingPolicy } from "../contracts/index.ts";
import type { ScheduleWait } from "../contracts/schedule-trace.ts";
import { outputFile, readEvidence } from "../records/index.ts";
import { timelineRun } from "./timeline.ts";

// Diagnostic text can contain node names, devices or other Run IDs. Export only the gate.
function gate(message: string): ScheduleWait["reason"] {
  if (/^waiting for \d+ starting run\(s\)/.test(message)) return "starting";
  if (message.startsWith("waiting for Docker concurrency (")) return "concurrency";
  if (message.startsWith("waiting for static-split chain ")) return "quota";
  if (message.startsWith("waiting for CPUs (")) return "cpu";
  if (message.startsWith("waiting for memory (")) return "memory";
  if (/^waiting for (GPUs|GPU memory) \(/.test(message)) return "gpu";
  return "other";
}

function evaluation(runId: string, trial: Trial) {
  for (const attempt of [trial, ...(trial.priorAttempts ?? [])]) {
    if (attempt.solveRunId === runId || attempt.verifyRunId === runId)
      return attempt.outcome?.evaluation;
    const prior = attempt.history?.find((item) => item.verifyRunId === runId);
    if (prior) return prior.outcome.evaluation;
  }
}

function result(run: Run, trials: Trial[]) {
  if (
    run.state === "failed" &&
    (run.stopRequested === "timeout" || run.reason?.startsWith("timeout after "))
  )
    return "timeout";
  if (run.state !== "succeeded") return run.state;
  const outcomes = new Set(trials.map((trial) => evaluation(run.id, trial)));
  if (outcomes.has("invalid")) return outcomes.size === 1 ? "invalid" : "mixed";
  return run.state;
}

export type ScheduleJob = { id: string; spec: Pick<BenchJobSpec, "benchmark" | "workload"> };

export function enrichScheduleRun(
  row: ScheduleRun,
  run: Run,
  events: RunEvent[],
  trials: Trial[],
  job: ScheduleJob,
  snapshot: number,
) {
  row.benchmark = job.spec.benchmark;
  const workload = run.spec.workload ?? job.spec.workload;
  const methods = new Set(trials.map((t) => t.method));
  const names = [workload?.chain, workload?.batch, ...methods];
  const tokens = names.flatMap((name) => name?.toUpperCase().split(/[._-]/) ?? []);
  const rsi = new Set(tokens.filter((token) => /^(DGM|RRSI|GEPA|OPRO)$/.test(token)));
  const method = rsi.size === 1 ? [...rsi][0] : methods.size === 1 ? [...methods][0] : undefined;
  if (method) row.method = method;
  if (workload?.progress) row.round = workload.progress.rounds;
  if (!row.policy && events.some((e) => e.kind === "scheduling")) {
    const policy = timelineRun(run, events, trials).scheduling?.policy;
    if (policy) row.policy = policy;
  }
  if (!row.policy) {
    const configured = SchedulingPolicy.safeParse(
      events.find((e) => e.runId === run.id && e.kind === "scheduling_policy")?.message,
    );
    if (configured.success) row.policy = configured.data;
  }
  row.result = result(run, trials);

  const endMs = row.leasedMs ?? row.cancelledMs ?? snapshot;
  const changes = events
    .filter((e) => e.runId === run.id && e.kind === "waiting")
    .map((e) => ({ startMs: Date.parse(e.at), reason: gate(e.message) }))
    .filter((e) => row.submittedMs <= e.startMs && e.startMs < endMs)
    .sort((a, b) => a.startMs - b.startMs);
  const waits: ScheduleWait[] = [];
  for (const [i, change] of changes.entries()) {
    const until = changes[i + 1]?.startMs ?? endMs;
    if (change.startMs === until) continue;
    const last = waits.at(-1);
    if (last && last.reason === change.reason) last.endMs = until;
    else waits.push({ ...change, endMs: until });
  }
  if (waits.length) row.waits = waits;
}

const timestamp = z.iso
  .datetime({ offset: true })
  .transform(Date.parse)
  .pipe(z.int().nonnegative());
const interval = z.object({ started_at: timestamp, finished_at: timestamp });
const phase = z.object({
  agent_execution: interval.nullish(),
  verifier: interval.nullish(),
  exception_info: z.object({ exception_type: z.string() }).nullish(),
});
const harbor = phase.extend({
  schema_version: z.literal(1).optional(),
  trial_name: z.string(),
  environment_setup: interval.nullish(),
  agent_setup: interval.nullish(),
  step_results: z.array(phase).max(256).nullish(),
});
const summary = z.object({
  schema: z.literal("orbit.harbor-trial/1"),
  trialName: z.string(),
  agentCollections: z
    .array(z.object({ startMs: z.int(), endMs: z.int(), copied: z.boolean() }))
    .max(256)
    .optional(),
});

// Read only the bounded official records within this Run's own output directory.
async function evidence(root: string, trial: string, file: string): Promise<unknown> {
  const f = await outputFile(root, join("harbor", trial, file));
  if (!f) return;
  const limit = 2 * 1024 * 1024;
  if (f.size > limit) {
    await f.body.cancel();
    throw new Error("oversized Harbor evidence");
  }
  const { data } = await readEvidence(f.body, limit);
  return JSON.parse(data.toString("utf8"));
}

/** Harbor runs setup, the agent and verification under the same process lease. */
export async function attachHarborStages(
  row: ScheduleRun,
  outputDir: string,
  executionTrial?: string,
) {
  const trial = executionTrial ?? (row.trialIds?.length === 1 ? row.trialIds[0] : undefined);
  const runner = row.spans.find((s) => s.kind === "solve" || s.kind === "run");
  if (!runner || !trial || !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(trial)) return;
  try {
    const root = await realpath(outputDir);
    const dir = join(root, "harbor", trial);
    if ((await realpath(dir)) !== dir) return;
    const raw = await evidence(root, trial, "result.json");
    if (!raw) return;
    const result = harbor.parse(raw);
    if (result.trial_name !== trial) return;
    const meta = summary.optional().parse(await evidence(root, trial, "orbit-harbor.json"));
    if (meta && meta.trialName !== trial) return;
    const copies = meta?.agentCollections ?? [];
    const steps = result.step_results?.length ? result.step_results : [result];
    if (result.step_results?.length && (result.agent_execution || result.verifier)) return;

    const stop = runner.endMs;
    let cursor = runner.startMs;
    const spans: ScheduleSpan[] = [];
    function append(kind: ScheduleSpan["kind"], startMs: number, endMs: number, label: string) {
      if (startMs < cursor || startMs > endMs || endMs > stop)
        throw new Error("misaligned Harbor stage");
      if (cursor < startMs)
        spans.push({
          kind: "unknown",
          startMs: cursor,
          endMs: startMs,
          label: "Runner (unattributed)",
        });
      if (startMs < endMs) spans.push({ kind, startMs, endMs, label });
      cursor = endMs;
    }
    const env = result.environment_setup,
      setup = result.agent_setup;
    if (env) append("setup", env.started_at, env.finished_at, "Harbor environment");
    if (setup) append("setup", setup.started_at, setup.finished_at, "Harbor agent");
    let next = 0;
    for (const { agent_execution: agent, verifier } of steps) {
      if (agent) {
        const copy = copies[next];
        if (copy && copy.startMs <= agent.finished_at) {
          if (copy.startMs < agent.started_at || copy.endMs > agent.finished_at) return;
          append(runner.kind, agent.started_at, copy.startMs, "Harbor agent");
          append(
            "collect",
            copy.startMs,
            copy.endMs,
            copy.copied ? "Agent home transfer" : "Agent home transfer failed",
          );
          append("finish", copy.endMs, agent.finished_at, "Harbor agent finalization");
          next++;
        } else
          append(
            runner.kind,
            agent.started_at,
            agent.finished_at,
            "Harbor agent (includes collection)",
          );
      }
      if (verifier) append("verify", verifier.started_at, verifier.finished_at, "Harbor verifier");
    }
    if (!spans.length || next !== copies.length) return;
    append("unknown", cursor, runner.endMs, "Runner (unattributed)");
    const executions = spans.filter((s) => s.kind === runner.kind);
    for (const call of [...(row.calls ?? []), ...(row.pending ?? [])]) {
      if (
        !executions.some(
          (s) =>
            s.startMs <= call.startMs &&
            call.startMs < s.endMs &&
            (!("endMs" in call) || (typeof call.endMs === "number" && call.endMs <= s.endMs)),
        )
      )
        return;
    }
    row.spans.splice(row.spans.indexOf(runner), 1, ...spans);
    if (!row.timing && row.timingIssue !== "Disabled" && copies.some((copy) => !copy.copied))
      row.timingIssue = "Agent home transfer failed";
    if (
      row.result === "succeeded" &&
      [result, ...steps].some((s) => s.exception_info?.exception_type === "AgentTimeoutError")
    )
      row.result = "timeout";
  } catch {
    // Keep the original combined runner span on missing, incomplete or inconsistent evidence.
  }
}
