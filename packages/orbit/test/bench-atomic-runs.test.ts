// Real Run admission transaction and SQLite restart. Adapter replies and preflight are synthetic.
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { AdapterClient } from "../src/bench/library/adapter-client.ts";
import { preparationBundle } from "../src/bench/library/preparation-recipes.ts";
import { BenchmarkRegistry } from "../src/bench/library/registry.ts";
import { BenchService } from "../src/bench/service.ts";
import { ensureHome, orbitPaths } from "../src/config/paths.ts";
import {
  AdapterRunSpec,
  BenchJob,
  Benchmark,
  type DoctorCheck,
  type Run,
  type RunSpec,
  Trial,
} from "../src/contracts/index.ts";
import { pinInput } from "../src/lib/input-pins.ts";
import { holdsInference } from "../src/runs/placement.ts";
import { RunService } from "../src/runs/service.ts";
import { Store } from "../src/store/index.ts";

const cleanup: (() => void)[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const close of cleanup.splice(0).reverse()) close();
});

const spec = { image: "synthetic/not-executed", command: ["true"] };
const at = new Date().toISOString();
const job = BenchJob.parse({
  id: "job",
  spec: { benchmark: "fixture", tasks: ["task"], methods: [{ name: "m", agent: "empty" }] },
  state: "running",
  createdAt: at,
  endedAt: null,
});
const trial = Trial.parse({
  id: "job.1",
  jobId: job.id,
  task: "task",
  method: "m",
  seed: 1,
  state: "pending",
  solveRunId: null,
  verifyRunId: null,
  outcome: null,
  createdAt: at,
  endedAt: null,
});

async function fixture() {
  const home = mkdtempSync(join(tmpdir(), "orbit-atomic-run-"));
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  const paths = orbitPaths({ ORBIT_HOME: home });
  ensureHome(paths);
  const registry = new BenchmarkRegistry(paths.benchmarks);
  registry.put({ name: job.spec.benchmark, adapter: "manifest", path: home });
  const solve = vi.spyOn(AdapterClient.prototype, "solve").mockResolvedValue({ spec, issues: [] });
  const verify = vi
    .spyOn(AdapterClient.prototype, "verify")
    .mockResolvedValue({ spec, issues: [] });

  async function boot() {
    const store = new Store(paths.db);
    const runs = new RunService({ store, paths, probe: vi.fn() });
    await runs.stop();
    const preflight = vi
      .spyOn(runs as unknown as { preflight(spec: RunSpec): Promise<DoctorCheck[]> }, "preflight")
      .mockResolvedValue([]);
    const bench = new BenchService({ store, paths, runs, registry, self: [process.execPath] });
    cleanup.push(() => {
      bench.stop();
      store.close();
    });
    return { store, runs, bench, preflight };
  }
  const first = await boot();
  first.store.putJob(job);
  first.store.putTrial(trial);
  return {
    ...first,
    solve,
    verify,
    restart: async () => {
      cleanup.pop()?.();
      const next = await boot();
      await next.bench.enforceCalibrationBudgets();
      return next;
    },
  };
}

function succeed(run: Run) {
  return {
    ...run,
    state: "succeeded" as const,
    cleanup: "done" as const,
    exitCode: 0,
    startedAt: at,
    endedAt: at,
  };
}

it("commits each Trial link before notification and survives loss of both submission replies", async () => {
  const f = await fixture();
  const links: string[][] = [];
  f.runs.on("change", ({ run, event }) => {
    if (event?.kind !== "submitted") return;
    links.push(f.store.trialsByRun(run.id).map((t) => t.state));
    throw new Error("lost acknowledgement");
  });
  f.bench.start();
  await expect.poll(() => links).toEqual([["solving"]]);
  const [solve] = f.runs.storeList({});
  if (!solve) throw new Error("solve missing");
  const done = succeed(solve);
  f.store.putRun(done);
  f.runs.emit("change", { run: done });
  await expect.poll(() => links).toEqual([["solving"], ["verifying"]]);
  const recovered = await f.restart();
  recovered.bench.start();
  await setImmediate();
  const saved = recovered.store.getTrial(trial.id);
  expect(saved).toMatchObject({ state: "verifying", solveRunId: solve.id });
  expect(recovered.store.getRun(saved?.verifyRunId ?? "")?.spec.tags.phase).toBe("verify");
  expect(recovered.runs.storeList({})).toHaveLength(2);
  expect(f.solve).toHaveBeenCalledTimes(1);
  expect(f.verify).toHaveBeenCalledTimes(1);
});

