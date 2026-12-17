import { DEFAULT_SAMPLING } from "../config/sampling.ts";
import { isTerminal, type Run } from "../contracts/index.ts";
import { resourceReadings } from "../contracts/metrics.ts";
import * as docker from "./docker.ts";
import type { ExecutionHost } from "./host.ts";
import { cgroupOf, type Targets, UsageSampler } from "./usage.ts";

type Context = ExecutionHost;

export async function containerCgroups(ctx: Context, ids: string[]): Promise<string[]> {
  const out: string[] = [];
  for (const c of ids) {
    let dir = ctx.cgroupDirs.get(c);
    if (!dir) {
      const st = await docker.inspectContainer(c).catch(() => null);
      const found = st?.pid ? cgroupOf(st.pid) : null;
      if (!found) continue;
      dir = found;
      ctx.cgroupDirs.set(c, dir);
    }
    out.push(dir);
  }
  return out;
}

export function startUsage(ctx: Context, id: string, targets: () => Promise<Targets>) {
  if (ctx.stopped || ctx.samplers.has(id)) return;
  const prev = ctx.store.getRun(id)?.usage ?? null;
  ctx.usageHistory?.start(id);
  const sampler = new UsageSampler(
    prev,
    ctx.usageHistory ? targets : async () => ({ ...(await targets()), io: false }),
    (usage, reading) => {
      if (ctx.stopped || ctx.samplers.get(id) !== sampler) return;
      const r = ctx.store.getRun(id);
      if (!r || isTerminal(r.state)) return;
      r.usage = { ...usage };
      ctx.store.putRun(r);
      if (reading) ctx.usageHistory?.record(id, reading);
    },
    ctx.usageMs ?? DEFAULT_SAMPLING.runSec * 1000,
  );
  ctx.samplers.set(id, sampler);
  // A watcher may fail before stopUsage, including during daemon reattachment.
  return () => {
    if (ctx.samplers.get(id) !== sampler) return;
    sampler.halt();
    ctx.samplers.delete(id);
    ctx.usageHistory?.finish(id);
  };
}

export async function stopUsage(ctx: Context, run: Run, oomKilled: boolean): Promise<void> {
  const sampler = ctx.samplers.get(run.id);
  if (!sampler) return;
  const usage = await sampler.stop().finally(() => {
    ctx.samplers.delete(run.id);
    ctx.usageHistory?.finish(run.id);
  });
  // Too short to be seen (or nothing readable): no figures rather than zeros.
  if (sampler.meter.readings === 0 && !run.usage && !oomKilled) return;
  run.usage = { ...usage, oomKilled };
  if (oomKilled) run.usage.oomKills = Math.max(1, run.usage.oomKills);
  const u = run.usage;
  const known = resourceReadings(u);
  ctx.store.addEvent(
    run.id,
    "usage",
    `peak total memory ${known.memory ? u.peakMemGB : "unknown"} GiB; main request ${run.spec.resources.memGB} GiB` +
      `, total CPU peak ${known.cpu ? u.peakCpus : "unknown"} / mean ${known.cpu ? u.meanCpus : "unknown"}; main request ${run.spec.resources.cpus}` +
      (known.gpu && u.peakGpuMemGB !== null ? `, GPU total peak ${u.peakGpuMemGB} GiB` : "") +
      (known.gpu && u.peakGpuMemPerCardGB != null
        ? `, busiest-card peak ${u.peakGpuMemPerCardGB} GiB`
        : "") +
      (u.oomKills ? `, ${u.oomKills} process(es) killed for memory` : ""),
  );
}
