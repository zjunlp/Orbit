// Periodic reconciliation (design §4.2): compare what the ledger says with the Docker
// resources labelled with this Orbit home, and the lease table with the runs. Only resources whose
// run is finished and cleaned up (or no longer exists) are removed; a failed listing skips the round.
import { isTerminal, type ReconcileReport, type Run } from "../contracts/index.ts";
import * as docker from "../executor/docker.ts";
import { nowIso } from "../lib/ids.ts";
import type { RunContext } from "./context.ts";

type Context = Pick<RunContext, "active" | "homeLabel" | "stopped" | "store">;

/** `removed` / `failed` are `kind:id`; `skipped`: the Docker listing failed and nothing was decided. */
export type ReconcileResult = ReconcileReport;

function done(run: Run): boolean {
  return isTerminal(run.state) && run.cleanup === "done" && !run.remote;
}

export async function reconcile(ctx: Context): Promise<ReconcileResult> {
  const out: ReconcileResult = { removed: [], failed: [], released: [], skipped: false };
  const found = await docker.labelledResources(ctx.homeLabel);
  if (found === null || ctx.stopped) return { ...out, skipped: true };
  const removable = new Set<string>();
  const snapshots = new Set<string>();
  const leases = ctx.store.activeLeases();
  const owners = (r: Pick<docker.LabelledResource, "run" | "otherRun">) =>
    r.otherRun ? [r.run, r.otherRun] : [r.run];
  for (const id of new Set([...found.flatMap(owners), ...leases.map((l) => l.runId)])) {
    if (!id || ctx.active.has(id)) continue;
    const run = ctx.store.getRun(id);
    if (run && !done(run)) continue;
    removable.add(id);
    if (!run || run.spec.backend === "process") snapshots.add(id);
  }
  const remove = {
    container: docker.removeContainer,
    network: docker.removeNetwork,
    volume: docker.removeVolume,
    image: docker.removeImage,
  };
  const resources: (docker.LabelledResource | { kind: "image"; id: string; run: string })[] = [
    ...found,
  ];
  // Never scan the image inventory on a healthy round. Check suspected leaks before any removal.
  if (snapshots.size) {
    const groups = await docker.snapshotImages([...snapshots], ctx.homeLabel);
    if (!groups || ctx.stopped) return { ...out, skipped: true };
    for (const run of snapshots) {
      const ids = groups.get(run);
      if (!ids) return { ...out, skipped: true };
      for (const id of ids) resources.push({ kind: "image", id, run });
    }
  }
  for (const kind of ["container", "network", "volume", "image"] as const)
    for (const r of resources) {
      if (r.kind !== kind) continue;
      const ids = owners(r);
      if (
        ids.some((id) => {
          if (!removable.has(id) || ctx.active.has(id)) return true;
          const current = ctx.store.getRun(id);
          return current && !done(current);
        })
      ) {
        for (const id of ids) removable.delete(id);
        continue;
      }
      const ok = await remove[kind](r.id);
      (ok ? out.removed : out.failed).push(`${kind}:${r.id}`);
      if (ctx.stopped) return out;
      if (!ok) {
        for (const id of ids) removable.delete(id);
      } else {
        for (const id of ids) {
          if (ctx.store.getRun(id))
            ctx.store.addEvent(id, "reconcile", `removed leftover ${kind} ${r.id.slice(0, 24)}`);
        }
      }
    }
  const inspected = new Set(leases.map((l) => l.id));
  for (const lease of ctx.store.activeLeases()) {
    if (!inspected.has(lease.id) || !removable.has(lease.runId) || ctx.active.has(lease.runId))
      continue;
    const run = ctx.store.getRun(lease.runId);
    if (run && !done(run)) continue;
    ctx.store.tx(() => {
      lease.state = "released";
      lease.releasedAt = nowIso();
      ctx.store.putLease(lease);
      if (run?.lease?.id === lease.id && run.lease.state === "active") {
        run.lease = { ...run.lease, state: "released", releasedAt: lease.releasedAt };
        ctx.store.putRun(run);
        ctx.store.addEvent(
          run.id,
          "reconcile",
          "lease released (run already finished and cleaned up)",
        );
      }
    });
    out.released.push(lease.id);
  }
  return out;
}
