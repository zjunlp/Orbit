// Real Linux process groups; Docker listings/cleanup are explicit empty-resource doubles.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { Run } from "../src/contracts/index.ts";
import * as services from "../src/executor/container/services.ts";
import { type Control, STOP_GRACE_MS, sleep } from "../src/executor/control.ts";
import type * as docker from "../src/executor/docker.ts";
import { cleanupProcess, stopProcess, watchProcess } from "../src/executor/process/backend.ts";
import { groupAlive, killGroup, procStart, spawnProcess } from "../src/executor/process/group.ts";

// Sampling and service cleanup are other backends' concerns; the process lifecycle is under test.
vi.mock("../src/executor/sampling.ts", async (original) => ({
  ...(await original<typeof import("../src/executor/sampling.ts")>()),
  startUsage: vi.fn(),
  stopUsage: vi.fn(async () => {}),
}));
vi.mock("../src/executor/container/services.ts", async (original) => ({
  ...(await original<typeof services>()),
  cleanupServices: vi.fn(async () => true),
}));
vi.mock("../src/executor/docker.ts", async (original) => ({
  ...(await original<typeof docker>()),
  containersWithLabel: vi.fn(async () => []),
  snapshotImages: vi.fn(async (parents: string[]) => new Map(parents.map((id) => [id, []]))),
}));

const owned: { home: string; proc: { pid: number; start: string } }[] = [];
afterEach(async () => {
  for (const { home, proc } of owned.splice(0)) {
    if (groupAlive(proc)) killGroup(proc.pid, "SIGKILL");
    for (let i = 0; i < 40 && groupAlive(proc); i++) await sleep(25);
    expect(groupAlive(proc)).toBe(false);
    rmSync(home, { recursive: true, force: true });
  }
  vi.clearAllMocks();
});

async function until(predicate: () => boolean, timeout = 3000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for owned process evidence");
    await sleep(10);
  }
}

function launch(script: string, cancel?: Control["cancel"]) {
  const home = mkdtempSync(join(tmpdir(), "orbit-process-lifecycle-"));
  const child = spawnProcess({
    command: [process.execPath, "-e", script],
    cwd: home,
    env: { CHECK_ROOT: home, ORBIT_EXIT_FILE: join(home, "exit-code") },
    log: join(home, "log"),
  });
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve(code ?? (signal === "SIGKILL" ? 137 : 143)));
  });
  const proc = { pid: child.pid as number, start: procStart(child.pid as number) as string };
  owned.push({ home, proc });
  const run = Run.parse({
    id: "native-lifecycle",
    spec: { backend: "process", command: ["test-owned-process"] },
    state: "running",
    reason: null,
    exitCode: null,
    node: "fixture",
    image: null,
    containerId: null,
    lease: null,
    code: null,
    note: "",
    cleanup: "pending",
    proc,
    createdAt: "2026-12-07T00:00:00Z",
    startedAt: "2026-12-07T00:00:00Z",
    endedAt: null,
  });
  const ctl: Control = cancel ? { cancel } : {};
  const cleanupServices = vi.mocked(services.cleanupServices);
  const finalize = vi.fn(async (_run: Run, state: Run["state"], code: number | null) => {
    run.state = state;
    run.exitCode = code;
    run.cleanup = (await cleanupProcess(ctx, run)) ? "done" : "failed";
    return run;
  });
  const ctx = {
    control: () => ctl,
    disarmTimeout: vi.fn(),
    mustGet: () => run,
    dirs: () => ({ root: home }),
    paths: { tmp: home },
    finalize,
    store: { addEvent: vi.fn() },
  } as unknown as Parameters<typeof watchProcess>[0];
  const watched = watchProcess(ctx, run.id, exited);
  return { home, proc, run, ctx, watched, finalize, cleanupServices };
}

const preamble = `
const fs = require('node:fs');
const path = require('node:path');
const file = name => path.join(process.env.CHECK_ROOT, name);
const mark = name => fs.writeFileSync(file(name), 'owned evidence');
`;

it.runIf(process.platform === "linux")(
  "waits for the command's cooperative cancellation before finalizing or cleaning its group",
  async () => {
    const f = launch(
      `${preamble}
process.on('SIGTERM', () => {
  mark('terminating');
  const timer = setInterval(() => {
    if (fs.existsSync(file('allow-cleanup'))) {
      clearInterval(timer);
      mark('cleanup-complete');
      process.exit(23);
    }
  }, 10);
});
mark('ready');
setInterval(() => {}, 10000);
`,
      "cancel",
    );
    await until(() => existsSync(join(f.home, "ready")));
    await stopProcess(f.ctx, f.run);
    await until(() => existsSync(join(f.home, "terminating")));
    await sleep(100);
    expect(f.finalize).not.toHaveBeenCalled();
    expect(f.cleanupServices).not.toHaveBeenCalled();
    expect(groupAlive(f.proc)).toBe(true);
    writeFileSync(join(f.home, "allow-cleanup"), "continue");
    await f.watched;
    expect(existsSync(join(f.home, "cleanup-complete"))).toBe(true);
    expect(f.ctx.store.addEvent).toHaveBeenCalledWith(
      f.run.id,
      "command",
      "main process exit observed",
    );
    expect(readFileSync(join(f.home, "exit-code"), "utf8").trim()).toBe("23");
    expect(f.run).toMatchObject({ state: "cancelled", exitCode: 23, cleanup: "done" });
    expect(groupAlive(f.proc)).toBe(false);
  },
);

it.runIf(process.platform === "linux")(
  "keeps the existing bounded SIGKILL fallback for a command that ignores termination",
  async () => {
    const f = launch(
      `${preamble}
process.on('SIGTERM', () => mark('terminating'));
mark('ready');
setInterval(() => {}, 10000);
`,
      "cancel",
    );
    await until(() => existsSync(join(f.home, "ready")));
    const started = Date.now();
    await stopProcess(f.ctx, f.run);
    await until(() => existsSync(join(f.home, "terminating")));
    expect(f.finalize).not.toHaveBeenCalled();
    await f.watched;
    expect(Date.now() - started).toBeGreaterThanOrEqual(STOP_GRACE_MS - 100);
    expect(f.run).toMatchObject({ state: "cancelled", exitCode: 137, cleanup: "done" });
    expect(groupAlive(f.proc)).toBe(false);
  },
  STOP_GRACE_MS + 10_000,
);

it.runIf(process.platform === "linux")(
  "cleans orphaned group members immediately after a natural command exit",
  async () => {
    const f = launch(`${preamble}
const child = require('node:child_process').spawn(process.execPath, ['-e',
  'require("node:fs").writeFileSync(process.env.CHECK_ROOT + "/orphan-ready", "ready"); setInterval(() => {}, 10000);'
], { stdio: 'ignore' });
child.unref();
setInterval(() => {
  if (fs.existsSync(file('orphan-ready'))) process.exit(0);
}, 10);
`);
    await f.watched;
    expect(existsSync(join(f.home, "orphan-ready"))).toBe(true);
    expect(f.run).toMatchObject({ state: "succeeded", exitCode: 0, cleanup: "done" });
    expect(groupAlive(f.proc)).toBe(false);
  },
);
