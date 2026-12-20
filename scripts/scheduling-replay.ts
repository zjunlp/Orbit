// Offline replay only. Both interfaces use the same Run and lease transitions.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { fixed, serviceWork } from "./scheduling-contention.ts";
import { orders, simulate } from "./scheduling-simulator.ts";
import { compareSchedules } from "./scheduling-study.ts";
import { metrics, workload } from "./scheduling-timeline.ts";

type Limits = { leases: number; starting: number };

export function replayTimeline(input: unknown, limits: Limits, policy?: string) {
  const job = workload(input);
  for (const [name, n] of Object.entries(limits)) {
    if (!Number.isSafeInteger(n) || n < 1) throw new Error(`${name} must be a positive integer`);
  }
  const { id: jobId, work, trials } = job;
  const measured = metrics(work, trials);
  const demand = serviceWork(work, fixed);
  const chain = {
    id: jobId,
    arrivalMs: 0,
    batches: [{ jobs: [{ ...job, estimateMs: 1, deliveryMs: 0 }] }],
  };
  const chosen = orders.filter((p) => policy === undefined || p === policy);
  if (!chosen.length) throw new Error(`unknown policy: ${policy}`);
  const simulations = chosen.map((order) => {
    const { spans } = simulate(
      [chain],
      { ...limits, jobs: 1, maxWaitMs: 0, horizonMs: 0 },
      fixed,
      demand,
      "fifo",
      order,
    );
    const stats = metrics(spans, trials);
    return {
      policy: order,
      ...stats,
      absoluteErrorPct: 100 * Math.abs(stats.wallSeconds / measured.wallSeconds - 1),
    };
  });
  return { jobId, limits, runs: work.length, trials, measured, simulations };
}

function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      leases: { type: "string" },
      starting: { type: "string" },
      policy: { type: "string" },
      study: { type: "string" },
    },
  });
  const read = (file: string): unknown => JSON.parse(readFileSync(file, "utf8"));
  if (values.study !== undefined) {
    if (
      !values.study ||
      positionals.length ||
      values.leases !== undefined ||
      values.starting !== undefined
    )
      throw new Error(
        "usage: node scripts/scheduling-replay.ts --study <manifest.json> [--policy name]",
      );
    const base = dirname(values.study);
    return compareSchedules(read(values.study), (file) => read(resolve(base, file)), values.policy);
  }
  if (positionals.length !== 1 || !positionals[0] || !values.leases || !values.starting)
    throw new Error(
      "usage: node scripts/scheduling-replay.ts <timeline.json> --leases N --starting N [--policy observed|fifo|verify-first]",
    );
  return replayTimeline(
    read(positionals[0]),
    { leases: Number(values.leases), starting: Number(values.starting) },
    values.policy,
  );
}

if (import.meta.main) {
  try {
    console.log(JSON.stringify(main(), null, 2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
