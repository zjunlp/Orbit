// Filesystem fixtures and explicit Docker fakes; real Docker is checked separately.
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { orbitPaths, runDirs } from "../src/config/paths.ts";
import { Run, RunSpec } from "../src/contracts/index.ts";
import * as docker from "../src/executor/docker.ts";
import { resumeAgentCommand } from "../src/harness/index.ts";
import { Redactor } from "../src/lib/redact.ts";
import { capture, checkpointDir, restore, resumeSpec } from "../src/runs/checkpoint.ts";
import { initializeRun, prepareRunOutput } from "../src/runs/submission.ts";
import { Store } from "../src/store/index.ts";
import { requireAgent } from "../test-support/agents.ts";

vi.mock("../src/executor/docker.ts", async (original) => ({
  ...(await original<typeof docker>()),
  inspectContainer: vi.fn(async () => ({ running: false })),
  writableSize: vi.fn(async () => 100),
  commitCheckpoint: vi.fn(async () => `sha256:${"a".repeat(64)}`),
  removeCheckpoint: vi.fn(async () => true),
  copyFromContainer: vi.fn(),
}));

const roots: string[] = [];
const stores: Store[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  vi.clearAllMocks();
});

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "orbit-checkpoint-"));
  roots.push(home);
  const paths = orbitPaths({ ORBIT_HOME: home });
  const run = Run.parse({
    id: "source",
    spec: {
      image: "fixture",
      command: ["codex", "exec", "--model", "fixture", "solve"],
      checkpoint: {},
      timeoutMin: 30,
      passEnv: ["FIXTURE_KEY"],
    },
    state: "failed",
    reason: "exit code 1",
    exitCode: 1,
    node: paths.node,
    image: "fixture",
    containerId: "container",
    lease: null,
    code: null,
    cleanup: "done",
    note: "",
    createdAt: "2026-10-16T00:00:00Z",
    startedAt: "2026-10-16T00:00:00Z",
    endedAt: "2026-10-16T00:05:00Z",
  });
  const ctx = {
    paths,
    store: new Store(":memory:"),
    dirs: (id: string) => runDirs(paths, id),
    homeLabel: "fixture",
    mustGet: () => run,
    save: vi.fn(),
    redactor: () => new Redactor([]),
  };
  stores.push(ctx.store);
  mkdirSync(ctx.dirs(run.id).output, { recursive: true });
  writeFileSync(join(ctx.dirs(run.id).output, "progress"), "preserved");
  mkdirSync(join(ctx.dirs(run.id).orbit, "phases"));
  writeFileSync(join(ctx.dirs(run.id).orbit, "phases", "main.exit"), "1");
  const agent = join(ctx.dirs(run.id).agent, "codex");
  mkdirSync(join(agent, "sessions"), { recursive: true });
  writeFileSync(join(agent, "auth.json"), "fixture-secret");
  writeFileSync(join(agent, "sessions", "rollout-11111111-1111-1111-1111-111111111111.jsonl"), "");
  vi.mocked(docker.writableSize).mockResolvedValue(100);
  vi.mocked(docker.copyFromContainer).mockImplementation(async (_id, src, dest) => {
    cpSync(src === "/orbit" ? ctx.dirs(run.id).orbit : ctx.dirs(run.id).workspace, dest, {
      recursive: true,
    });
    return null;
  });
  return { ctx, run };
}

