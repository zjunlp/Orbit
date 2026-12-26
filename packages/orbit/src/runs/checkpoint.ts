import { lstatSync, mkdirSync, rmSync } from "node:fs";
import { cp } from "node:fs/promises";
import { join } from "node:path";
import { checkedDataTree, checkedRecordDirectory, type RunDirs } from "../config/paths.ts";
import {
  type AgentDefinition,
  fitRunName,
  type Run,
  type RunCheckpoint,
  type RunSpecInput,
} from "../contracts/index.ts";
import { checkpointRemainingMin } from "../contracts/metrics.ts";
import * as docker from "../executor/docker.ts";
import { LABEL_HOME } from "../executor/layout.ts";
import { finishHarness, resumeAgentCommand } from "../harness/index.ts";
import { builtinRegistry } from "../harness/registry.ts";
import { createWithId, IdCollision } from "../lib/creation.ts";
import { UserError } from "../lib/errors.ts";
import { nowIso } from "../lib/ids.ts";
import { directoryIdentity, holdDirectory } from "../lib/safe-fs.ts";
import { dirBytes } from "../records/index.ts";
import { runAgentSession } from "../sessions/index.ts";
import type { RunContext } from "./context.ts";

type Context = Pick<
  RunContext,
  "dirs" | "homeLabel" | "mustGet" | "paths" | "redactor" | "save" | "store"
>;

export const checkpointTag = (id: string) => `orbit-checkpoint/${id}:saved`;
export const checkpointDir = (ctx: Pick<Context, "dirs">, id: string) =>
  join(ctx.dirs(id).root, "checkpoint");

function checkOutputTree(root: string) {
  const orbit = join(root, "orbit");
  if (!directoryIdentity(orbit)) throw new UserError("checkpoint files missing: orbit");
  for (const part of ["agent", "output"]) directoryIdentity(join(orbit, part));
  const metrics = lstatSync(join(orbit, "metrics.jsonl"), { throwIfNoEntry: false });
  if (metrics && !metrics.isFile()) throw new UserError("invalid checkpoint metrics");
}

function saveCheckpoint(ctx: Context, id: string, checkpoint: RunCheckpoint) {
  const fresh = ctx.mustGet(id);
  fresh.checkpoint = checkpoint;
  ctx.save(
    fresh,
    "checkpoint",
    checkpoint.state === "ready"
      ? `saved ${checkpoint.sizeBytes} bytes; filesystem and session only`
      : `checkpoint failed: ${checkpoint.reason}`,
  );
}

async function copyFiles(
  scope: DisposableStack,
  run: Run,
  dirs: RunDirs,
  containerId: string,
  root: string,
  verifyRoot: () => void,
): Promise<() => void> {
  const checks = [verifyRoot];
  const verify = () => {
    for (const check of checks) check();
  };
  for (const name of run.code ? ["orbit", "workspace"] : ["orbit"]) {
    const dest = join(root, name);
    const error = await docker.copyFromContainer(containerId, `/${name}`, dest);
    if (error) throw new Error(`checkpoint file copy failed: ${error}`);
    verify();
    if (!directoryIdentity(dest)) throw new Error(`checkpoint files missing: ${name}`);
    checks.push(holdDirectory(scope, dest));
    if (name === "orbit") {
      for (const part of ["agent", "output"])
        checks.push(holdDirectory(scope, join(dest, part), true));
    }
  }
  checkOutputTree(root);
  finishHarness(null, join(root, "orbit", "agent"));
  rmSync(join(root, "orbit", "phases"), { recursive: true, force: true });
  const diff = lstatSync(dirs.diff, { throwIfNoEntry: false });
  if (diff) {
    if (!diff.isFile()) throw new Error("invalid checkpoint code diff");
    await cp(dirs.diff, join(root, "code.diff"), { preserveTimestamps: true });
    verify();
  }
  for (const [i, c] of (run.spec.after?.copy ?? []).entries()) {
    if (i === 0) {
      mkdirSync(join(root, "after"));
      checks.push(holdDirectory(scope, join(root, "after")));
    }
    await cp(c.source, join(root, "after", String(i)), {
      recursive: true,
      verbatimSymlinks: true,
      preserveTimestamps: true,
    });
    verify();
  }
  return verify;
}