it("preserves the Job's scheduling hints on both Runs without exposing them to the adapter", async () => {
  const f = await fixture();
  const workload = {
    chain: "run-1",
    batch: "r1",
    solveMs: 900,
    verifyMs: 100,
    next: { gapMs: 600, workMs: 3000, probability: 0.25 },
  };
  expect(AdapterRunSpec.safeParse({ ...spec, workload }).success).toBe(false);
  f.store.putJob({ ...job, spec: { ...job.spec, workload } });
  f.bench.start();
  await expect.poll(() => f.store.getTrial(trial.id)?.state).toBe("solving");
  const [solve] = f.runs.storeList({});
  if (!solve) throw new Error("solve missing");
  expect(solve.spec).toMatchObject({ workload, priority: 0 });
  const done = succeed(solve);
  f.store.putRun(done);
  f.runs.emit("change", { run: done });
  await expect.poll(() => f.store.getTrial(trial.id)?.state).toBe("verifying");
  expect(f.verify.mock.calls[0]?.[1].run.spec).not.toHaveProperty("workload");
  const verifyId = f.store.getTrial(trial.id)?.verifyRunId;
  expect(f.store.getRun(verifyId ?? "")?.spec).toMatchObject({ workload, priority: 1 });
});

it.each(["bundled", "external", "unpinned", "credentials", "wrong command", "wrong runtime"])(
  "only certifies a pinned independent SWE verifier (%s), including after restart",
  async (mode) => {
    const f = await fixture();
    const root = join(preparationBundle(), "examples/bench-adapters/swebench");
    const adapter = join(root, "adapter.py");
    const runtime = join(root, "runtime.py");
    const shared = [await pinInput(adapter), await pinInput(runtime)] as const;
    f.store.putJob({
      ...job,
      benchmarkSnapshot: Benchmark.parse({
        name: job.spec.benchmark,
        path: root,
        adapter: mode === "external" ? "/elsewhere/swebench/adapter.py" : adapter,
        passEnv: mode === "credentials" ? ["JUDGE"] : [],
        createdAt: at,
        updatedAt: at,
      }),
      benchmarkContent: {
        shared: mode === "unpinned" ? [shared[0]] : [...shared],
        digest: shared[0].digest,
        tasks: {},
      },
    });
    f.verify.mockResolvedValue({
      spec: {
        ...spec,
        command: mode === "wrong command" ? ["true"] : ["python", "/adapter/runtime.py", "verify"],
        mounts: [
          {
            source: mode === "wrong runtime" ? "/elsewhere/runtime.py" : runtime,
            target: "/adapter/runtime.py",
            mode: "ro",
          },
        ],
      },
      issues: [],
    });
    f.bench.start();
    await expect.poll(() => f.store.getTrial(trial.id)?.state).toBe("solving");
    const [solve] = f.runs.storeList({});
    if (!solve) throw new Error("solve missing");
    expect(holdsInference(solve)).toBe(true);
    const done = succeed(solve);
    f.store.putRun(done);
    f.runs.emit("change", { run: done });
    await expect.poll(() => f.store.getTrial(trial.id)?.state).toBe("verifying");
    const recovered = await f.restart();
    const verify = recovered.store.getRun(recovered.store.getTrial(trial.id)?.verifyRunId ?? "");
    if (!verify) throw new Error("verify missing");
    expect(holdsInference(verify)).toBe(mode !== "bundled");
    expect(verify.spec).not.toHaveProperty("inferenceFree");
    if (mode === "bundled") {
      const score = vi.spyOn(AdapterClient.prototype, "score").mockResolvedValue({
        score: 1,
        maxScore: 1,
        issues: [],
        invalid: false,
      });
      recovered.store.putRun(succeed(verify));
      recovered.bench.start();
      await expect.poll(() => recovered.store.getTrial(trial.id)?.state).toBe("done");
      expect(score).toHaveBeenCalledOnce();
      expect(score.mock.calls[0]?.[2].run).not.toHaveProperty("inferenceFree");
    }
    const copy = { ...verify.spec, inferenceFree: true };
    const submitted = await recovered.runs.submit(copy);
    expect(submitted).not.toHaveProperty("inferenceFree");
    expect(holdsInference(submitted)).toBe(true);
  },
);

