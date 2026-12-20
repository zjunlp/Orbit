import { z } from "zod";
import { fitContention, fixed, serviceWork } from "./scheduling-contention.ts";
import { policies } from "./scheduling-policy.ts";
import { type Chain, simulate } from "./scheduling-simulator.ts";
import { metrics, workload } from "./scheduling-timeline.ts";

const positive = z.int().positive();
const ms = z.number().nonnegative();
const exponent = z.number().min(0).max(2);
const path = z.string().min(1);
const batch = z.strictObject({
  jobs: z
    .array(
      z.strictObject({
        timeline: path,
        estimateMs: z.number().positive(),
        deliveryMs: ms.optional(),
      }),
    )
    .nonempty(),
  next: z
    .strictObject({
      delayMs: ms,
      forecast: z
        .strictObject({ delayMs: ms, serviceMs: ms, slots: positive.default(1) })
        .optional(),
    })
    .optional(),
});
const study = z.strictObject({
  limits: z.strictObject({
    leases: positive,
    starting: positive,
    jobs: positive,
    cpus: z.number().positive().optional(),
    memGB: z.number().positive().optional(),
    gpus: z.int().nonnegative().optional(),
    maxWaitMs: ms.default(60000),
    horizonMs: ms.default(30000),
  }),
  runOrder: z.enum(["fifo", "verify-first"]).default("fifo"),
  background: z.array(path).default([]),
  training: z.array(path).nonempty().optional(),
  model: z.strictObject({ startup: exponent, solve: exponent, verify: exponent }).optional(),
  chains: z
    .array(
      z.strictObject({
        id: z.string().min(1),
        arrivalMs: ms.default(0),
        batches: z.array(batch).nonempty(),
      }),
    )
    .nonempty(),
});

export function compareSchedules(input: unknown, read: (file: string) => unknown, policy?: string) {
  const { limits, chains, training, model, runOrder, background } = study.parse(input);
  if (training && model) throw new Error("choose either training or model");
  const chosen = policies.filter((p) => policy === undefined || policy === p);
  if (!chosen.length) throw new Error(`unknown study policy: ${policy}`);
  if (new Set(chains.map((c) => c.id)).size !== chains.length) throw new Error("duplicate chain");
  const jobs = new Set<string>(),
    runs = new Set<string>();
  function load(file: string) {
    const trace = workload(read(file));
    if (jobs.has(trace.id)) throw new Error(`duplicate Job: ${trace.id}`);
    jobs.add(trace.id);
    for (const run of trace.work) {
      if (runs.has(run.id)) throw new Error(`duplicate Run: ${run.id}`);
      runs.add(run.id);
    }
    return trace;
  }
  const fit = training ? fitContention(training.flatMap((file) => load(file).work)) : null;
  const contention = fit
    ? { startup: fit.startup.exponent, solve: fit.solve.exponent, verify: fit.verify.exponent }
    : (model ?? fixed);
  const scenario: Chain[] = chains.map((c) => ({
    ...c,
    batches: c.batches.map((b, index) => {
      const hasSuccessor = index < c.batches.length - 1;
      if (Boolean(b.next) !== hasSuccessor)
        throw new Error(`${c.id}: next required only on non-final batches`);
      return {
        ...b,
        jobs: b.jobs.map((j) => {
          const trace = load(j.timeline);
          if (trace.published === false)
            throw new Error(`${trace.id}: missing deliverable report or publication time`);
          for (const r of trace.work) {
            for (const key of ["cpus", "memGB", "gpus"] as const) {
              if (r.request[key] < 0 || r.request[key] > (limits[key] ?? Infinity))
                throw new Error(`${r.id}: infeasible ${key}`);
            }
          }
          return {
            ...trace,
            estimateMs: j.estimateMs,
            deliveryMs: j.deliveryMs ?? trace.publicationMs,
          };
        }),
      };
    }),
  }));
  const entries = scenario.flatMap((c) => c.batches.flatMap((b) => b.jobs));
  const work = entries.flatMap((e) => e.work);
  // Concurrent neighbors only restore the load in the recording. They never
  // enter the simulated queue or any of the policy inputs.
  const neighbors = background.flatMap((file) => load(file).work);
  const demand = serviceWork([...work, ...neighbors], contention);
  const trials = entries.reduce((n, e) => n + e.trials, 0);
  const validExecuted = entries.some((e) => e.valid === undefined)
    ? null
    : entries.reduce((n, e) => n + (e.valid ?? 0), 0);

  const simulations = chosen.map((name) => {
    const { spans, jobs, ...result } = simulate(
      scenario,
      limits,
      contention,
      demand,
      name,
      runOrder,
    );
    if (jobs.length !== entries.length || spans.length !== work.length)
      throw new Error("incomplete simulation");
    const waits = jobs.map((j) => j.submittedAt - j.readyAt).sort((a, b) => a - b);
    const chainEndMs = Object.fromEntries(
      scenario.map((c) => [
        c.id,
        Math.max(...jobs.filter((j) => j.chain === c.id).map((j) => j.deliveredAt)),
      ]),
    );
    return {
      policy: name,
      ...result,
      leases: metrics(spans, trials),
      validPerHour: validExecuted === null ? null : (validExecuted * 3600000) / result.makespanMs,
      p90JobWaitMs: waits[Math.ceil(0.9 * waits.length) - 1],
      maxJobWaitMs: waits.at(-1),
      chainEndMs,
      jobs,
    };
  });
  return {
    limits,
    runOrder,
    backgroundRuns: neighbors.length,
    contention,
    fit,
    trials,
    runs: work.length,
    validExecuted,
    simulations,
  };
}