export async function capture(
  ctx: Context,
  id: string,
  containerId: string,
  executionMin?: number,
): Promise<void> {
  const run = ctx.mustGet(id);
  if (!run.spec.checkpoint || run.checkpoint) return;
  const root = checkpointDir(ctx, id);
  const tag = checkpointTag(id);
  let committed: string | undefined;
  let published = false;
  try {
    using scope = new DisposableStack();
    const original = holdDirectory(scope, checkedRecordDirectory(ctx.paths, "runs", id));
    const verifyRun = () => {
      checkedDataTree(ctx.paths, "runs");
      original();
    };
    const status = await docker.inspectContainer(containerId);
    if (!status || status.running) throw new Error("checkpoint requires a stopped container");
    const limit = run.spec.checkpoint.maxSizeGB * 1024 ** 3;
    const layerBytes = await docker.writableSize(containerId);
    if (layerBytes > limit)
      throw new Error("container writable layer exceeds checkpoint size limit");
    const dirs = ctx.dirs(id);
    let estimatedBytes = layerBytes;
    for (const path of [
      dirs.orbit,
      ...(run.code ? [dirs.workspace] : []),
      dirs.diff,
      ...(run.spec.after?.copy ?? []).map((c) => c.source),
    ]) {
      verifyRun();
      estimatedBytes += (await dirBytes(path)) ?? 0;
      if (estimatedBytes > limit) throw new Error("checkpoint files exceed checkpoint size limit");
    }
    verifyRun();
    await createWithId(
      dirs.root,
      async (_, keep) => {
        const verifyRoot = holdDirectory(scope, root);
        const verify = await copyFiles(scope, run, dirs, containerId, root, () => {
          verifyRun();
          try {
            verifyRoot();
          } catch (cause) {
            throw new Error("checkpoint directory disappeared or changed during capture", {
              cause,
            });
          }
        });
        const filesBytes = await dirBytes(root);
        verify();
        if (filesBytes === null)
          throw new Error("checkpoint directory disappeared before measurement");
        if (layerBytes + filesBytes > limit)
          throw new Error("checkpoint files exceed checkpoint size limit");
        const session = await runAgentSession(join(root, "orbit", "agent"), run.transcript);
        verify();
        const clearEnv = [
          ...new Set([
            ...run.spec.passEnv,
            "OPENAI_API_KEY",
            "ORBIT_RELAY_API_KEY",
            "ANTHROPIC_API_KEY",
            "ANTHROPIC_AUTH_TOKEN",
            "CLAUDE_CODE_OAUTH_TOKEN",
          ]),
        ];
        const imageId = await docker.commitCheckpoint(containerId, tag, clearEnv, {
          "orbit.checkpoint": id,
          [LABEL_HOME]: ctx.homeLabel,
        });
        committed = imageId;
        verify();
        checkOutputTree(root);
        ctx.store.tx(() => {
          ctx.store.afterCommit(() => {
            keep();
            published = true;
          });
          saveCheckpoint(ctx, id, {
            state: "ready",
            imageId,
            sizeBytes: layerBytes + filesBytes,
            executionMin,
            session,
            createdAt: nowIso(),
            reason: null,
          });
        });
      },
      "checkpoint",
    );
  } catch (e) {
    if (published) throw e;
    const leftover =
      committed && !(await docker.removeCheckpoint(tag, committed).catch(() => false));
    const reason =
      e instanceof IdCollision
        ? "checkpoint directory already exists; existing files were left intact"
        : ctx.redactor(run).apply((e as Error).message);
    saveCheckpoint(ctx, id, {
      state: "failed",
      imageId: null,
      sizeBytes: null,
      session: null,
      createdAt: nowIso(),
      reason: leftover ? `${reason}. Could not remove image ${tag}` : reason,
    });
  }
}

/** The Agent a run used: from its auth profile's harness, else the command's own program name. */
function resumeDef(
  run: Run,
  agents?: { get(name: string): AgentDefinition | null },
): AgentDefinition {
  const session = run.checkpoint?.session;
  const name = session?.harness ?? run.spec.command[0] ?? "";
  const def = (agents ?? builtinRegistry()).get(name);
  if (!def) throw new UserError(`Agent ${name || "of this run"} is not registered on this node`);
  return def;
}