it("captures immutable output and native session, clears credentials and resets phase markers on restore", async () => {
  const { ctx, run } = fixture();
  run.spec.auth = "fixture";
  run.spec.agentOptions = { model: "fixture", effort: "low" };
  run.spec.agentBundle = "/original-method-bundle";
  run.spec.agentBundleDigest = "a".repeat(64);
  await capture(ctx, run.id, "container");
  expect(run.checkpoint).toMatchObject({
    state: "ready",
    session: { harness: "codex", sessionId: "11111111-1111-1111-1111-111111111111" },
  });
  const root = checkpointDir(ctx, run.id);
  expect(existsSync(join(root, "orbit", "agent", "codex", "auth.json"))).toBe(false);
  expect(existsSync(join(root, "orbit", "phases"))).toBe(false);
  expect(docker.commitCheckpoint).toHaveBeenCalledWith(
    "container",
    expect.any(String),
    expect.arrayContaining(["FIXTURE_KEY", "ORBIT_RELAY_API_KEY"]),
    expect.objectContaining({ "orbit.home": "fixture" }),
  );
  writeFileSync(join(ctx.dirs(run.id).output, "progress"), "changed after capture");
  const savedProgress = join(root, "orbit", "output", "progress");
  utimesSync(savedProgress, 946684800, 946684800);
  const next = Run.parse({ ...run, id: "next", checkpoint: null, spec: resumeSpec(run) });
  mkdirSync(ctx.dirs(next.id).root);
  initializeRun(ctx.dirs(next.id));
  await restore(ctx, run, next);
  expect(readFileSync(join(ctx.dirs(next.id).output, "progress"), "utf8")).toBe("preserved");
  expect(statSync(join(ctx.dirs(next.id).output, "progress")).mtimeMs).toBe(946684800000);
  expect(next.spec.timeoutMin).toBe(25);
  expect(next.spec.command.slice(0, 3)).toEqual(["codex", "exec", "resume"]);
  expect(next.spec.command).toContain("fixture");
  expect(next.spec.command).toContain("model_reasoning_effort=low");
  expect(next.spec.agentOptions).toEqual(run.spec.agentOptions);
  expect(next.spec.tags).toEqual({ resumedFrom: run.id });
  expect(next.spec.group).toBeUndefined();
  expect(next.spec.agentBundle).toBeUndefined();
  expect(next.spec.agentBundleDigest).toBeUndefined();
});

it("keeps a checkpoint's read-only metrics available when preparing a resumed Run", async () => {
  const { ctx, run } = fixture();
  const metrics = ctx.dirs(run.id).metrics;
  const sample = '{"step":1,"value":42}\n';
  writeFileSync(metrics, sample);
  chmodSync(metrics, 0o444);
  await capture(ctx, run.id, "container");
  const next = Run.parse({ ...run, id: "restored", checkpoint: null, spec: resumeSpec(run) });
  const dirs = ctx.dirs(next.id);
  mkdirSync(dirs.root);
  initializeRun(dirs);
  await restore(ctx, run, next);
  prepareRunOutput(dirs);
  expect(readFileSync(dirs.metrics, "utf8")).toBe(sample);
  expect(statSync(dirs.metrics).mode & 0o777).toBe(0o444);
});

it("rejects oversized layers before copying or committing and leaves an explicit failure", async () => {
  const { ctx, run } = fixture();
  vi.mocked(docker.writableSize).mockResolvedValue(5 * 1024 ** 3);
  await capture(ctx, run.id, "container");
  expect(run.checkpoint).toMatchObject({
    state: "failed",
    imageId: null,
    reason: expect.stringContaining("size limit"),
  });
  expect(docker.copyFromContainer).not.toHaveBeenCalled();
  expect(docker.commitCheckpoint).not.toHaveBeenCalled();
  expect(() => resumeSpec(run)).toThrow("no usable checkpoint");
});

it.each(["inspection", "copy"])("preserves a pre-existing checkpoint before %s", async (phase) => {
  const { ctx, run } = fixture();
  const root = checkpointDir(ctx, run.id);
  mkdirSync(root);
  writeFileSync(join(root, "prior"), "retained");
  if (phase === "inspection")
    vi.mocked(docker.writableSize).mockRejectedValueOnce(new Error("offline"));
  await capture(ctx, run.id, "container");
  expect(readFileSync(join(root, "prior"), "utf8")).toBe("retained");
  expect(run.checkpoint?.state).toBe("failed");
  expect(docker.copyFromContainer).not.toHaveBeenCalled();
  expect(docker.commitCheckpoint).not.toHaveBeenCalled();
});

it.each(["copy", "commit"])(
  "does not publish or erase a checkpoint replaced during %s",
  async (phase) => {
    const { ctx, run } = fixture();
    const root = checkpointDir(ctx, run.id);
    const replace = () => {
      renameSync(root, `${root}-original`);
      mkdirSync(root);
      writeFileSync(join(root, "prior"), "another directory");
    };
    if (phase === "copy") {
      vi.mocked(docker.copyFromContainer).mockImplementationOnce(async () => {
        replace();
        return "copy failed";
      });
    } else {
      vi.mocked(docker.commitCheckpoint).mockImplementationOnce(async () => {
        replace();
        return `sha256:${"b".repeat(64)}`;
      });
    }
    await capture(ctx, run.id, "container");
    expect(readFileSync(join(root, "prior"), "utf8")).toBe("another directory");
    expect(run.checkpoint).toMatchObject({ state: "failed", imageId: null });
    expect(docker.removeCheckpoint).toHaveBeenCalledTimes(phase === "commit" ? 1 : 0);
  },
);

