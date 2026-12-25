import { mkdirSync, writeFileSync } from "node:fs";
import type { RunDirs } from "../config/paths.ts";
import type { Run } from "../contracts/index.ts";
import type { RunContext } from "./context.ts";

export function initializeRun(dirs: RunDirs): void {
  mkdirSync(dirs.output, { recursive: true });
  writeFileSync(dirs.metrics, "", { flag: "wx" });
  writeFileSync(dirs.log, "", { flag: "wx" });
}

/** Called in the acceptance transaction for local and worker Runs. */
export function insertRun(ctx: RunContext, run: Run, keep: () => void, message: string): void {
  ctx.store.putRun(run, "create");
  ctx.store.afterCommit(keep);
  ctx.changed(run, ctx.store.addEvent(run.id, "submitted", message));
}