export function resumeSpec(
  run: Run,
  command?: string[],
  agents?: { get(name: string): AgentDefinition | null },
): RunSpecInput {
  const checkpoint = run.checkpoint;
  if (checkpoint?.state !== "ready" || !checkpoint.imageId)
    throw new UserError("run has no usable checkpoint");
  const remaining = checkpointRemainingMin(run);
  if (remaining !== undefined && remaining <= 0)
    throw new UserError("run exhausted its execution time budget");
  if (!command && !checkpoint.session)
    throw new UserError(
      "checkpoint has no native Agent session; provide a command to restore files",
    );
  let nextCommand = command;
  if (!nextCommand) {
    const def = resumeDef(run, agents);
    nextCommand = resumeAgentCommand(
      def,
      run.spec.agentOptions ?? {},
      checkpoint.session as NonNullable<typeof checkpoint.session>,
      def.command.mcp.kind === "claude-json" &&
        run.spec.command.some(
          (arg) =>
            def.command.mcp.kind === "claude-json" &&
            (arg === def.command.mcp.flag || arg.startsWith(`${def.command.mcp.flag}=`)),
        ),
    );
  }
  return {
    ...run.spec,
    image: checkpoint.imageId,
    dockerfile: undefined,
    project: undefined,
    agent: undefined,
    agentBundle: undefined,
    agentBundleDigest: undefined,
    command: nextCommand,
    parentId: run.id,
    name: fitRunName(`Resume ${run.spec.name ?? run.id}`),
    group: undefined,
    tags: { resumedFrom: run.id },
    params: {},
    ...(command ? { after: undefined, hooks: [] } : {}),
    resources: { ...run.spec.resources, node: run.node },
    timeoutMin: remaining,
  };
}

/** Copy immutable checkpoint files into a new run before it becomes visible to the scheduler. */
export async function restore(
  ctx: Pick<Context, "dirs" | "paths">,
  source: Run,
  run: Run,
): Promise<void> {
  using scope = new DisposableStack();
  const root = checkedRecordDirectory(ctx.paths, "runs", source.id, "checkpoint");
  const verifySource = holdDirectory(scope, root);
  const dirs = ctx.dirs(run.id);
  checkOutputTree(root);
  if (source.code && !directoryIdentity(join(root, "workspace")))
    throw new UserError("checkpoint files missing: workspace");
  const verifyTarget = holdDirectory(scope, checkedRecordDirectory(ctx.paths, "runs", run.id));
  const verify = () => {
    checkedDataTree(ctx.paths, "runs");
    verifySource();
    verifyTarget();
  };
  const paths = source.code ? (["orbit", "workspace"] as const) : (["orbit"] as const);
  for (const part of paths) {
    const check = holdDirectory(scope, join(root, part));
    await cp(join(root, part), dirs[part], {
      recursive: true,
      verbatimSymlinks: true,
      preserveTimestamps: true,
    });
    verify();
    check();
  }
  checkOutputTree(dirs.root);
  const diff = lstatSync(join(root, "code.diff"), { throwIfNoEntry: false });
  if (diff) {
    if (!diff.isFile()) throw new UserError("invalid checkpoint code diff");
    await cp(join(root, "code.diff"), dirs.diff, { preserveTimestamps: true });
    verify();
  }
  if (source.code) run.code = structuredClone(source.code);
  if (run.spec.after)
    run.spec.after.copy = run.spec.after.copy.map((c, i) => ({
      ...c,
      source: join(dirs.root, "after-inputs", String(i)),
    }));
  for (const [i, c] of (run.spec.after?.copy ?? []).entries()) {
    if (i === 0) {
      if (!directoryIdentity(join(root, "after")))
        throw new UserError("checkpoint files missing: after");
      mkdirSync(join(dirs.root, "after-inputs"));
    }
    await cp(join(root, "after", String(i)), c.source, {
      recursive: true,
      verbatimSymlinks: true,
      preserveTimestamps: true,
    });
    verify();
  }
}
