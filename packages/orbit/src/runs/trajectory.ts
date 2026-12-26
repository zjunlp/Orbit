import { join } from "node:path";
import { type AtifSource, type AtifTrajectory, isTerminal } from "../contracts/index.ts";
import type { Redactor } from "../lib/redact.ts";
import { trajectoryTokens } from "../sessions/tokens.ts";
import {
  loadAgentTrajectory,
  loadAtifTrajectory,
  readTrajectory,
  saveTrajectory,
  trajectoryDigest,
  trajectorySummary,
} from "../sessions/trajectory.ts";
import { changingRunFiles } from "./cleanup.ts";
import type { RunContext } from "./context.ts";

export async function runTrajectory(
  ctx: RunContext,
  id: string,
  rebuild: boolean,
  finalized: boolean,
  source?: AtifSource,
): Promise<AtifTrajectory | null> {
  const run = ctx.mustGet(id);
  // A warm environment can contain multiple main sessions; this trajectory covers only one.
  if (run.spec.warm && run.tokens !== null) {
    run.tokens = null;
    ctx.save(run);
  }
  const dirs = ctx.dirs(id);
  const previous = await readTrajectory(join(dirs.orbit, "trajectory"));
  if (previous && run.trajectory && !rebuild) {
    const fresh = ctx.mustGet(id);
    const tokens = fresh.spec.warm ? null : trajectoryTokens(previous);
    // Summaries saved before digests existed gain one, so later reports can pin this version.
    const digest = trajectoryDigest(previous);
    if (
      JSON.stringify(fresh.tokens) !== JSON.stringify(tokens) ||
      (fresh.trajectory && fresh.trajectory.digest !== digest)
    ) {
      fresh.tokens = tokens;
      if (fresh.trajectory) fresh.trajectory = { ...fresh.trajectory, digest };
      ctx.save(fresh);
    }
    return previous;
  }
  const input = source ?? run.trajectory?.source ?? run.spec.trajectory;
  const result = input
    ? await loadAtifTrajectory(dirs.output, input)
    : await loadAgentTrajectory(dirs.agent, run.transcript);
  if (!result) {
    if (previous && rebuild)
      throw new Error("native Agent session is missing or empty; previous trajectory retained");
    return null;
  }
  const orbit = result.trajectory.extra?.orbit;
  if (orbit) {
    orbit.run = id;
    const trial = ctx.store.trialsByRun(id)[0];
    if (trial) {
      orbit.trial = trial.id;
      orbit.job = trial.jobId;
      orbit.task = trial.task;
    }
  }
  const canSave = isTerminal(run.state) && (run.cleanup === "done" || finalized);
  if (!canSave) return result.trajectory;
  using _size = changingRunFiles(ctx, id);
  // Resolve the profile once, after saveTrajectory has finished loading media.
  let redactor: Redactor | undefined;
  const trajectory = await saveTrajectory(dirs.root, result, previous, (text) => {
    redactor ??= ctx.redactor(run);
    return redactor.apply(text);
  });
  const fresh = ctx.mustGet(id);
  fresh.trajectory = trajectorySummary(trajectory);
  fresh.tokens = fresh.spec.warm ? null : trajectoryTokens(trajectory);
  ctx.save(fresh, "trajectory", rebuild ? "trajectory rebuilt" : "trajectory generated");
  return trajectory;
}