it("rolls back the Run, event and Trial link if the linkage write fails before commit", async () => {
  const f = await fixture();
  let id = "";
  const put = f.store.putTrial.bind(f.store);
  vi.spyOn(f.store, "putTrial").mockImplementation((row) => {
    put(row);
    if (row.solveRunId) {
      id = row.solveRunId;
      throw new Error("interrupted before commit");
    }
  });
  const changed = vi.fn();
  f.runs.on("change", changed);
  f.bench.start();
  await expect.poll(() => f.store.getTrial(trial.id)?.state).toBe("done");
  expect(id).not.toBe("");
  expect(f.store.getTrial(trial.id)).toMatchObject({
    solveRunId: null,
    outcome: { evaluation: "invalid" },
  });
  expect(f.runs.storeList({})).toEqual([]);
  expect(f.runs.events(id)).toEqual([]);
  expect(changed).not.toHaveBeenCalled();
  expect(existsSync(f.runs.dirs(id).root)).toBe(false);
});

it("does not admit a Run when a cancellation commits during async preflight", async () => {
  const f = await fixture();
  const gate = Promise.withResolvers<DoctorCheck[]>();
  f.preflight.mockReturnValueOnce(gate.promise);
  f.bench.start();
  await expect.poll(() => f.preflight.mock.calls.length).toBe(1);
  await f.bench.cancel(job.id);
  gate.resolve([]);
  await expect.poll(() => f.store.getTrial(trial.id)?.state).toBe("done");
  expect(f.store.getTrial(trial.id)).toMatchObject({
    solveRunId: null,
    outcome: { evaluation: "unknown" },
  });
  expect(f.runs.storeList({})).toEqual([]);
});

it.each(["legacy", "cancelled", "rescore"])(
  "recovers a lone pending verifier (%s)",
  async (mode) => {
    const f = await fixture();
    const tags = { job: job.id, trial: trial.id, bench: job.spec.benchmark };
    const submit = (phase: string) =>
      f.runs.submit({ ...spec, group: "bench-job", tags: { ...tags, phase } });
    const solve = succeed(await submit("solve"));
    f.store.putRun(solve);
    const verify = await submit("verify");
    if (mode !== "legacy") f.store.putJob({ ...job, state: "cancelled", endedAt: at });
    f.store.putTrial(
      Trial.parse({
        ...trial,
        solveRunId: solve.id,
        state: mode === "legacy" ? "solving" : "verifying",
        verifyRunId: mode === "legacy" ? null : verify.id,
        history:
          mode === "rescore"
            ? [
                {
                  verifyRunId: null,
                  endedAt: at,
                  outcome: {
                    execution: "succeeded",
                    evaluation: "valid",
                    score: 1,
                    maxScore: 1,
                    issues: [],
                    cleanup: "done",
                  },
                },
              ]
            : [],
      }),
    );
    const recovered = await f.restart();
    expect(recovered.store.getRun(verify.id)?.state).toBe(
      mode === "cancelled" ? "cancelled" : "queued",
    );
    recovered.bench.start();
    await setImmediate();
    expect(recovered.store.getTrial(trial.id)?.verifyRunId).toBe(verify.id);
    expect(recovered.runs.storeList({})).toHaveLength(2);
    expect(f.verify).not.toHaveBeenCalled();
  },
);
