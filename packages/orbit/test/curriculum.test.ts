// Synthetic model results; real Store, report/gate logic, files, HTTP contracts and CLI parsing.
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createCurriculum,
  curriculumOptions,
  curriculumView,
  recordCurriculumEvidence,
} from "../src/bench/curriculum.ts";
import { evaluateGate } from "../src/bench/gates.ts";
import { revisionOf } from "../src/bench/revision.ts";
import { contentDigest } from "../src/bench/samples.ts";
import { buildReport } from "../src/bench/summary.ts";
import { splitTasks, taskSetDigest } from "../src/bench/task-sets.ts";
import { registerCurriculum } from "../src/cli/curriculum.ts";
import { OrbitClient } from "../src/client/index.ts";
import { ensureHome, orbitPaths, runDirs } from "../src/config/paths.ts";
import { CurriculumInput, type CurriculumPlan } from "../src/contracts/curriculum.ts";
import {
  BenchJob,
  GatePolicy,
  type GateReportRef,
  Outcome,
  Run,
  type TaskPartition,
  TrajectoryExportManifest,
  Trial,
} from "../src/contracts/index.ts";
import type { AppDeps } from "../src/daemon/app.ts";
import { errorResponse } from "../src/daemon/http.ts";
import { registerCurriculumRoutes } from "../src/daemon/routes/curriculum.ts";
import { inspectBundle } from "../src/lib/bundle.ts";
import { Store } from "../src/store/index.ts";
import { base } from "./fixtures/gate.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  for (const f of cleanups.splice(0).reverse()) f();
});
function setup() {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-20T00:00:00Z"));
  const tick = () => {
    vi.setSystemTime(Date.now() + 1000);
    return new Date().toISOString();
  };
  const root = mkdtempSync(join(tmpdir(), "orbit-curriculum-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = orbitPaths({ ORBIT_HOME: join(root, "home") });
  ensureHome(paths);
  const store = new Store(paths.db);
  cleanups.push(() => store.close());
  let counter = 0;
  const bundles = new Map<string, string>();
  const bundle = (text: string) => {
    const path = join(root, `bundle-${counter++}`);
    mkdirSync(path);
    writeFileSync(join(path, "AGENTS.md"), text, { mode: 0o600 });
    const revision = revisionOf({ ...base, bundleDigest: inspectBundle(path).digest });
    bundles.set(revision.revision, path);
    return revision;
  };
  const initial = bundle("Check the result.\n");
  const splits = Object.fromEntries(
    ["a", "b"].map((name) => [
      name,
      splitTasks(
        Array.from({ length: 18 }, (_, n) => ({
          id: `${name}/${n}`,
          title: null,
          supported: true,
          reason: null,
          tags: {},
        })),
        { evolve: 1 / 3, gate: 1 / 3, final: 1 / 3, seed: 1, out: "/unused" },
        {
          registration: name,
          identity: { id: name, version: "1", variant: null },
          source: { commit: "a".repeat(40), dirty: false },
          settingsSha256: "b".repeat(64),
        },
      ),
    ]),
  );
  function run(
    id: string,
    spec: unknown = { command: ["synthetic-model"], image: "fixture-image", auth: "fixture" },
  ) {
    const createdAt = tick();
    const value = Run.parse({
      id,
      spec,
      state: "succeeded",
      reason: null,
      exitCode: 0,
      node: "fixture",
      image: null,
      containerId: null,
      lease: null,
      code: null,
      cleanup: "done",
      note: "synthetic test fixture",
      createdAt,
      startedAt: createdAt,
      endedAt: tick(),
      tokens: {
        input: 100,
        output: 20,
        cachedInput: 0,
        cacheWrite: 0,
        reasoning: 0,
        calls: 1,
        source: "session",
      },
    });
    store.putRun(value);
    return value;
  }
  function job(
    name: string,
    partition: TaskPartition,
    revision = initial,
    score = 50,
    parent?: string,
    informedBy: string[] = [],
    seeds = 1,
    metric = "score",
  ) {
    const split = splits[name];
    if (!split) throw new Error("missing split");
    const id = `job-${counter++}`;
    const tasks = split.content[partition].trim().split("\n");
    const value = BenchJob.parse({
      id,
      spec: {
        benchmark: name,
        tasks,
        seeds,
        methods: [
          {
            name: "candidate",
            agent: "codex",
            auth: "fixture",
            model: base.model,
            effort: base.effort,
          },
        ],
        lineage: parent ? { candidate: { parent, informedBy } } : {},
      },
      metrics: metric === "score" ? [] : [{ name: metric, label: metric, primary: true }],
      revisions: { candidate: revision },
      taskSet: taskSetDigest(tasks),
      taskFile: {
        sha256: split.manifest.files[partition].sha256,
        frozen: { partition, manifest: split.manifest },
      },
      benchmarkSnapshot: {
        name,
        adapter: "harbor",
        path: `/fixture/${name}`,
        config: {},
        env: {},
        passEnv: [],
        labels: { identity: { id: name, name, version: "1" } },
        createdAt: "",
        updatedAt: "",
      },
      source: { commit: "a".repeat(40), describe: null, dirty: false },
      state: "done",
      createdAt: tick(),
      endedAt: null,
    });
    const trials = tasks.flatMap((task, i) =>
      Array.from({ length: seeds }, (_, seed) => {
        const execution = run(`${id}-${i}-${seed}-solve`);
        return Trial.parse({
          id: `${id}.${i}.${seed}`,
          jobId: id,
          task,
          method: "candidate",
          seed: seed + 1,
          state: "done",
          solveRunId: execution.id,
          verifyRunId: null,
          outcome: Outcome.parse({
            execution: "succeeded",
            evaluation: "valid",
            cleanup: "done",
            score,
            maxScore: 100,
            metrics: { [metric]: score },
            issues: [],
          }),
          createdAt: execution.createdAt,
          endedAt: execution.endedAt,
        });
      }),
    );
    value.endedAt = tick();
    store.putJob(value);
    for (const trial of trials) store.putTrial(trial);
    const report = buildReport(value, trials, "finished", 1, tick(), (id) => store.getRun(id));
    store.addReport(report);
    const ref: GateReportRef = { job: id, revision: 1, method: "candidate" };
    return { job: value, report, ref, trials };
  }
  const training = { a: job("a", "evolve"), b: job("b", "evolve") };
  const admission = { a: job("a", "gate"), b: job("b", "gate") };
  const final = job("a", "final");
  const policy = (name: string) =>
    GatePolicy.parse({
      version: 1,
      min_paired_tasks: 2,
      gate: {
        benchmark: name,
        tasks: { file: `${name}-gate.txt`, sha256: splits[name]?.manifest.files.gate.sha256 },
      },
    });
  const input: CurriculumInput = {
    name: "A then B versus B then A",
    initial: training.a.ref,
    stages: ["a", "b"].map((id) => ({
      id,
      template: training[id as "a" | "b"].ref,
      policy: policy(id),
      rounds: 1,
      tokens: 100000,
    })),
    orders: [
      { id: "ab", stages: ["a", "b"] },
      { id: "ba", stages: ["b", "a"] },
    ],
    replicates: 1,
    finals: [{ id: "heldout-a", baseline: final.ref }],
    finalTokens: 100000,
    editor: { model: "fixture-editor", effort: "medium", tokens: 10000 },
  };
  tick();
  function round(plan: CurriculumPlan, order: string, score = 70) {
    const next = curriculumView(store, plan.id).next.find((n) => n.order === order);
    if (!next || next.stage === null || !next.benchmark) throw new Error("stage unavailable");
    const parent = next.parent;
    const source =
      parent.revision === initial.revision
        ? training[next.benchmark as "a" | "b"]
        : job(next.benchmark, "evolve", parent);
    const informedBy = [source.trials[0]?.id ?? ""];
    const candidate = bundle(`Check the result and verify step ${counter}.\n`);
    const id = `editor-${counter++}`,
      inputDir = join(root, id, "input");
    mkdirSync(join(inputDir, "evidence"), { recursive: true });
    const parentPath = bundles.get(parent.revision);
    if (!parentPath) throw new Error("bundle missing");
    cpSync(parentPath, join(inputDir, "parent"), { recursive: true });
    writeFileSync(
      join(inputDir, "editor.json"),
      JSON.stringify({ model: "fixture-editor", effort: "medium" }),
    );
    const trial = source.trials[0];
    if (!trial) throw new Error("trial missing");
    writeFileSync(
      join(inputDir, "evidence", "manifest.json"),
      JSON.stringify(
        TrajectoryExportManifest.parse({
          version: 1,
          exporter: { name: "orbit", version: "fixture" },
          createdAt: tick(),
          format: "atif",
          reasoning: "none",
          filters: { jobs: [source.job.id], validOnly: true, outcome: "fail" },
          licenseNotice: "synthetic fixture",
          entries: [
            {
              run: trial.solveRunId,
              path: "trace.json",
              execution: "succeeded",
              cleanup: "done",
              exitCode: 0,
              contexts: [
                {
                  trial: trial.id,
                  job: source.job.id,
                  benchmark: next.benchmark,
                  task: trial.task,
                  method: "candidate",
                  revision: parent.revision,
                  revisionApproximate: false,
                  sample: { seed: 1 },
                  phase: "solve",
                  priorAttempt: false,
                  outcome: trial.outcome,
                },
              ],
              tokens: null,
              completeness: null,
              steps: 1,
              trajectories: 1,
            },
          ],
          files: [],
        }),
      ),
    );
    const editor = run(id, {
      command: ["python3", "/evolve-input/editor.py"],
      image: "fixture-image",
      auth: "fixture",
      mounts: [{ source: inputDir, target: "/evolve-input", mode: "ro" }],
      tags: {
        "evolve-parent": parent.revision,
        "evolve-job": source.job.id,
        "editor-model": "fixture-editor",
        "editor-effort": "medium",
      },
    });
    const candidatePath = bundles.get(candidate.revision);
    if (!candidatePath) throw new Error("candidate missing");
    mkdirSync(runDirs(paths, id).output, { recursive: true });
    cpSync(candidatePath, join(runDirs(paths, id).output, "bundle"), { recursive: true });
    const gateParent =
      parent.revision === initial.revision
        ? admission[next.benchmark as "a" | "b"]
        : job(next.benchmark, "gate", parent, 50);
    const gateChild = job(next.benchmark, "gate", candidate, score, parent.revision, informedBy);
    tick();
    const record = evaluateGate(store, {
      parent: parent.revision,
      child: candidate.revision,
      policy: policy(next.benchmark),
      taskSets: [
        { file: `${next.benchmark}-gate.txt`, content: splits[next.benchmark]?.content.gate },
      ],
      selections: [{ set: "gate", parent: gateParent.ref, child: gateChild.ref }],
    });
    tick();
    return {
      next,
      parent,
      candidate,
      editor,
      record,
      source,
      input: {
        kind: "stage" as const,
        order,
        replicate: 1,
        stage: next.stage,
        rounds: [{ editorRun: id, training: [source.ref], gate: record.id }],
        stop: "rounds-complete" as const,
      },
    };
  }
  function rescore(value: ReturnType<typeof job>, invalid = 1) {
    const trials = value.trials.map((trial, index) =>
      index < invalid
        ? {
            ...trial,
            outcome: Outcome.parse({
              ...trial.outcome,
              evaluation: "invalid",
              score: null,
              issues: ["synthetic invalid evaluation"],
            }),
          }
        : trial,
    );
    for (const trial of trials) store.putTrial(trial);
    const revision = store.reports(value.job.id).length + 1;
    const report = buildReport(value.job, trials, "rescore", revision, tick(), (id) =>
      store.getRun(id),
    );
    store.addReport(report);
    return { ...value, report, trials, ref: { ...value.ref, revision } };
  }
  function closePractice(plan: CurriculumPlan, score = 30) {
    for (const order of ["ab", "ba"])
      for (let stage = 0; stage < 2; stage++) {
        recordCurriculumEvidence(store, paths, plan.id, round(plan, order, score).input);
        tick();
      }
  }
  const app = new Hono();
  registerCurriculumRoutes(app, { store, paths } as AppDeps);
  app.onError((error, c) => errorResponse(c, error));
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) =>
    app.request(String(url).replace("/api/v1", ""), init),
  );
  const client = new OrbitClient({ url: "http://orbit.test", token: "fixture", pid: 0 });
  return {
    root,
    paths,
    store,
    tick,
    job,
    run,
    input,
    initial,
    admission,
    round,
    rescore,
    closePractice,
    client,
    app,
  };
}