it.each(["orbit", "orbit/output", "orbit/agent"])(
  "does not publish checkpoint files replaced during image creation in %s",
  async (part) => {
    const { ctx, run } = fixture();
    const path = join(checkpointDir(ctx, run.id), part);
    vi.mocked(docker.commitCheckpoint).mockImplementationOnce(async () => {
      renameSync(path, `${path}-previous`);
      mkdirSync(path);
      return `sha256:${"a".repeat(64)}`;
    });
    await capture(ctx, run.id, "container");
    expect(run.checkpoint).toMatchObject({ state: "failed", imageId: null });
    expect(docker.removeCheckpoint).toHaveBeenCalledTimes(1);
  },
);

it("does not create a checkpoint on a replacement Run directory", async () => {
  const { ctx, run } = fixture();
  const { root } = ctx.dirs(run.id);
  vi.mocked(docker.writableSize).mockImplementationOnce(async () => {
    renameSync(root, `${root}-original`);
    mkdirSync(root);
    return 100;
  });
  await capture(ctx, run.id, "container");
  expect(run.checkpoint).toMatchObject({ state: "failed", imageId: null });
  expect(docker.copyFromContainer).not.toHaveBeenCalled();
  expect(existsSync(checkpointDir(ctx, run.id))).toBe(false);
});

it("discards unpublished files and the new image after a SQLite rollback", async () => {
  const { ctx, run } = fixture();
  ctx.store.putRun(run);
  ctx.store.db.exec(`CREATE TRIGGER no_checkpoint BEFORE UPDATE ON runs
    WHEN json_extract(NEW.doc, '$.checkpoint.state') = 'ready'
    BEGIN SELECT RAISE(ABORT, 'checkpoint publication rejected'); END`);
  ctx.save.mockImplementation((current: Run) => ctx.store.putRun(current));
  await capture(ctx, run.id, "container");
  expect(ctx.store.getRun(run.id)?.checkpoint).toMatchObject({
    state: "failed",
    imageId: null,
    reason: expect.stringContaining("publication rejected"),
  });
  expect(existsSync(checkpointDir(ctx, run.id))).toBe(false);
  expect(docker.removeCheckpoint).toHaveBeenCalledExactlyOnceWith(
    "orbit-checkpoint/source:saved",
    `sha256:${"a".repeat(64)}`,
  );
});

it("keeps a published checkpoint when an after-commit listener throws", async () => {
  const { ctx, run } = fixture();
  ctx.store.putRun(run);
  ctx.save.mockImplementation((current: Run) => {
    ctx.store.putRun(current);
    ctx.store.afterCommit(() => {
      throw new Error("fixture listener failed");
    });
  });
  await expect(capture(ctx, run.id, "container")).rejects.toThrow("after-commit callback failed");
  expect(ctx.store.getRun(run.id)?.checkpoint?.state).toBe("ready");
  expect(existsSync(join(checkpointDir(ctx, run.id), "orbit/output/progress"))).toBe(true);
  expect(docker.removeCheckpoint).not.toHaveBeenCalled();
});

it.each(["", "orbit", "orbit/output"])(
  "refuses a redirected checkpoint directory %s",
  async (part) => {
    const { ctx, run } = fixture();
    await capture(ctx, run.id, "container");
    const target = join(checkpointDir(ctx, run.id), part);
    renameSync(target, `${target}-original`);
    symlinkSync(`${target}-original`, target);
    const next = Run.parse({ ...run, id: "next", checkpoint: null, spec: resumeSpec(run) });
    mkdirSync(ctx.dirs(next.id).root);
    initializeRun(ctx.dirs(next.id));
    await expect(restore(ctx, run, next)).rejects.toThrow(/directory|checkpoint/);
    expect(existsSync(join(ctx.dirs(next.id).output, "progress"))).toBe(false);
  },
);

it("does not charge checkpoint collection time to the continued command", async () => {
  const { ctx, run } = fixture();
  await capture(ctx, run.id, "container", 2);
  expect(resumeSpec(run, ["true"]).timeoutMin).toBe(28);
});

it("rejects oversized mounted files before duplicating them", async () => {
  const { ctx, run } = fixture();
  run.spec.checkpoint = { maxSizeGB: 500 / 1024 ** 3 };
  writeFileSync(join(ctx.dirs(run.id).output, "large"), "x".repeat(1000));
  await capture(ctx, run.id, "container");
  expect(run.checkpoint).toMatchObject({ state: "failed", imageId: null });
  expect(docker.copyFromContainer).not.toHaveBeenCalled();
  expect(docker.commitCheckpoint).not.toHaveBeenCalled();
});

