// Filesystem fixtures only. Docker execution is covered by warm.docker.test.ts.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { orbitPaths, runDirs } from "../src/config/paths.ts";
import { Run, RunSpec } from "../src/contracts/index.ts";
import type { ContainerSpec } from "../src/executor/docker.ts";
import { runArgs } from "../src/executor/docker.ts";
import {
  cancelWarmStep,
  closeWarm,
  getWarm,
  prepareWarm,
  refreshWarmRun,
  submitWarmStep,
} from "../src/runs/warm.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture() {
  const home = mkdtempSync(join(tmpdir(), "orbit-warm-fixture-"));
  roots.push(home);
  const paths = orbitPaths({ ORBIT_HOME: home });
  const run = Run.parse({
    id: "fixture",
    spec: { image: "fixture", command: ["sh", "-c", "echo initial"], warm: {}, timeoutMin: 30 },
    state: "starting",
    reason: null,
    exitCode: null,
    node: paths.node,
    image: "fixture",
    containerId: null,
    lease: null,
    code: null,
    cleanup: "pending",
    note: "",
    createdAt: new Date().toISOString(),
    startedAt: null,
    endedAt: null,
  });
  const ctx = { dirs: (id: string) => runDirs(paths, id), mustGet: () => run, save: vi.fn() };
  mkdirSync(ctx.dirs(run.id).output, { recursive: true });
  const spec: ContainerSpec = {
    name: "fixture",
    image: "fixture",
    command: ["sh"],
    labels: {},
    gpuIds: [],
    gpuMode: "cdi",
    cpus: 1,
    memGB: 1,
    mounts: [],
    env: {},
    workdir: null,
    network: "none",
    user: null,
  };
  prepareWarm(ctx, run.id, spec);
  const state = join(ctx.dirs(run.id).root, "warm-state");
  const receipt = (index: number, code = 0) => {
    const key = String(index).padStart(4, "0");
    writeFileSync(join(state, `${key}.start`), "1800000000");
    writeFileSync(join(state, `${key}.exit`), String(code));
    writeFileSync(join(state, `${key}.end`), "1800000001");
  };
  run.state = "running";
  run.containerId = "same-container";
  writeFileSync(join(state, "ready"), "1800000000");
  return { ctx, run, spec, receipt, state };
}

it("requires bounded local isolated development runs", () => {
  const base = { image: "fixture", command: ["true"], warm: {}, timeoutMin: 30 };
  for (const change of [
    { timeoutMin: undefined },
    { after: { command: ["true"], timeoutMin: 1 } },
    { checkpoint: {} },
    { project: "/project", snapshot: false },
    { entrypoint: "python" },
    ...["/", "/proc", "/proc/1", "/sys", "/dev", "/workspace", "/orbit-warm-state"].map(
      (target) => ({ mounts: [{ source: "/fixture", target, mode: "ro" }] }),
    ),
    { mounts: [{ source: "/fixture", target: "/data", mode: "rw" }] },
  ])
    expect(RunSpec.safeParse({ ...base, ...change }).success).toBe(false);
  expect(
    RunSpec.safeParse({ ...base, mounts: [{ source: "/fixture", target: "/data", mode: "ro" }] })
      .success,
  ).toBe(true);
});

it("prepares one container with private PID namespace, immutable requests and workspace baseline", () => {
  const { run, spec, ctx } = fixture();
  expect(spec.privatePid).toBe(true);
  expect(runArgs(spec)).not.toContain("--pid");
  expect(() => runArgs({ ...spec, hostPid: true })).toThrow("private PID");
  expect(spec.entrypoint).toBe("");
  expect(runArgs(spec)).toEqual(expect.arrayContaining(["--entrypoint", ""]));
  expect(spec.mounts.find((m) => m.target === "/orbit-warm-control")?.mode).toBe("ro");
  expect(spec.mounts.find((m) => m.target === "/orbit-warm-baseline")?.mode).toBe("ro");
  expect(run.warm?.steps[0]).toMatchObject({
    requestId: "initial",
    state: "pending",
    timeoutMin: 10,
  });
  expect(readFileSync(join(ctx.dirs(run.id).root, "warm-control", "0000.sh"), "utf8")).toContain(
    "exec sh -c",
  );
});

it("serializes commands, records receipts and makes identical request retries idempotent", () => {
  const { run, ctx, receipt } = fixture();
  const input = {
    requestId: "candidate-b",
    command: ["echo", "candidate b"],
    resetWorkspace: true,
  };
  expect(() => submitWarmStep(ctx, run.id, input)).toThrow("already pending");
  receipt(0);
  const result = submitWarmStep(ctx, run.id, input);
  expect(result.warm?.steps).toHaveLength(2);
  expect(result.warm?.steps[0]?.state).toBe("succeeded");
  expect(result.containerId).toBe("same-container");
  expect(submitWarmStep(ctx, run.id, input).warm?.steps).toHaveLength(2);
  expect(() => submitWarmStep(ctx, run.id, { ...input, command: ["different"] })).toThrow(
    "different command",
  );
  receipt(1, 124);
  expect(getWarm(ctx, run.id).warm?.steps[1]).toMatchObject({
    state: "failed",
    reason: "step timeout",
  });
});

it("persists cancellation and graceful close without releasing the Run lease", () => {
  const { run, ctx } = fixture();
  cancelWarmStep(ctx, run.id, "initial");
  expect(readFileSync(join(ctx.dirs(run.id).root, "warm-control", "0000.cancel"), "utf8")).toBe(
    "cancel\n",
  );
  closeWarm(ctx, run.id);
  expect(run.warm?.closing).toBe(true);
  expect(run.state).toBe("running");
  expect(readFileSync(join(ctx.dirs(run.id).root, "warm-control", "close"), "utf8")).toBe(
    "close\n",
  );
});

it("retains uncertain execution after termination and refuses automatic replay", () => {
  const { run, ctx, state } = fixture();
  writeFileSync(join(state, "0000.start"), "1800000000");
  run.state = "lost";
  refreshWarmRun(ctx, run, true);
  expect(run.warm?.steps[0]).toMatchObject({ state: "lost", exitCode: null });
  expect(
    submitWarmStep(ctx, run.id, {
      requestId: "initial",
      name: "Initial command",
      command: run.spec.command,
      timeoutMin: 10,
    }).warm?.steps,
  ).toHaveLength(1);
  expect(() => submitWarmStep(ctx, run.id, { requestId: "again", command: ["true"] })).toThrow(
    "not ready",
  );
});