describe("benchmark-order curricula", () => {
  it("carries each immutable report metric through options, HTTP client and CLI", async () => {
    const f = setup();
    const accuracy = f.job("a", "gate", f.initial, 70, undefined, [], 1, "accuracy");
    const options = curriculumOptions(f.store);
    expect(options.reports.find((report) => report.ref.job === f.admission.a.job.id)).toMatchObject(
      { metric: "score" },
    );
    expect(options.reports.find((report) => report.ref.job === accuracy.job.id)).toMatchObject({
      metric: "accuracy",
      validTasks: 6,
    });
    expect(await f.client.curriculum.options()).toEqual(options);
    const program = new Command();
    const printed = vi.fn();
    registerCurriculum(program, async () => f.client, printed);
    await program.parseAsync(["node", "fixture", "curriculum", "options"]);
    expect(printed.mock.calls[0]?.[1]).toEqual(options);
    const a = f.input.stages[0];
    if (!a) throw new Error("fixture stage missing");
    a.admission = [accuracy.ref];
    expect(() => createCurriculum(f.store, f.input)).toThrow(/needs one explicit.*found 0/);
    a.policy.gate.metric = "accuracy";
    const plan = createCurriculum(f.store, f.input);
    expect(plan.stages[0]?.admission[0]?.evidence.report.metric).toBe("accuracy");
  });

  it("reuses one automatic scan across stages and guards without changing frozen evidence or its digest", () => {
    const f = setup();
    const [a, b] = f.input.stages;
    if (!a || !b) throw new Error("missing fixture stages");
    a.policy.guard = [b.policy.gate];
    b.policy.guard = [a.policy.gate];
    const explicitInput = structuredClone(f.input);
    for (const stage of explicitInput.stages)
      stage.admission = [f.admission.b.ref, f.admission.a.ref];
    const jobCount = f.store.listJobs(-1).length;
    const list = vi.spyOn(f.store, "listJobs");
    const options = vi.spyOn(f.store, "curriculumOptionJobs");
    const reports = vi.spyOn(f.store, "reports");
    try {
      const explicit = createCurriculum(f.store, explicitInput);
      expect(list).not.toHaveBeenCalled();
      expect(options).not.toHaveBeenCalled();
      reports.mockClear();
      const automatic = createCurriculum(f.store, f.input);
      expect(list).toHaveBeenCalledExactlyOnceWith(-1);
      expect(options).not.toHaveBeenCalled();
      expect(reports).toHaveBeenCalledTimes(jobCount + 4);
      for (const admission of Object.values(f.admission))
        expect(reports.mock.calls.filter(([id]) => id === admission.job.id)).toHaveLength(1);
      expect(automatic.stages).toEqual(explicit.stages);
      expect(automatic.finals).toEqual(explicit.finals);
      expect(automatic.stages.map((stage) => stage.admission.map(({ set }) => set))).toEqual([
        ["gate", "guard:0"],
        ["gate", "guard:0"],
      ]);
      expect(automatic.digest).toBe(
        contentDigest({
          input: CurriculumInput.parse(f.input),
          initial: explicit.initial,
          stages: explicit.stages,
          finals: explicit.finals,
        }),
      );
    } finally {
      list.mockRestore();
      options.mockRestore();
      reports.mockRestore();
    }
  });

  it("defers the scan until the first automatic stage when earlier admission is explicit", () => {
    const f = setup();
    const [a, b] = f.input.stages;
    if (!a || !b) throw new Error("missing fixture stages");
    a.policy.guard = [b.policy.gate];
    b.policy.guard = [a.policy.gate];
    a.admission = [f.admission.a.ref, f.admission.b.ref];
    const events: string[] = [];
    const listJobs = f.store.listJobs.bind(f.store);
    const getJob = f.store.getJob.bind(f.store);
    const list = vi.spyOn(f.store, "listJobs").mockImplementation((limit) => {
      events.push("scan");
      return listJobs(limit);
    });
    const get = vi.spyOn(f.store, "getJob").mockImplementation((id) => {
      events.push(`job:${id}`);
      return getJob(id);
    });
    try {
      const plan = createCurriculum(f.store, f.input);
      expect(plan.stages).toHaveLength(2);
      expect(list).toHaveBeenCalledExactlyOnceWith(-1);
      expect(events.slice(0, 5)).toEqual([
        `job:${f.input.initial.job}`,
        `job:${f.admission.a.job.id}`,
        `job:${f.admission.b.job.id}`,
        `job:${a.template.job}`,
        "scan",
      ]);
    } finally {
      list.mockRestore();
      get.mockRestore();
    }
  });

  it.each(["running", "unfrozen"] as const)(
    "retains a %s match in ambiguity counts and rejects it alone on a later request",
    (invalid) => {
      const f = setup();
      createCurriculum(f.store, f.input);
      const duplicate = f.job("a", "gate");
      const taskFile = duplicate.job.taskFile;
      if (!taskFile) throw new Error("missing fixture task file");
      f.store.putJob({
        ...duplicate.job,
        ...(invalid === "running"
          ? { state: "running" as const }
          : { taskFile: { sha256: taskFile.sha256 } }),
      });
      expect(() => createCurriculum(f.store, f.input)).toThrow(/a\/gate.*found 2/);
      f.store.deleteJob(f.admission.a.job.id);
      expect(() => createCurriculum(f.store, f.input)).toThrow(
        invalid === "running"
          ? /finished, clean-source, task-file evaluations required/
          : /admission baseline must use the frozen gate partition/,
      );
      expect(f.store.listCurricula()).toHaveLength(1);
    },
  );

  it("retains every matching report revision instead of resolving ambiguity by latest report", () => {
    const f = setup();
    f.rescore(f.admission.a);
    expect(() => createCurriculum(f.store, f.input)).toThrow(/a\/gate.*found 2/);
    expect(f.store.listCurricula()).toEqual([]);
  });

  it("queries only finished frozen jobs without changing option order or truncating older evidence", () => {
    const f = setup();
    vi.setSystemTime(new Date("2026-11-21T00:00:00Z"));
    const first = f.job("a", "evolve");
    vi.setSystemTime(new Date("2026-11-21T00:00:00Z"));
    const second = f.job("b", "gate");
    expect(first.job.createdAt).toBe(second.job.createdAt);
    f.rescore(first);
    // Older frozen records can lack later defaulted fields without losing their eligibility.
    f.store.db
      .prepare(
        "UPDATE bench_jobs SET doc = json_remove(doc, '$.folder', '$.metrics', '$.resources') WHERE id = ?",
      )
      .run(first.job.id);
    f.store.tx(() => {
      for (let index = 0; index < 240; index++) {
        const job = {
          ...first.job,
          id: `ordinary-${index}`,
          createdAt: "2026-11-22T00:00:00Z",
          taskFile: index % 2 ? { sha256: "a".repeat(64) } : undefined,
        };
        f.store.putJob(job);
        f.store.addReport({ ...first.report, jobId: job.id });
      }
      for (const state of ["running", "cancelled"] as const)
        f.store.putJob({ ...first.job, id: state, state });
    });
    expect(f.store.listJobs().every((job) => job.id.startsWith("ordinary-"))).toBe(true);
    const all = f.store.listJobs(-1);
    const eligible = all.filter((job) => job.state === "done" && job.taskFile?.frozen);
    const previousQuery = vi
      .spyOn(f.store, "curriculumOptionJobs")
      .mockReturnValue(all.filter((job) => job.state === "done"));
    const expected = curriculumOptions(f.store);
    previousQuery.mockRestore();

    const parse = vi.spyOn(BenchJob, "parse");
    const reports = vi.spyOn(f.store, "reports");
    const list = vi.spyOn(f.store, "listJobs");
    try {
      const actual = curriculumOptions(f.store);
      expect(actual).toEqual(expected);
      expect(actual.reports.slice(0, 3).map((option) => option.ref)).toEqual([
        second.ref,
        first.ref,
        { ...first.ref, revision: 2 },
      ]);
      expect(actual.reports.find((option) => option.ref.job === f.input.initial.job)).toBeDefined();
      expect(parse.mock.calls.map(([job]) => (job as BenchJob).id)).toEqual(
        eligible.map((job) => job.id),
      );
      expect(reports.mock.calls.map(([id]) => id)).toEqual(eligible.map((job) => job.id));
      expect(list).not.toHaveBeenCalled();
    } finally {
      parse.mockRestore();
      reports.mockRestore();
      list.mockRestore();
    }
  });

  it("still validates report matrices, plan identity, source and exact revisions after SQL selection", () => {
    const f = setup();
    const expected = curriculumOptions(f.store);
    const dirty = f.job("a", "evolve");
    if (!dirty.job.source) throw new Error("missing fixture source");
    f.store.putJob({ ...dirty.job, source: { ...dirty.job.source, dirty: true } });
    const approximate = f.job("a", "gate");
    f.store.putJob({
      ...approximate.job,
      revisions: { candidate: { ...f.initial, approximate: true } },
    });
    const plan = f.job("b", "gate");
    const matrix = f.job("b", "evolve");
    const method = matrix.report.methods[0];
    const entry = method?.entries[0];
    if (!method || !entry) throw new Error("missing fixture report entries");
    const malformedReports = [
      { ...plan.report, planDigest: `sha256:${"c".repeat(64)}` },
      {
        ...matrix.report,
        methods: [{ ...method, entries: [entry, entry, ...method.entries.slice(2)] }],
      },
    ];
    // Reproduce invalid stored evidence; production reports remain immutable.
    for (const report of malformedReports)
      f.store.db
        .prepare("UPDATE bench_reports SET doc = ? WHERE job_id = ? AND revision = ?")
        .run(JSON.stringify(report), report.jobId, report.revision);
    expect(f.store.curriculumOptionJobs()).toHaveLength(expected.reports.length + 4);
    expect(curriculumOptions(f.store)).toEqual(expected);
  });

  it("refuses to freeze an incomplete final baseline and exposes its valid coverage", () => {
    const f = setup();
    const invalid = f.rescore(f.job("a", "final", f.initial, 50, undefined, [], 2));
    expect(invalid.report.methods[0]?.valid).toBe(11);
    f.input.finals = [{ id: "heldout-a", baseline: invalid.ref }];
    expect(
      curriculumOptions(f.store).reports.find(
        (option) =>
          option.ref.job === invalid.ref.job && option.ref.revision === invalid.ref.revision,
      ),
    ).toMatchObject({ tasks: 6, validTasks: 5 });
    expect(() => createCurriculum(f.store, f.input)).toThrow(
      /final baseline requires valid evaluations/,
    );
    expect(f.store.listCurricula()).toEqual([]);
  });

  it("fails closed for an archived incomplete baseline, including unchanged baseline reuse", () => {
    const f = setup();
    const plan = createCurriculum(f.store, f.input);
    f.closePractice(plan);
    const final = plan.finals[0];
    const baseline = plan.input.finals[0];
    if (!final || !baseline) throw new Error("fixture final missing");
    const saved = recordCurriculumEvidence(f.store, f.paths, plan.id, {
      kind: "final",
      order: "ab",
      replicate: 1,
      dataset: baseline.id,
      report: baseline.baseline,
    });
    const legacy = structuredClone(plan);
    const entry = legacy.finals[0]?.evidence.report.methods[0]?.entries[0];
    if (!entry) throw new Error("fixture sample missing");
    entry.evaluation = "invalid";
    entry.value = null;
    // Reproduce an older frozen plan; production code never rewrites a plan.
    f.store.db
      .prepare("UPDATE bench_curricula SET doc = ? WHERE id = ?")
      .run(JSON.stringify(legacy), plan.id);
    const before = f.store.curriculumEvidence(plan.id);
    const view = curriculumView(f.store, plan.id);
    expect(view.next.every((chain) => chain.status === "blocked")).toBe(true);
    expect(view.next[0]?.reasons.join(" ")).toContain("Create a new comparison");
    expect(
      view.comparison.every((cell) => cell.status === "incomplete" && cell.diff === null),
    ).toBe(true);
    expect(view.notes.join(" ")).toContain("historical frozen final baseline");
    expect(() =>
      recordCurriculumEvidence(f.store, f.paths, plan.id, { ...saved.input, order: "ba" }),
    ).toThrow(/Create a new comparison/);
    expect(f.store.getCurriculum(plan.id)).toEqual(legacy);
    expect(f.store.curriculumEvidence(plan.id)).toEqual(before);
    expect(saved.complete).toBe(true);
  });

  it("repairs invalid final evaluations without dropping old costs or allowing valid-result replacement", () => {
    const f = setup();
    const plan = createCurriculum(f.store, f.input);
    f.closePractice(plan);
    const original = f.job("a", "final");
    const invalid = f.rescore(original);
    const input = {
      kind: "final" as const,
      order: "ab",
      replicate: 1,
      dataset: "heldout-a",
      report: invalid.ref,
    };
    const first = recordCurriculumEvidence(f.store, f.paths, plan.id, input);
    expect(first.complete).toBe(true);
    const partial = curriculumView(f.store, plan.id);
    expect(partial.next.find((chain) => chain.order === "ab")?.status).toBe("blocked");
    expect(partial.comparison.find((cell) => cell.order === "ab")).toMatchObject({
      status: "incomplete",
      result: { tasks: 5 },
      diff: null,
    });
    const fixed = f.job("a", "final", f.initial, 30);
    const correction = recordCurriculumEvidence(f.store, f.paths, plan.id, {
      ...input,
      supersedes: first.id,
      report: fixed.ref,
    });
    expect(correction.complete).toBe(true);
    expect(correction.tokens).toBe(first.tokens + 720);
    expect(correction.runs).toHaveLength(12);
    expect(correction.reports.map((report) => report.jobId)).toEqual(
      expect.arrayContaining([invalid.job.id, fixed.job.id]),
    );
    const view = curriculumView(f.store, plan.id);
    expect(view.superseded).toEqual([first]);
    expect(view.comparison.find((cell) => cell.order === "ab")).toMatchObject({
      status: "measured",
      diff: { mean: -20 },
    });
    const better = f.job("a", "final", f.initial, 90);
    expect(() =>
      recordCurriculumEvidence(f.store, f.paths, plan.id, {
        ...input,
        supersedes: correction.id,
        report: better.ref,
      }),
    ).toThrow(/only incomplete accounting or an invalid final report/);
    expect(() =>
      recordCurriculumEvidence(f.store, f.paths, plan.id, {
        ...input,
        order: "ba",
        report: original.ref,
      }),
    ).toThrow(/cannot be reused across orders/);
  });

  it("can repair earlier final datasets despite later invalid finals without changing endpoint or conditions", () => {
    const f = setup();
    const baselineB = f.job("b", "final");
    f.input.finals.push({ id: "heldout-b", baseline: baselineB.ref });
    const plan = createCurriculum(f.store, f.input);
    f.closePractice(plan);
    const originals = [f.job("a", "final"), f.job("b", "final")];
    const saved = originals.map((original, index) =>
      recordCurriculumEvidence(f.store, f.paths, plan.id, {
        kind: "final",
        order: "ab",
        replicate: 1,
        dataset: index ? "heldout-b" : "heldout-a",
        report: original.ref,
      }),
    );
    const legacy = saved.map((row, index) => {
      const original = originals[index];
      if (!original || row.input.kind !== "final") throw new Error("fixture final missing");
      const invalid = f.rescore(original);
      const changed = {
        ...row,
        input: { ...row.input, report: invalid.ref },
        reports: [...row.reports, invalid.report],
      };
      f.store.db
        .prepare("UPDATE bench_curriculum_evidence SET doc = ? WHERE id = ?")
        .run(JSON.stringify(changed), row.id);
      return changed;
    });
    const first = legacy[0];
    if (!first) throw new Error("fixture final missing");
    const wrongBenchmark = f.job("b", "final");
    expect(() =>
      recordCurriculumEvidence(f.store, f.paths, plan.id, {
        ...first.input,
        supersedes: first.id,
        report: wrongBenchmark.ref,
      }),
    ).toThrow(/common frozen conditions/);
    expect(() =>
      recordCurriculumEvidence(f.store, f.paths, plan.id, {
        ...first.input,
        supersedes: first.id,
        dataset: "heldout-b",
        report: wrongBenchmark.ref,
      }),
    ).toThrow(/retain its final dataset/);
    for (const row of legacy) {
      const fixed = f.job(row.input.dataset === "heldout-a" ? "a" : "b", "final");
      const correction = recordCurriculumEvidence(f.store, f.paths, plan.id, {
        ...row.input,
        supersedes: row.id,
        report: fixed.ref,
      });
      expect(correction.complete).toBe(true);
      expect(correction.tokens).toBe(row.tokens + 720);
    }
    expect(
      curriculumView(f.store, plan.id).next.find((chain) => chain.order === "ab")?.status,
    ).toBe("done");
  });

  it("keeps replacement costs over budget and reports the blocker through HTTP and CLI", async () => {
    const f = setup();
    f.input.finalTokens = 1000;
    const plan = createCurriculum(f.store, f.input);
    f.closePractice(plan);
    const invalid = f.rescore(f.job("a", "final"));
    const first = recordCurriculumEvidence(f.store, f.paths, plan.id, {
      kind: "final",
      order: "ab",
      replicate: 1,
      dataset: "heldout-a",
      report: invalid.ref,
    });
    const fixed = f.job("a", "final");
    const correction = recordCurriculumEvidence(f.store, f.paths, plan.id, {
      ...first.input,
      supersedes: first.id,
      report: fixed.ref,
    });
    expect(correction).toMatchObject({
      complete: false,
      tokens: 1440,
      unknownRuns: [],
      pendingJobs: [],
    });
    const better = f.job("a", "final", f.initial, 90);
    expect(() =>
      recordCurriculumEvidence(f.store, f.paths, plan.id, {
        ...correction.input,
        supersedes: correction.id,
        report: better.ref,
      }),
    ).toThrow(/cannot replace a valid final report/);
    const same = recordCurriculumEvidence(f.store, f.paths, plan.id, {
      ...correction.input,
      supersedes: correction.id,
      extraJobs: [],
      extraRuns: [],
    });
    expect(same).toMatchObject({ complete: false, tokens: 1440 });
    expect(same.runs).toHaveLength(12);
    const view = await f.client.curriculum.show(plan.id);
    const chain = view.next.find((item) => item.order === "ab");
    expect(chain?.budgetBlockers).toEqual([
      {
        kind: "final",
        stage: null,
        stageId: null,
        evidence: [same.id],
        charged: 1440,
        limit: 1000,
        excess: 440,
      },
    ]);
    expect(chain?.status).toBe("blocked");
    expect(chain?.reasons.join(" ")).not.toContain(
      "Attach a correction to the incomplete record before continuing",
    );
    expect(view.superseded).toEqual([first, correction]);
    expect(same.reports.map((report) => report.jobId)).toEqual(
      expect.arrayContaining([invalid.job.id, fixed.job.id]),
    );
    for (const command of ["show", "next"]) {
      let output = "";
      const cli = new Command();
      registerCurriculum(
        cli,
        async () => f.client,
        (_json, _value, format) => {
          output = format();
        },
      );
      await cli.parseAsync(["curriculum", command, plan.id], { from: "user" });
      const plain = output.replaceAll(",", "");
      expect(plain).toMatch(/budget|reserve/i);
      expect(plain).toContain("1440");
      expect(plain).toContain("1000");
      expect(plain).toContain("440");
    }
    let json: unknown;
    const cli = new Command();
    registerCurriculum(
      cli,
      async () => f.client,
      (_json, value) => {
        json = value;
      },
    );
    await cli.parseAsync(["curriculum", "next", plan.id, "--order", "ab", "--json"], {
      from: "user",
    });
    expect(json).toMatchObject({ next: [{ order: "ab", budgetBlockers: chain?.budgetBlockers }] });
  });
  it("keeps the exceeded stage budget attached to its original stage and refreshes repaired usage", () => {
    const f = setup();
    f.input.editor.tokens = 200;
    f.input.replicates = 2;
    for (const stage of f.input.stages) stage.tokens = stage.id === "a" ? 800 : 2000;
    const plan = createCurriculum(f.store, f.input);
    const round = f.round(plan, "ab", 30);
    const first = recordCurriculumEvidence(f.store, f.paths, plan.id, round.input);
    expect(first).toMatchObject({ complete: false, tokens: 840, unknownRuns: [], pendingJobs: [] });
    const blocked = curriculumView(f.store, plan.id).next.find((chain) => chain.order === "ab");
    expect(blocked).toMatchObject({ status: "blocked", stage: 1, benchmark: "b", tokens: 2000 });
    expect(blocked?.budgetBlockers).toEqual([
      {
        kind: "stage",
        stage: 0,
        stageId: "a",
        evidence: [first.id],
        charged: 840,
        limit: 800,
        excess: 40,
      },
    ]);
    expect(
      curriculumView(f.store, plan.id)
        .next.filter((chain) => chain.order !== "ab" || chain.replicate !== 1)
        .every((chain) => chain.budgetBlockers.length === 0),
    ).toBe(true);
    f.tick();
    const same = recordCurriculumEvidence(f.store, f.paths, plan.id, {
      ...first.input,
      supersedes: first.id,
      extraRuns: [],
      extraJobs: [],
    });
    expect(same).toMatchObject({ complete: false, tokens: 840 });
    expect(same.runs.map((run) => run.id).sort()).toEqual(first.runs.map((run) => run.id).sort());
    const execution = same.runs.find((run) => run.id !== round.editor.id);
    if (!execution?.tokens) throw new Error("fixture execution usage missing");
    f.store.putRun({ ...execution, tokens: { ...execution.tokens, input: 40, output: 0 } });
    const beforeCorrection = curriculumView(f.store, plan.id);
    expect(beforeCorrection.evidence.find((row) => row.id === same.id)?.tokens).toBe(840);
    expect(beforeCorrection.next.find((chain) => chain.order === "ab")?.budgetBlockers).toEqual([
      {
        kind: "stage",
        stage: 0,
        stageId: "a",
        evidence: [same.id],
        charged: 840,
        limit: 800,
        excess: 40,
      },
    ]);
    f.tick();
    const repaired = recordCurriculumEvidence(f.store, f.paths, plan.id, {
      ...same.input,
      supersedes: same.id,
    });
    expect(repaired).toMatchObject({ complete: true, tokens: 760 });
    expect(repaired.runs.map((run) => run.id).sort()).toEqual(
      same.runs.map((run) => run.id).sort(),
    );
    const view = curriculumView(f.store, plan.id);
    expect(view.next.find((chain) => chain.order === "ab")).toMatchObject({
      status: "stage",
      stage: 1,
      benchmark: "b",
      budgetBlockers: [],
    });
    expect(view.superseded).toEqual([first, same]);
    expect(f.store.getCurriculum(plan.id)).toEqual(plan);
  });

  it("charges the common final reserve across datasets without mixing orders or superseded attempts", () => {
    const f = setup();
    const baselineB = f.job("b", "final");
    f.input.finals.push({ id: "heldout-b", baseline: baselineB.ref });
    f.input.finalTokens = 1000;
    const plan = createCurriculum(f.store, f.input);
    f.closePractice(plan);
    const firstReport = f.job("a", "final");
    const first = recordCurriculumEvidence(f.store, f.paths, plan.id, {
      kind: "final",
      order: "ab",
      replicate: 1,
      dataset: "heldout-a",
      report: firstReport.ref,
    });
    expect(first).toMatchObject({ complete: true, tokens: 720 });
    expect(
      curriculumView(f.store, plan.id).next.find((chain) => chain.order === "ab")?.budgetBlockers,
    ).toEqual([]);
    const secondReport = f.job("b", "final");
    const second = recordCurriculumEvidence(f.store, f.paths, plan.id, {
      kind: "final",
      order: "ab",
      replicate: 1,
      dataset: "heldout-b",
      report: secondReport.ref,
    });
    expect(second).toMatchObject({
      complete: false,
      tokens: 720,
      unknownRuns: [],
      pendingJobs: [],
    });
    const same = recordCurriculumEvidence(f.store, f.paths, plan.id, {
      ...second.input,
      supersedes: second.id,
    });
    expect(same).toMatchObject({ complete: false, tokens: 720 });
    const view = curriculumView(f.store, plan.id);
    expect(view.next.find((chain) => chain.order === "ab")).toMatchObject({
      status: "blocked",
      budgetBlockers: [
        {
          kind: "final",
          stage: null,
          stageId: null,
          evidence: [first.id, same.id],
          charged: 1440,
          limit: 1000,
          excess: 440,
        },
      ],
    });
    expect(view.next.find((chain) => chain.order === "ba")).toMatchObject({
      status: "final",
      budgetBlockers: [],
    });
    expect(view.superseded).toEqual([second]);
    expect(view.evidence.filter((row) => row.input.kind === "final").map((row) => row.id)).toEqual([
      first.id,
      same.id,
    ]);
    expect(f.store.getCurriculum(plan.id)).toEqual(plan);
  });

  it("reports both exceeded reserve and invalid final coverage instead of promising a cost-free repair", () => {
    const f = setup();
    f.input.finalTokens = 500;
    const plan = createCurriculum(f.store, f.input);
    f.closePractice(plan);
    const invalid = f.rescore(f.job("a", "final"));
    const row = recordCurriculumEvidence(f.store, f.paths, plan.id, {
      kind: "final",
      order: "ab",
      replicate: 1,
      dataset: "heldout-a",
      report: invalid.ref,
    });
    const view = curriculumView(f.store, plan.id);
    const chain = view.next.find((item) => item.order === "ab");
    expect(chain?.budgetBlockers).toEqual([
      {
        kind: "final",
        stage: null,
        stageId: null,
        evidence: [row.id],
        charged: 720,
        limit: 500,
        excess: 220,
      },
    ]);
    expect(chain?.reasons.join(" ")).toMatch(/final report.*lacks valid evaluations/);
    expect(chain?.reasons.join(" ")).toContain("does not remove earlier attempts");
    expect(view.comparison.find((cell) => cell.order === "ab")).toMatchObject({
      status: "incomplete",
      result: { tasks: 5 },
      diff: null,
    });
  });

  it.each([800, 840, 1000])(
    "keeps unknown usage and pending jobs visible with a %i-token stage budget",
    (budget) => {
      const f = setup();
      f.input.editor.tokens = 200;
      for (const stage of f.input.stages) stage.tokens = budget;
      const plan = createCurriculum(f.store, f.input);
      const round = f.round(plan, "ab", 30);
      const extra = f.run("unknown-extra");
      f.store.putRun({ ...extra, tokens: null });
      const source = f.store.getJob(f.input.initial.job);
      if (!source) throw new Error("fixture source missing");
      const pending = { ...source, id: "pending-extra", state: "running" as const, endedAt: null };
      f.store.putJob(pending);
      const row = recordCurriculumEvidence(f.store, f.paths, plan.id, {
        ...round.input,
        extraRuns: [extra.id],
        extraJobs: [pending.id],
      });
      expect(row).toMatchObject({
        complete: false,
        tokens: 840,
        unknownRuns: [extra.id],
        pendingJobs: [pending.id],
      });
      const chain = curriculumView(f.store, plan.id).next.find((item) => item.order === "ab");
      expect(chain?.status).toBe("blocked");
      expect(chain?.reasons.join(" ")).toContain("pending");
      expect(chain?.reasons.join(" ")).toContain("unknown usage");
      expect(chain?.budgetBlockers).toEqual(
        budget < row.tokens
          ? [
              {
                kind: "stage",
                stage: 0,
                stageId: "a",
                evidence: [row.id],
                charged: 840,
                limit: 800,
                excess: 40,
              },
            ]
          : [],
      );
      if (budget < row.tokens)
        expect(chain?.reasons.join(" ")).not.toContain(
          "Attach a correction to the incomplete record before continuing",
        );
    },
  );

  it("freezes equal benchmark doses, shared initial conditions and explicit order without launching work", async () => {
    const f = setup();
    const plan = await f.client.curriculum.create(f.input);
    expect((await f.client.curriculum.list())[0]).toEqual(plan);
    const view = await f.client.curriculum.show(plan.id);
    expect(view.next.map((n) => n.benchmark)).toEqual(["a", "b"]);
    expect(view.comparison.every((c) => c.status === "not_run" && c.diff === null)).toBe(true);
    expect(() =>
      createCurriculum(f.store, {
        ...f.input,
        orders: [
          { id: "ab", stages: ["a", "b"] },
          { id: "aa", stages: ["a", "a"] },
        ],
      }),
    ).toThrow(/each stage exactly once/);
    const output: unknown[] = [];
    const cli = new Command();
    registerCurriculum(
      cli,
      async () => f.client,
      (_json, value) => {
        output.push(value);
      },
    );
    await cli.parseAsync(["curriculum", "next", plan.id, "--order", "ab", "--json"], {
      from: "user",
    });
    expect(output).toHaveLength(1);
    for (const option of ["0", "NaN", "-1", "1.5"]) {
      const invalid = new Command();
      registerCurriculum(
        invalid,
        async () => f.client,
        () => {},
      );
      await expect(
        invalid.parseAsync(["curriculum", "next", plan.id, "--replicate", option], {
          from: "user",
        }),
      ).rejects.toThrow(/positive integer/);
    }
    const unknown = new Command();
    registerCurriculum(
      unknown,
      async () => f.client,
      () => {},
    );
    await expect(
      unknown.parseAsync(["curriculum", "next", plan.id, "--order", "missing"], { from: "user" }),
    ).rejects.toThrow(/No frozen chain/);
  });
  it("requires real editing provenance and carries accepted versions across different benchmarks", () => {
    const f = setup();
    const plan = createCurriculum(f.store, f.input);
    expect(() =>
      recordCurriculumEvidence(f.store, f.paths, plan.id, {
        kind: "stage",
        order: "ab",
        replicate: 1,
        stage: 0,
        rounds: [],
        stop: "rounds-complete",
      }),
    ).toThrow(/RSI evidence/);
    const first = f.round(plan, "ab");
    expect(first.record.verdict.decision).toBe("accept");
    const evidence = recordCurriculumEvidence(f.store, f.paths, plan.id, first.input);
    expect(evidence.complete).toBe(true);
    expect(evidence.endpoint).toBe(first.candidate.revision);
    const next = curriculumView(f.store, plan.id).next[0];
    expect(next?.benchmark).toBe("b");
    expect(next?.parent.revision).toBe(first.candidate.revision);
    const second = f.round(plan, "ab");
    const badEditor = {
      ...second.editor,
      spec: {
        ...second.editor.spec,
        tags: { ...second.editor.spec.tags, "evolve-parent": f.initial.revision },
      },
    };
    f.store.putRun(badEditor);
    expect(() => recordCurriculumEvidence(f.store, f.paths, plan.id, second.input)).toThrow(
      /continuation/,
    );
    f.store.putRun(second.editor);
    writeFileSync(
      join(runDirs(f.paths, second.editor.id).output, "bundle", "AGENTS.md"),
      "Different candidate\n",
    );
    expect(() => recordCurriculumEvidence(f.store, f.paths, plan.id, second.input)).toThrow(
      /output bundle differs/,
    );
  });
  it("rejects a warm editor even after successful cleanup with known single-session usage", () => {
    const f = setup();
    const plan = createCurriculum(f.store, f.input);
    const round = f.round(plan, "ab");
    f.store.putRun(
      Run.parse({ ...round.editor, spec: { ...round.editor.spec, timeoutMin: 10, warm: {} } }),
    );
    expect(() => recordCurriculumEvidence(f.store, f.paths, plan.id, round.input)).toThrow(
      /warm development environments cannot be formal editor/,
    );
    expect(f.store.curriculumEvidence(plan.id)).toEqual([]);
    expect(curriculumView(f.store, plan.id).next[0]?.stage).toBe(0);
  });
  it("keeps warm auxiliary costs unknown instead of charging only their latest session", () => {
    const f = setup();
    const plan = createCurriculum(f.store, f.input);
    const round = f.round(plan, "ab");
    const extra = f.run("warm-development", {
      command: ["synthetic-model"],
      image: "fixture-image",
      auth: "fixture",
      timeoutMin: 10,
      warm: {},
    });
    expect(extra.tokens?.input).toBe(100);
    const result = recordCurriculumEvidence(f.store, f.paths, plan.id, {
      ...round.input,
      extraRuns: [extra.id],
    });
    expect(result.complete).toBe(false);
    expect(result.unknownRuns).toEqual([extra.id]);
    expect(result.runs.some((run) => run.id === extra.id)).toBe(true);
    expect(result.tokens).toBe(
      result.runs
        .filter((run) => run.id !== extra.id)
        .reduce((sum, run) => sum + (run.tokens?.input ?? 0) + (run.tokens?.output ?? 0), 0),
    );
    expect(curriculumView(f.store, plan.id).next[0]?.status).toBe("blocked");
    f.tick();
    const correction = recordCurriculumEvidence(f.store, f.paths, plan.id, {
      ...round.input,
      supersedes: result.id,
    });
    expect(correction.complete).toBe(false);
    expect(correction.unknownRuns).toEqual([extra.id]);
    expect(correction.tokens).toBe(result.tokens);
  });
  it("blocks continuation from a legacy complete warm snapshot without rewriting its evidence", () => {
    const f = setup();
    const plan = createCurriculum(f.store, f.input);
    const first = f.round(plan, "ab");
    const saved = recordCurriculumEvidence(f.store, f.paths, plan.id, first.input);
    const second = f.round(plan, "ab");
    const legacy = {
      ...saved,
      tokens: 100001,
      runs: saved.runs.map((run) =>
        run.id === first.editor.id
          ? Run.parse({ ...run, spec: { ...run.spec, timeoutMin: 10, warm: {} } })
          : run,
      ),
    };
    f.store.db
      .prepare("UPDATE bench_curriculum_evidence SET doc = ? WHERE id = ?")
      .run(JSON.stringify(legacy), saved.id);
    expect(f.store.getRun(first.editor.id)?.spec.warm).toBeUndefined();
    const next = curriculumView(f.store, plan.id).next.find((row) => row.order === "ab");
    expect(next?.status).toBe("blocked");
    expect(next?.reasons.join(" ")).toContain("Create a new comparison");
    expect(next?.budgetBlockers).toEqual([]);
    expect(() => recordCurriculumEvidence(f.store, f.paths, plan.id, second.input)).toThrow(
      /Create a new comparison/,
    );
    expect(f.store.curriculumEvidence(plan.id)).toEqual([legacy]);
    expect(legacy.complete).toBe(true);
  });
  it("invalidates legacy warm comparisons and blocks finals while retaining frozen records", () => {
    const f = setup();
    const plan = createCurriculum(f.store, f.input);
    for (const order of ["ab", "ba"])
      for (let stage = 0; stage < 2; stage++) {
        const round = f.round(plan, order);
        recordCurriculumEvidence(f.store, f.paths, plan.id, round.input);
        f.tick();
      }
    const chain = curriculumView(f.store, plan.id).next.find((row) => row.order === "ab");
    if (!chain) throw new Error("fixture chain missing");
    const final = f.job("a", "final", chain.parent, 65);
    recordCurriculumEvidence(f.store, f.paths, plan.id, {
      kind: "final",
      order: "ab",
      replicate: 1,
      dataset: "heldout-a",
      report: final.ref,
    });
    const first = f.store.curriculumEvidence(plan.id)[0];
    if (!first) throw new Error("fixture evidence missing");
    const legacy = {
      ...first,
      runs: first.runs.map((run) =>
        Run.parse({ ...run, spec: { ...run.spec, timeoutMin: 10, warm: {} } }),
      ),
    };
    f.store.db
      .prepare("UPDATE bench_curriculum_evidence SET doc = ? WHERE id = ?")
      .run(JSON.stringify(legacy), first.id);
    const before = f.store.curriculumEvidence(plan.id);
    const view = curriculumView(f.store, plan.id);
    expect(view.next.every((row) => row.status === "blocked")).toBe(true);
    expect(view.notes.join(" ")).toContain("Historical warm development records are preserved");
    expect(view.comparison.find((row) => row.order === "ab")).toMatchObject({
      status: "incomplete",
      result: { mean: 65 },
      diff: null,
    });
    expect(() =>
      recordCurriculumEvidence(f.store, f.paths, plan.id, {
        kind: "final",
        order: "ba",
        replicate: 1,
        dataset: "heldout-a",
        report: f.input.finals[0]?.baseline,
      }),
    ).toThrow(/every order/);
    expect(f.store.curriculumEvidence(plan.id)).toEqual(before);
  });
  it("retains a rejected parent and allows an append-only correction after missing usage is filled", () => {
    const f = setup();
    const plan = createCurriculum(f.store, f.input);
    const r = f.round(plan, "ab", 30);
    expect(r.record.verdict.decision).toBe("reject");
    const extra = f.run("failed-extra-editor");
    f.store.putRun({ ...extra, state: "failed", tokens: null });
    const first = recordCurriculumEvidence(f.store, f.paths, plan.id, {
      ...r.input,
      extraRuns: [extra.id],
    });
    expect(first.endpoint).toBe(f.initial.revision);
    expect(first.complete).toBe(false);
    expect(curriculumView(f.store, plan.id).next[0]?.status).toBe("blocked");
    f.store.putRun({ ...extra, state: "failed" });
    f.tick();
    const correction = recordCurriculumEvidence(f.store, f.paths, plan.id, {
      ...r.input,
      supersedes: first.id,
    });
    expect(correction.complete).toBe(true);
    const view = curriculumView(f.store, plan.id);
    expect(view.superseded.map((r) => r.id)).toEqual([first.id]);
    expect(view.next[0]?.benchmark).toBe("b");
    expect(correction.runs.some((r) => r.id === extra.id)).toBe(true);
    expect(correction.tokens).toBe(first.tokens + 120);
    expect(f.store.curriculumEvidence(plan.id)[0]?.tokens).toBe(first.tokens);
  });
  it("rejects changed gate execution conditions even when the parent/child gate itself accepts", () => {
    const f = setup();
    const plan = createCurriculum(f.store, f.input);
    const r = f.round(plan, "ab");
    for (const selected of r.record.evidence.selections)
      for (const ref of [selected.parent, selected.child]) {
        const job = f.store.getJob(ref.job);
        if (!job) throw new Error("fixture job missing");
        job.spec.timeoutMin = 123;
        f.store.putJob(job);
      }
    f.tick();
    const changed = evaluateGate(f.store, {
      parent: r.parent.revision,
      child: r.candidate.revision,
      policy: r.record.policy,
      taskSets: r.record.evidence.taskSets,
      selections: r.record.evidence.selections,
    });
    expect(changed.verdict.decision).toBe("accept");
    expect(() =>
      recordCurriculumEvidence(f.store, f.paths, plan.id, {
        ...r.input,
        rounds: [{ ...r.input.rounds[0], gate: changed.id }],
      }),
    ).toThrow(/admission execution conditions changed/);
    expect(f.store.curriculumEvidence(plan.id)).toHaveLength(0);
  });
  it("retains a queued auxiliary job across corrections and charges executions created after freeze", () => {
    const f = setup();
    const source = f.store.getJob(f.input.initial.job);
    if (!source) throw new Error("fixture source missing");
    const auxiliary = {
      ...source,
      id: "queued-auxiliary",
      state: "running" as const,
      createdAt: f.tick(),
      endedAt: null,
    };
    f.store.putJob(auxiliary);
    f.tick();
    const plan = createCurriculum(f.store, f.input);
    const r = f.round(plan, "ab");
    const first = recordCurriculumEvidence(f.store, f.paths, plan.id, {
      ...r.input,
      extraJobs: [auxiliary.id],
    });
    expect(first.complete).toBe(false);
    expect(first.pendingJobs).toEqual([auxiliary.id]);
    f.tick();
    const stillPending = recordCurriculumEvidence(f.store, f.paths, plan.id, {
      ...r.input,
      supersedes: first.id,
    });
    expect(stillPending.complete).toBe(false);
    expect(stillPending.jobs.some((j) => j.id === auxiliary.id)).toBe(true);
    const execution = f.run("late-auxiliary-execution");
    const trial = f.store.trials(source.id)[0];
    if (!trial) throw new Error("fixture trial missing");
    f.store.putTrial({
      ...trial,
      id: `${auxiliary.id}.0`,
      jobId: auxiliary.id,
      solveRunId: execution.id,
      createdAt: execution.createdAt,
      endedAt: execution.endedAt,
    });
    f.store.putJob({ ...auxiliary, state: "done", endedAt: f.tick() });
    const corrected = recordCurriculumEvidence(f.store, f.paths, plan.id, {
      ...r.input,
      supersedes: stillPending.id,
    });
    expect(corrected.complete).toBe(true);
    expect(corrected.pendingJobs).toEqual([]);
    expect(corrected.tokens).toBe(first.tokens + 120);
    expect(curriculumView(f.store, plan.id).superseded).toHaveLength(2);
  });
  it("settles a cancelled auxiliary job with no execution evidence at zero added cost", () => {
    const f = setup();
    const plan = createCurriculum(f.store, f.input);
    const r = f.round(plan, "ab");
    const source = f.store.getJob(f.input.initial.job);
    if (!source) throw new Error("fixture source missing");
    const auxiliary = {
      ...source,
      id: "cancelled-before-start",
      state: "cancelled" as const,
      createdAt: f.tick(),
      endedAt: f.tick(),
    };
    f.store.putJob(auxiliary);
    const result = recordCurriculumEvidence(f.store, f.paths, plan.id, {
      ...r.input,
      extraJobs: [auxiliary.id],
    });
    expect(result.complete).toBe(true);
    expect(result.pendingJobs).toEqual([]);
    expect(result.unknownRuns).toEqual([]);
    expect(result.runs.some((run) => run.id.startsWith(auxiliary.id))).toBe(false);
    expect(result.tokens).toBe(
      result.runs.reduce(
        (sum, run) => sum + (run.tokens?.input ?? 0) + (run.tokens?.output ?? 0),
        0,
      ),
    );
  });
  it("settles cancelled auxiliary work only after its trials, cleanup and token accounting finish", () => {
    const f = setup();
    const plan = createCurriculum(f.store, f.input);
    const r = f.round(plan, "ab");
    const source = f.store.getJob(f.input.initial.job);
    if (!source) throw new Error("fixture source missing");
    const auxiliary = {
      ...source,
      id: "cancelled-with-execution",
      state: "cancelled" as const,
      createdAt: f.tick(),
      endedAt: f.tick(),
    };
    f.store.putJob(auxiliary);
    const execution = f.run("cancelled-auxiliary-run");
    const sourceTrial = f.store.trials(source.id)[0];
    if (!sourceTrial) throw new Error("fixture trial missing");
    const trial = {
      ...sourceTrial,
      id: `${auxiliary.id}.0`,
      jobId: auxiliary.id,
      solveRunId: execution.id,
      createdAt: execution.createdAt,
      endedAt: execution.endedAt,
    };
    f.store.putTrial({ ...trial, state: "solving", endedAt: null });
    const pending = recordCurriculumEvidence(f.store, f.paths, plan.id, {
      ...r.input,
      extraJobs: [auxiliary.id],
    });
    expect(pending.complete).toBe(false);
    expect(pending.pendingJobs).toEqual([auxiliary.id]);
    f.store.putTrial(trial);
    f.store.putRun({ ...execution, state: "cancelled", cleanup: "pending" });
    f.tick();
    const uncleaned = recordCurriculumEvidence(f.store, f.paths, plan.id, {
      ...r.input,
      supersedes: pending.id,
    });
    expect(uncleaned.complete).toBe(false);
    expect(uncleaned.pendingJobs).toEqual([]);
    expect(uncleaned.unknownRuns).toContain(execution.id);
    f.store.putRun({ ...execution, state: "cancelled", tokens: null });
    f.tick();
    const unknown = recordCurriculumEvidence(f.store, f.paths, plan.id, {
      ...r.input,
      supersedes: uncleaned.id,
    });
    expect(unknown.complete).toBe(false);
    expect(unknown.unknownRuns).toContain(execution.id);
    f.store.putRun({ ...execution, state: "cancelled" });
    f.tick();
    const settled = recordCurriculumEvidence(f.store, f.paths, plan.id, {
      ...r.input,
      supersedes: unknown.id,
    });
    expect(settled.complete).toBe(true);
    expect(settled.pendingJobs).toEqual([]);
    expect(settled.unknownRuns).toEqual([]);
    expect(settled.tokens).toBe(unknown.tokens + 120);
  });
  it("rejects early finals and shared final executions across orders", () => {
    const f = setup();
    const plan = createCurriculum(f.store, f.input);
    expect(() =>
      recordCurriculumEvidence(f.store, f.paths, plan.id, {
        kind: "final",
        order: "ab",
        replicate: 1,
        dataset: "heldout-a",
        report: f.input.finals[0]?.baseline,
      }),
    ).toThrow(/finish every training order/);
    for (const order of ["ab", "ba"])
      for (let stage = 0; stage < 2; stage++) {
        const r = f.round(plan, order, 30);
        recordCurriculumEvidence(f.store, f.paths, plan.id, r.input);
        f.tick();
      }
    const final = f.job("a", "final");
    f.tick();
    recordCurriculumEvidence(f.store, f.paths, plan.id, {
      kind: "final",
      order: "ab",
      replicate: 1,
      dataset: "heldout-a",
      report: final.ref,
    });
    expect(() =>
      recordCurriculumEvidence(f.store, f.paths, plan.id, {
        kind: "final",
        order: "ba",
        replicate: 1,
        dataset: "heldout-a",
        report: final.ref,
      }),
    ).toThrow(/cannot be reused across orders/);
    const unknown = f.run("final-unknown-editor");
    f.store.putRun({ ...unknown, tokens: null });
    recordCurriculumEvidence(f.store, f.paths, plan.id, {
      kind: "final",
      order: "ba",
      replicate: 1,
      dataset: "heldout-a",
      report: f.input.finals[0]?.baseline,
      extraRuns: [unknown.id],
    });
    const cell = curriculumView(f.store, plan.id).comparison.find((c) => c.order === "ba");
    expect(cell?.status).toBe("incomplete");
    expect(cell?.diff).toBeNull();
  });
  it("compares common final conditions only after every order closes and prevents copied final replicates", () => {
    const f = setup();
    const plan = createCurriculum(f.store, f.input);
    for (const order of ["ab", "ba"])
      for (let stage = 0; stage < 2; stage++) {
        const r = f.round(plan, order);
        recordCurriculumEvidence(f.store, f.paths, plan.id, r.input);
        f.tick();
      }
    const endpoints = curriculumView(f.store, plan.id).next;
    expect(endpoints.every((n) => n.status === "final")).toBe(true);
    for (const chain of endpoints) {
      const final = f.job("a", "final", chain.parent, 65);
      f.tick();
      recordCurriculumEvidence(f.store, f.paths, plan.id, {
        kind: "final",
        order: chain.order,
        replicate: 1,
        dataset: "heldout-a",
        report: final.ref,
      });
    }
    const view = curriculumView(f.store, plan.id);
    expect(view.next.every((n) => n.status === "done")).toBe(true);
    expect(view.comparison.map((c) => c.diff?.mean)).toEqual([15, 15]);
    expect(view.comparison.every((c) => c.pairedTasks === 6)).toBe(true);
    expect(view.notes.join(" ")).toContain("observational");
  });
});