it("refuses to copy a checkpoint when an optional path cannot be measured", async () => {
  const { ctx, run } = fixture();
  const dirs = ctx.dirs(run.id);
  ctx.dirs = () => ({ ...dirs, diff: join(dirs.output, "progress", "not-a-directory") });
  await capture(ctx, run.id, "container");
  expect(run.checkpoint).toMatchObject({
    state: "failed",
    imageId: null,
    sizeBytes: null,
    reason: expect.stringContaining("measure"),
  });
  expect(docker.copyFromContainer).not.toHaveBeenCalled();
  expect(docker.commitCheckpoint).not.toHaveBeenCalled();
});

it("does not report a missing staged checkpoint as a size limit violation", async () => {
  const { ctx, run } = fixture();
  vi.mocked(docker.copyFromContainer).mockImplementationOnce(async () => {
    rmSync(checkpointDir(ctx, run.id), { recursive: true });
    return null;
  });
  await capture(ctx, run.id, "container");
  expect(run.checkpoint).toMatchObject({
    state: "failed",
    sizeBytes: null,
    reason: expect.stringContaining("directory disappeared"),
  });
  expect(docker.commitCheckpoint).not.toHaveBeenCalled();
});

it("records copy failures without publishing an unusable image", async () => {
  const { ctx, run } = fixture();
  vi.mocked(docker.copyFromContainer).mockResolvedValue("fixture copy failed");
  await capture(ctx, run.id, "container");
  expect(run.checkpoint).toMatchObject({ state: "failed", imageId: null });
  expect(existsSync(checkpointDir(ctx, run.id))).toBe(false);
  expect(docker.commitCheckpoint).not.toHaveBeenCalled();
});

it.each(["orbit", "workspace"])(
  "rejects restoration when checkpoint %s is missing",
  async (path) => {
    const { ctx, run } = fixture();
    run.code = {
      repo: "/fixture",
      subdir: "",
      commit: null,
      branch: null,
      dirty: false,
      changedFiles: [],
      skippedSubmodules: [],
      fileCount: 1,
      bytes: 4,
    };
    mkdirSync(ctx.dirs(run.id).workspace);
    writeFileSync(join(ctx.dirs(run.id).workspace, "seed"), "seed");
    await capture(ctx, run.id, "container");
    const next = Run.parse({ ...run, id: "next", checkpoint: null, spec: resumeSpec(run) });
    rmSync(join(checkpointDir(ctx, run.id), path), { recursive: true });
    await expect(restore(ctx, run, next)).rejects.toThrow(`checkpoint files missing: ${path}`);
    expect(existsSync(ctx.dirs(next.id).orbit)).toBe(false);
  },
);

it("does not silently resume a missing session or reset an exhausted time budget", async () => {
  const { ctx, run } = fixture();
  await capture(ctx, run.id, "container");
  if (!run.checkpoint) throw new Error("missing fixture checkpoint");
  run.checkpoint.session = null;
  expect(() => resumeSpec(run)).toThrow("no native Agent session");
  expect(resumeSpec(run, ["true"]).command).toEqual(["true"]);
  run.spec.timeoutMin = 1;
  expect(() => resumeSpec(run, ["true"])).toThrow("exhausted");
});

it("can continue an already resumed native session without accumulating resume arguments", () => {
  for (const [command, harness] of [
    [
      ["codex", "exec", "--model", "fixture", "-c", 'model_reasoning_effort="low"', "solve"],
      "codex",
    ],
    [["claude", "-p", "--model", "fixture", "--effort", "low", "solve"], "claude-code"],
  ] as const) {
    const session = { sessionId: "11111111-1111-1111-1111-111111111111" };
    void command;
    const first = resumeAgentCommand(
      requireAgent(harness),
      { model: "fixture", effort: "low" },
      session,
    );
    expect(
      resumeAgentCommand(requireAgent(harness), { model: "fixture", effort: "low" }, session),
    ).toEqual(first);
    expect(first.join(" ")).toContain("low");
  }
});

it("rejects checkpoint policies whose writable state cannot be restored", () => {
  for (const extra of [
    { backend: "process", image: undefined },
    { mounts: [{ source: "/tmp", target: "/data", mode: "rw" }] },
    { project: "/repo", snapshot: false },
    { services: [{ name: "db", image: "fixture" }] },
  ])
    expect(
      RunSpec.safeParse({ image: "fixture", command: ["true"], checkpoint: {}, ...extra }).success,
    ).toBe(false);
});
