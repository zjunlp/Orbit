// Report-pinned evidence queries through the daemon API. Real store, BenchService report reads,
// RunService, files and HTTP handlers; no worker or model.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { afterEach, describe, expect, it, vi } from "vitest";
import { pinEnvironment } from "../src/bench/evidence/environment.ts";
import { queryEvidence } from "../src/bench/evidence/query.ts";
import { BenchmarkRegistry } from "../src/bench/library/registry.ts";
import { BenchService } from "../src/bench/service.ts";
import { buildReport } from "../src/bench/summary.ts";
import { registerEvidence } from "../src/cli/evidence.ts";
import { OrbitClient } from "../src/client/index.ts";
import { ensureHome, orbitPaths } from "../src/config/paths.ts";
import {
  AtifTrajectory,
  BenchJob,
  BenchReport,
  EvidenceQuery,
  type EvidenceQueryInput,
  type Outcome,
  Run,
  TrajectoryExportManifest,
  Trial,
} from "../src/contracts/index.ts";
import { type AppDeps, createApp } from "../src/daemon/app.ts";
import { captureFeedback } from "../src/records/index.ts";
import { RunService } from "../src/runs/service.ts";
import {
  readTrajectory,
  saveTrajectory,
  trajectorySummary,
  versionPath,
} from "../src/sessions/trajectory.ts";
import { Store } from "../src/store/index.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const c of cleanups.splice(0).reverse()) c();
});
const at = "2026-12-15T00:00:00.000Z";
const atif = (message: string, completeness = "complete") =>
  AtifTrajectory.parse({
    schema_version: "ATIF-v1.7",
    extra: {
      orbit: {
        version: 1,
        importer: { name: "fixture", version: 1 },
        sources: [],
        completeness,
      },
    },
    agent: { name: "fixture", version: "1" },
    steps: [
      { step_id: 1, source: "user", message: "solve the task" },
      { step_id: 2, source: "agent", message },
    ],
  });
const outcome = (
  evaluation: Outcome["evaluation"],
  score: number | null,
  fields: Partial<Outcome> = {},
): Outcome => ({
  execution: "succeeded",
  evaluation,
  score,
  maxScore: 4,
  issues: [],
  cleanup: "done",
  review: null,
  ...fields,
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "orbit-evidence-query-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = orbitPaths({ ORBIT_HOME: join(root, "home") });
  ensureHome(paths);
  const store = new Store(paths.db);
  cleanups.push(() => store.close());
  const runs = new RunService({ store, paths, probe: vi.fn() });
  const bench = new BenchService({
    store,
    paths,
    runs,
    registry: new BenchmarkRegistry(paths.benchmarks),
  });
  const putRun = (id: string) => {
    mkdirSync(runs.dirs(id).output, { recursive: true });
    store.putRun(
      Run.parse({
        id,
        spec: { backend: "process", command: ["true"] },
        state: "succeeded",
        reason: null,
        exitCode: 0,
        node: "local",
        image: null,
        containerId: null,
        lease: null,
        code: null,
        cleanup: "done",
        note: "",
        createdAt: at,
        startedAt: at,
        endedAt: "2026-12-15T00:01:40.000Z",
      }),
    );
  };
  const save = async (id: string, trajectory: AtifTrajectory) => {
    const dir = join(runs.dirs(id).orbit, "trajectory");
    const saved = await saveTrajectory(
      runs.dirs(id).root,
      { trajectory, media: [], file: join(runs.dirs(id).root, "session.jsonl") },
      await readTrajectory(dir),
      (text) => text,
    );
    store.putRun({ ...(store.getRun(id) as Run), trajectory: trajectorySummary(saved) });
  };
  const job = BenchJob.parse({
    id: "job",
    spec: { benchmark: "b", tasks: [], methods: [{ name: "m", agent: "empty" }] },
    state: "done",
    createdAt: at,
    endedAt: at,
  });
  store.putJob(job);
  /** A trial with its own solve Run and saved trajectory, unless the fields say otherwise. */
  const trial = async (task: string, o: Outcome | null, fields: Partial<Trial> = {}) => {
    const run = fields.solveRunId ?? `solve-${task}`;
    if (!store.getRun(run)) {
      putRun(run);
      await save(run, atif(`answer for ${task}`));
    }
    const t = Trial.parse({
      id: `job.${task}`,
      jobId: "job",
      task,
      method: "m",
      seed: 1,
      state: "done",
      solveRunId: run,
      verifyRunId: null,
      outcome: o,
      createdAt: at,
      endedAt: at,
      ...fields,
    });
    store.putTrial(t);
    return t;
  };
  const publish = (revision: number) =>
    store.addReport(
      buildReport(
        store.getJob("job") as BenchJob,
        store.trials("job"),
        "finished",
        revision,
        at,
        (id) => store.getRun(id),
      ),
    );
  const app = createApp({ runs, store, paths, bench, token: "fixture", webDir: null } as AppDeps);
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => app.request(url, init));
  const client = new OrbitClient({ url: "http://orbit.test", token: "fixture", pid: 0 });
  const query = (input: Omit<EvidenceQueryInput, "job"> = {}) =>
    client.queryEvidence({ job: "job", ...input });
  return { root, store, runs, putRun, save, trial, publish, client, query };
}
const tasks = (page: { samples: { task: string }[] }) => page.samples.map((s) => s.task);
async function four(f: ReturnType<typeof fixture>) {
  await f.trial("full", outcome("valid", 4));
  await f.trial("partial", outcome("valid", 1));
  await f.trial("zero", outcome("valid", 0));
  await f.trial("infra", outcome("invalid", null, { failure: "infra" }));
}

describe("evidence queries", () => {
  it("answers scores without reading sessions or files and agrees with the export", async () => {
    const f = fixture();
    await four(f);
    f.publish(1);
    const trajectory = vi.spyOn(f.runs, "trajectory");
    const version = vi.spyOn(f.runs, "trajectoryVersion");
    const fail = await f.query({ outcome: "fail" });
    expect(tasks(fail)).toEqual(["partial", "zero"]);
    expect(fail.counts).toEqual({ planned: 4, matched: 2, excluded: { outcome: 1, not_valid: 1 } });
    expect(fail.samples[0]).toMatchObject({
      outcome: "fail",
      verdict: { score: 1, maxScore: 4 },
      evidence: {},
    });
    const all = await f.query({ include: ["agent_trajectory", "usage", "verification"] });
    expect(all.samples.find((s) => s.task === "infra")).toMatchObject({
      outcome: null,
      unclassified: "not_valid",
      failure: "infra",
      evidence: { agent_trajectory: { status: "available", pinned: true } },
    });
    expect(trajectory).not.toHaveBeenCalled();
    expect(version).not.toHaveBeenCalled();
    // The same selection exported: the same samples, in the same report.
    const out = join(f.root, "fail-export");
    const result = await f.client.exportTrajectories({
      jobs: ["job"],
      reportRevision: 1,
      outcome: "fail",
      out,
    });
    const manifest = TrajectoryExportManifest.parse(
      JSON.parse(readFileSync(result.manifest, "utf8")),
    );
    expect(manifest.entries.flatMap((e) => e.contexts.map((c) => c.task)).sort()).toEqual(
      tasks(fail),
    );
    // A direct query with include [] never touches the reader at all.
    const reader = {
      trajectory: vi.fn(),
      artifacts: vi.fn(),
      feedback: vi.fn(),
      environment: vi.fn(),
      redactor: vi.fn(),
    };
    const report = f.store.reports("job")[0];
    if (!report) throw new Error("missing report");
    await queryEvidence(f.store, report, EvidenceQuery.parse({ job: "job" }), reader);
    for (const fn of Object.values(reader)) expect(fn).not.toHaveBeenCalled();
  });

  it("pages one revision without gaps or repeats and refuses a cursor for another selection", async () => {
    const f = fixture();
    for (const task of ["a", "b", "c", "d", "e"]) await f.trial(task, outcome("valid", 4));
    f.publish(1);
    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await f.query({ reportRevision: 1, limit: 2, cursor });
      seen.push(...tasks(page));
      cursor = page.nextCursor ?? undefined;
      pages++;
    } while (cursor);
    expect(seen).toEqual(["a", "b", "c", "d", "e"]);
    expect(pages).toBe(3);
    const first = await f.query({ limit: 2 });
    expect(first.reportRevision).toBe(1);
    const next = first.nextCursor ?? "";
    await expect(f.query({ limit: 2, cursor: next, outcome: "pass" })).rejects.toThrow(
      /another report revision or selection/,
    );
    // A newer revision appears between pages: the cursor stays with revision 1.
    await f.trial("c", outcome("valid", 0));
    f.publish(2);
    await expect(f.query({ limit: 2, cursor: next })).rejects.toThrow(/another report revision/);
    const rest = await f.query({ reportRevision: 1, limit: 10, cursor: next });
    expect(tasks(rest)).toEqual(["c", "d", "e"]);
    expect(rest.samples[0]?.outcome).toBe("pass");
    expect((await f.query({ reportRevision: 2, tasks: ["c"] })).samples[0]?.outcome).toBe("fail");
    await expect(f.query({ cursor: "not-a-cursor" })).rejects.toThrow(/invalid evidence cursor/);
  });

  it("selects and decodes one immutable report once across 10,000 paged scores", async () => {
    const f = fixture();
    await f.trial("base", outcome("valid", 4));
    f.publish(1);
    const report = f.store.report("job", 1);
    const method = report?.methods[0];
    const entry = method?.entries[0];
    if (!report || !method || !entry) throw new Error("missing fixture");
    report.revision = 2;
    method.entries = Array.from({ length: 10_000 }, (_, i) => ({
      ...entry,
      task: String(i),
      trial: `trial-${i}`,
      sample: `${i}#1`,
    }));
    f.store.addReport(report);
    const read = vi.spyOn(f.store, "report");
    let cursor: string | undefined;
    for (let i = 0; i < 10; i++) {
      const page = await f.query({ reportRevision: 2, limit: 1000, cursor });
      expect(page.counts.matched).toBe(10_000);
      expect(page.samples.map((s) => s.position)).toEqual(
        Array.from({ length: 1000 }, (_, j) => 1000 * i + j),
      );
      cursor = page.nextCursor ?? undefined;
    }
    expect(cursor).toBeUndefined();
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("decodes a pinned report once for separate inspections while keeping evidence live", async () => {
    const f = fixture();
    await four(f);
    f.publish(1);
    const read = vi.spyOn(BenchReport, "parse");
    const query = (trial: string) =>
      f.query({ reportRevision: 1, trials: [`job.${trial}`], include: ["agent_trajectory"] });
    expect(tasks(await query("partial"))).toEqual(["partial"]);
    const sample = (await query("full")).samples[0];
    expect(sample?.evidence.agent_trajectory?.status).toBe("available");
    const digest = sample?.evidence.agent_trajectory?.digest;
    if (!digest) throw new Error("missing pinned trajectory");
    await f.save("solve-full", atif("a different answer"));
    rmSync(join(f.runs.dirs("solve-full").orbit, "trajectory", versionPath(digest)));
    expect((await query("full")).samples[0]?.evidence.agent_trajectory?.status).toBe("changed");
    expect(read).toHaveBeenCalledOnce();

    const copy = f.store.report("job", 1);
    if (!copy) throw new Error("missing writable report");
    copy.methods.length = 0;
    expect(tasks(await query("zero"))).toEqual(["zero"]);
    f.store.deleteJob("job");
    await expect(query("partial")).rejects.toThrow(/not found/);
  });

  it("keeps uncommitted or oversized reports out of the inspection cache", async () => {
    const f = fixture();
    await f.trial("a", outcome("valid", 4));
    f.publish(1);
    const base = f.store.report("job", 1);
    if (!base) throw new Error("missing fixture");
    const read = (revision: number) => f.store.report("job", revision, "view");
    expect(() =>
      f.store.tx(() => {
        f.store.addReport({ ...base, revision: 2, metric: "uncommitted" });
        expect(read(2)?.metric).toBe("uncommitted");
        throw new Error("rollback");
      }),
    ).toThrow("rollback");
    f.store.addReport({ ...base, revision: 2, metric: "committed" });
    expect(read(2)?.metric).toBe("committed");
    f.store.addReport({ ...base, revision: 3, aggregator: "x".repeat(4 * 1024 ** 2) });
    expect(read(3)).not.toBe(read(3));
    const copy = read(2);
    expect(read(2)).toBe(copy);
    const job = f.store.getJob("job");
    if (!job) throw new Error("missing job");
    f.store.deleteJob("job");
    f.store.putJob(job);
    f.store.addReport({ ...base, revision: 2, metric: "replacement" });
    expect(read(2)?.metric).toBe("replacement");
  });

  it("never reuses a continuation after the report is withdrawn or its job deleted", async () => {
    const f = fixture();
    await four(f);
    f.publish(1);
    const { nextCursor } = await f.query({ limit: 1 });
    const cursor = nextCursor ?? "";
    const job = f.store.getJob("job") as BenchJob;
    f.store.putJob({ ...job, state: "running" });
    await expect(f.query({ cursor })).rejects.toThrow(/no current report/);
    f.store.deleteJob("job");
    await expect(f.query({ reportRevision: 1, cursor })).rejects.toThrow(/not found/);
  });

  it("delivers each revision's Agent trajectory and states why one cannot be", async () => {
    const f = fixture();
    await f.trial("t", outcome("valid", 4));
    f.publish(1);
    await f.save("solve-t", atif("rebuilt answer"));
    f.publish(2);
    const agent = async (input: Omit<EvidenceQueryInput, "job">) =>
      (await f.query({ include: ["agent_trajectory"], content: true, ...input })).samples[0]
        ?.evidence.agent_trajectory;
    const first = await agent({ reportRevision: 1 });
    expect(first).toMatchObject({ status: "available", pinned: true, shared: false, steps: 2 });
    const message = (item: { content?: unknown } | undefined) =>
      (item?.content as AtifTrajectory | undefined)?.steps[1]?.message;
    expect(message(first)).toBe("answer for t");
    expect(message(await agent({ reportRevision: 2 }))).toBe("rebuilt answer");
    const chat = await agent({ reportRevision: 2, format: "chat-jsonl" });
    expect(chat?.content).toMatchObject([{ messages: [{ role: "user" }, { role: "assistant" }] }]);
    // The version revision 1 pinned is gone: never the current document instead.
    const pinned = (await agent({ reportRevision: 1 }))?.digest ?? "";
    rmSync(join(f.runs.dirs("solve-t").orbit, "trajectory", versionPath(pinned)));
    expect(await agent({ reportRevision: 1 })).toMatchObject({ status: "changed" });
    expect(await agent({ reportRevision: 1, content: false })).toMatchObject({ status: "changed" });
    expect(await agent({ reportRevision: 2 })).toMatchObject({ status: "available" });
  });

  it("separates missing, unconvertible, truncated and withheld trajectories", async () => {
    const f = fixture();
    f.putRun("none");
    f.putRun("raw");
    f.store.putRun({
      ...(f.store.getRun("raw") as Run),
      transcript: {
        agent: "pi",
        home: "pi",
        source: { format: "jsonl", glob: "sessions/*.jsonl" },
      },
    });
    await f.trial("raw", outcome("valid", 4), { solveRunId: "raw" });
    f.putRun("broken");
    f.store.addEvent("broken", "trajectory_error", "native session is not valid JSONL");
    f.putRun("cut");
    await f.save("cut", atif("partial", "truncated"));
    f.putRun("secret");
    await f.save("secret", atif(`token sk-proj-${"x".repeat(40)}`));
    await f.trial("none", outcome("valid", 4), { solveRunId: "none" });
    await f.trial("broken", outcome("valid", 4), { solveRunId: "broken" });
    await f.trial("cut", outcome("valid", 4), { solveRunId: "cut" });
    await f.trial("secret", outcome("valid", 4), { solveRunId: "secret" });
    await f.trial("pending", null, { state: "pending", solveRunId: null });
    f.publish(1);
    // An open trial means no current report; the published revision stays readable by number.
    await expect(f.query()).rejects.toThrow(/no current report/);
    const page = await f.query({ reportRevision: 1, include: ["agent_trajectory"], content: true });
    const status = Object.fromEntries(
      page.samples.map((s) => [s.task, s.evidence.agent_trajectory?.status]),
    );
    expect(status).toEqual({
      raw: "unsupported",
      broken: "unconvertible",
      cut: "truncated",
      none: "missing",
      pending: "missing",
      secret: "withheld",
    });
    expect(JSON.stringify(page)).not.toContain("sk-proj-");
    const redacted = await f.query({
      reportRevision: 1,
      tasks: ["secret"],
      include: ["agent_trajectory"],
      content: true,
      sensitiveText: "redact",
    });
    expect(redacted.samples[0]?.evidence.agent_trajectory).toMatchObject({
      status: "available",
      redactions: 1,
    });
    expect(JSON.stringify(redacted)).not.toContain("sk-proj-");
  });

  it("delivers a shared session only when every sample in it is selected", async () => {
    const f = fixture();
    f.putRun("batch");
    await f.save("batch", atif("two tasks in one session"));
    await f.trial("one", outcome("valid", 4), { solveRunId: "batch" });
    await f.trial("two", outcome("valid", 0), { solveRunId: "batch" });
    f.publish(1);
    const include = ["agent_trajectory", "artifacts"] as const;
    const alone = await f.query({ tasks: ["one"], include: [...include], content: true });
    expect(alone.samples[0]?.evidence).toMatchObject({
      agent_trajectory: { status: "out_of_scope", shared: true },
      artifacts: { status: "out_of_scope", runs: [] },
    });
    expect(alone.samples[0]?.evidence.agent_trajectory?.content).toBeUndefined();
    const pass = await f.query({ outcome: "pass", include: [...include], content: true });
    expect(pass.samples[0]?.evidence.agent_trajectory?.status).toBe("out_of_scope");
    const first = await f.query({ include: [...include], content: true, limit: 1 });
    const last = await f.query({
      include: [...include],
      content: true,
      cursor: first.nextCursor ?? "",
    });
    expect(
      [...first.samples, ...last.samples].map((s) => s.evidence.agent_trajectory?.status),
    ).toEqual(["available", "available"]);
  });

  it("pins declared solve feedback and refuses changed or unselected bytes", async () => {
    const f = fixture();
    await f.trial("a", outcome("valid", 1));
    const id = "solve-a";
    const output = f.runs.dirs(id).output;
    const path = "events.jsonl";
    const content = '{"step": 1}\n{"step":2}\n';
    writeFileSync(join(output, path), content);
    const feedback = await captureFeedback(output, path);
    expect(feedback?.bytes).toBe(Buffer.byteLength(content));
    f.store.putRun({ ...(f.store.getRun(id) as Run), feedback });
    f.publish(1);
    const read = async (inline = true) =>
      (
        await f.query({
          include: ["solve_feedback"],
          content: inline,
          reportRevision: 1,
        })
      ).samples[0]?.evidence.solve_feedback;
    expect((await read(false))?.content).toBeUndefined();
    expect(await read()).toMatchObject({ run: id, status: "available", file: feedback, content });
    for (const reportRevision of [undefined, 1]) {
      const out = join(f.root, `feedback-${String(reportRevision)}`);
      await f.client.exportTrajectories({
        jobs: ["job"],
        reportRevision,
        include: ["solve_feedback"],
        out,
      });
      const row = JSON.parse(readFileSync(join(out, "samples.jsonl"), "utf8"));
      expect(row.evidence.solve_feedback).toMatchObject({
        status: "available",
        file: feedback,
        content,
      });
    }
    writeFileSync(join(output, path), '{"step":3}');
    expect(await read()).toMatchObject({ status: "changed" });
    expect((await read())?.content).toBeUndefined();
  });

  it("checks native feedback as JSON and keeps it separate from verdicts", async () => {
    const f = fixture();
    await f.trial("a", outcome("valid", 1));
    const id = "solve-a";
    const output = f.runs.dirs(id).output;
    writeFileSync(
      join(output, "result.json"),
      JSON.stringify({ api_key: "sensitive-fixture-data" }),
    );
    const feedback = await captureFeedback(output, "result.json");
    f.store.putRun({ ...(f.store.getRun(id) as Run), feedback });
    f.publish(1);
    const page = await f.query({ include: ["solve_feedback"], content: true });
    expect(page.samples[0]).toMatchObject({
      evaluation: "valid",
      evidence: { solve_feedback: { status: "withheld" } },
    });
    expect(JSON.stringify(page)).not.toContain("sensitive-fixture-data");
  });

  it("keeps surviving artifact listings when a revision's verifier was pruned", async () => {
    const f = fixture();
    f.putRun("verify-1");
    const first = outcome("invalid", null, { failure: "infra" });
    await f.trial("t", first, { verifyRunId: "verify-1" });
    writeFileSync(join(f.runs.dirs("solve-t").output, "answer.txt"), "answer");
    f.publish(1);
    f.putRun("verify-2");
    await f.trial("t", outcome("valid", 4), {
      verifyRunId: "verify-2",
      history: [{ verifyRunId: null, outcome: first, endedAt: at }],
    });
    f.store.deleteRuns(["verify-1"]);
    f.publish(2);
    const page = await f.query({ reportRevision: 1, include: ["artifacts"] });
    expect(page.samples[0]?.evidence.artifacts).toMatchObject({
      status: "unavailable",
      reason: expect.stringContaining("verify-1"),
      runs: [{ run: "solve-t", phase: "solve", files: [{ path: "answer.txt" }] }],
    });
  });

  it("distinguishes lost Run records from attempts that never created any Run", async () => {
    const f = fixture();
    f.putRun("verify-1");
    await f.trial("lost", outcome("valid", 4), { verifyRunId: "verify-1" });
    await f.trial("never", outcome("invalid", null), { solveRunId: null });
    f.publish(1);
    f.store.deleteRuns(["solve-lost", "verify-1"]);
    const page = await f.query({ reportRevision: 1, include: ["artifacts"] });
    const byTask = (task: string) => page.samples.find((s) => s.task === task)?.evidence.artifacts;
    expect(byTask("lost")).toMatchObject({ status: "unavailable", runs: [] });
    expect(byTask("lost")?.reason).toContain("solve-lost");
    expect(byTask("lost")?.reason).toContain("verify-1");
    expect(byTask("never")).toMatchObject({ status: "missing", runs: [] });
  });

  it("checks environment bytes for each phase and never mixes newer content into a report or export", async () => {
    const f = fixture();
    f.putRun("solve-t");
    f.putRun("verify-t");
    const solve = f.runs.dirs("solve-t").output;
    const verify = f.runs.dirs("verify-t").output;
    const dialogue = (text: string) =>
      JSON.stringify({
        version: 1,
        kind: "conversation",
        participants: [{ id: "agent", role: "agent", label: "Agent" }],
        turns: [{ index: 0, events: [{ type: "message", actor: "agent", text }] }],
        verdict: { passed: true },
      });
    const write = (dir: string, text: string) =>
      writeFileSync(join(dir, "dialogue.json"), dialogue(text));
    const o = outcome("valid", 4, {
      review: {
        items: [],
        details: {},
        files: [
          { label: "Solve", phase: "solve", path: "dialogue.json", kind: "conversation" },
          { label: "Verify", phase: "verify", path: "dialogue.json", fallback: "conversation" },
          { label: "Missing", phase: "solve", path: "missing.json", kind: "conversation" },
        ],
      },
    });
    write(solve, "before");
    write(verify, "verifier");
    await pinEnvironment(o, solve, verify);
    await f.trial("t", o, { verifyRunId: "verify-t" });
    f.publish(1);
    const include = ["environment_trajectory"] as const;
    const read = async () =>
      (await f.query({ reportRevision: 1, include: [...include], content: true })).samples[0]
        ?.evidence.environment_trajectory?.files;
    const digest = o.environmentDigests?.[0];
    expect(digest).toMatch(/^sha256:/);
    expect((await read())?.[0]).toMatchObject({ pinned: true, status: "available", digest });
    write(solve, "changed answer");
    writeFileSync(join(solve, "missing.json"), dialogue("late answer"));
    const files = await read();
    expect(files?.map((file) => file.status)).toEqual(["changed", "available", "missing"]);
    expect(files?.[0]?.content).toBeUndefined();
    expect(files?.[2]?.content).toBeUndefined();
    const out = join(f.root, "replay-export");
    await f.client.exportTrajectories({
      jobs: ["job"],
      reportRevision: 1,
      include: [...include],
      out,
    });
    const row = JSON.parse(readFileSync(join(out, "samples.jsonl"), "utf8"));
    expect(row.evidence.environment_trajectory.files).toEqual(files);
    expect(row.evaluation).toBe("valid");
  });

  it("returns the verification, environment, artifacts and usage the revision adopted", async () => {
    const f = fixture();
    const review = {
      files: [
        { label: "Dialogue", phase: "solve" as const, path: "dialogue.json", kind: "conversation" },
        { label: "Log", phase: "solve" as const, path: "log.txt", kind: "text" },
      ],
      items: [{ criterion: "hidden tests", score: 1, maxScore: 1 }],
      details: { scorer: "unit tests" },
    };
    await f.trial("t", outcome("valid", 4, { review }));
    await f.trial("plain", outcome("valid", 4));
    writeFileSync(
      join(f.runs.dirs("solve-t").output, "dialogue.json"),
      JSON.stringify({
        version: 1,
        kind: "conversation",
        participants: [{ id: "agent", role: "agent", label: "Agent" }],
        turns: [{ index: 0, events: [{ type: "message", actor: "agent", text: "answer for t" }] }],
        verdict: { passed: true },
      }),
    );
    f.publish(1);
    const page = await f.query({
      include: ["verification", "environment_trajectory", "artifacts", "usage"],
      content: true,
    });
    const t = page.samples.find((s) => s.task === "t")?.evidence;
    expect(t?.verification).toMatchObject({
      status: "available",
      verdict: { score: 4, maxScore: 4 },
      review: { items: [{ criterion: "hidden tests" }], details: { scorer: "unit tests" } },
    });
    expect(t?.environment_trajectory?.files).toHaveLength(1);
    expect(t?.environment_trajectory?.files[0]).toMatchObject({
      status: "available",
      kind: "conversation",
      pinned: false,
      run: "solve-t",
      content: { turns: [{ sessionStepIds: [2] }] },
    });
    expect(t?.artifacts?.runs[0]?.files.map((file) => file.path)).toContain("dialogue.json");
    expect(t?.usage).toMatchObject({
      status: "available",
      run: "solve-t",
      wallSeconds: 100,
      tasks: ["t"],
      complete: true,
    });
    expect(
      page.samples.find((s) => s.task === "plain")?.evidence.environment_trajectory,
    ).toMatchObject({ status: "unsupported", files: [] });
    // Reviewed again in place: the frozen verdict stays, the new review is not attributed to r1.
    await f.trial("t", outcome("valid", 4, { review: { ...review, details: { scorer: "v2" } } }));
    const again = await f.query({
      reportRevision: 1,
      tasks: ["t"],
      include: ["verification", "environment_trajectory"],
    });
    expect(again.samples[0]?.evidence).toMatchObject({
      verification: { status: "changed", verdict: { score: 4 } },
      environment_trajectory: { status: "changed", files: [] },
    });
    expect(again.samples[0]?.evidence.verification?.review).toBeUndefined();
  });

  it("serves the same pages through the CLI, from flags or a JSON query on stdin", async () => {
    const f = fixture();
    await four(f);
    f.publish(1);
    const print = vi.spyOn(console, "log").mockImplementation(() => {});
    const run = async (args: string[], stdin?: string) => {
      const program = new Command().exitOverride();
      registerEvidence(program, async () => f.client);
      const input = (async function* () {
        if (stdin) yield Buffer.from(stdin);
      })();
      vi.spyOn(process, "stdin", "get").mockReturnValue(input as never);
      await program.parseAsync(["evidence", "query", ...args], { from: "user" });
      return String(print.mock.calls.at(-1)?.[0]);
    };
    const flags = JSON.parse(await run(["job", "--outcome", "fail", "--json"]));
    expect(tasks(flags)).toEqual(["partial", "zero"]);
    const args = ["--input", "-", "--json"];
    const input = JSON.stringify({ job: "job", outcome: "fail", limit: 1 });
    expect(JSON.parse(await run([...args, "--limit", "2"], input))).toEqual(flags);
    const first = JSON.parse(await run(args, input));
    const next = JSON.parse(await run([...args, "--cursor", first.nextCursor], input));
    expect(tasks(next)).toEqual(["zero"]);
    const text = await run(["job", "--include", "agent_trajectory", "--limit", "1"]);
    expect(text).toMatch(/^Next page: --cursor \S+ --report 1$/);
    expect(print.mock.calls.map((c) => String(c[0])).join("\n")).toMatch(
      /Job job · report r1 · score · 4\/4 samples/,
    );
  });

  it("exports the queried samples as samples.jsonl, with or without Agent trajectories", async () => {
    const f = fixture();
    await four(f);
    f.putRun("none");
    await f.trial("untraced", outcome("valid", 2), { solveRunId: "none" });
    f.publish(1);
    const include = ["verification", "usage"] as const;
    const queried = await f.query({ reportRevision: 1, outcome: "fail", include: [...include] });
    const read = (out: string) => {
      const manifest = TrajectoryExportManifest.parse(
        JSON.parse(readFileSync(join(out, "manifest.json"), "utf8")),
      );
      const rows = readFileSync(join(out, "samples.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      return { manifest, rows };
    };
    // Scores only: a sample without a trajectory does not block the export.
    const scores = join(f.root, "scores");
    const result = await f.client.exportTrajectories({
      jobs: ["job"],
      reportRevision: 1,
      outcome: "fail",
      include: ["scores", ...include],
      out: scores,
    });
    expect(result).toMatchObject({ runs: 0, samples: 3 });
    const { manifest, rows } = read(scores);
    expect(manifest.samples).toEqual({ path: "samples.jsonl", count: 3 });
    expect(manifest.entries).toEqual([]);
    expect(rows).toEqual(queried.samples);
    // Together with trajectories the same samples are exported, here without the untraced one.
    const both = join(f.root, "both");
    await f.client.exportTrajectories({
      jobs: ["job"],
      reportRevision: 1,
      tasks: ["partial", "zero"],
      include: ["agent_trajectory", "scores"],
      out: both,
    });
    const combined = read(both);
    expect(combined.rows.map((r) => r.task)).toEqual(["partial", "zero"]);
    expect(combined.manifest.entries.flatMap((e) => e.contexts.map((c) => c.task)).sort()).toEqual([
      "partial",
      "zero",
    ]);
    await expect(
      f.client.exportTrajectories({
        jobs: ["job"],
        include: ["agent_trajectory"],
        out: join(f.root, "x"),
      }),
    ).rejects.toThrow(/has no Agent trajectory/);
    await expect(
      f.client.exportTrajectories({ runs: ["none"], include: ["scores"], out: join(f.root, "y") }),
    ).rejects.toThrow(/not Runs/);
  });

  it("reads no current report while a newer one is due, but keeps earlier revisions readable", async () => {
    const f = fixture();
    await f.trial("t", outcome("valid", 4));
    f.publish(1);
    expect((await f.query()).reportRevision).toBe(1);
    // R2 is due (a rescore was archived): the current report is not R1.
    const job = f.store.getJob("job") as BenchJob;
    f.store.putJob({ ...job, reportDue: { reason: "rescore" } });
    await expect(f.query()).rejects.toThrow(/no current report/);
    expect((await f.query({ reportRevision: 1 })).samples[0]?.verdict).toMatchObject({ score: 4 });
    f.store.putJob(job);
    await expect(f.query({ reportRevision: 2 })).rejects.toThrow(/no report revision 2/);
  });

  it("tells apart verdicts of the same solve with the same primary metric", async () => {
    const f = fixture();
    const latency = { name: "latency", label: "Latency", higherIsBetter: false, primary: true };
    f.store.putJob({ ...(f.store.getJob("job") as BenchJob), metrics: [latency] });
    await f.trial("t", outcome("valid", 4, { metrics: { latency: 3 } }));
    f.publish(1);
    await f.trial("t", outcome("valid", 0, { metrics: { latency: 3 } }), { history: [] });
    f.publish(2);
    const read = async (reportRevision: number) => (await f.query({ reportRevision })).samples[0];
    expect(await read(1)).toMatchObject({ value: 3, outcome: "pass", verdict: { score: 4 } });
    expect(await read(2)).toMatchObject({ value: 3, outcome: "fail", verdict: { score: 0 } });
    expect((await f.query({ reportRevision: 1, outcome: "fail" })).samples).toEqual([]);
  });

  it("locates each revision's attempt and scoring after rescoring and merging", async () => {
    const f = fixture();
    f.putRun("first-solve");
    await f.save("first-solve", atif("first attempt"));
    f.putRun("second-solve");
    f.putRun("verify-2");
    const reviewed = (label: string) => ({
      files: [],
      items: [{ criterion: label, score: 1 }],
      details: {},
    });
    const first = outcome("valid", 4, { review: reviewed("first scoring") });
    const second = outcome("valid", 1, { review: reviewed("second scoring") });
    const third = outcome("valid", 2, { review: reviewed("retried attempt") });
    const runner = { by: "runner" as const, environment: "shared" as const };
    // R1: attempt 1, scoring 1 (verified inside the solve, so no verify Run).
    await f.trial("t", first, { solveRunId: "first-solve", verification: runner });
    f.publish(1);
    // R2: the same solve judged again in place: scoring 2, and still no verify Run.
    await f.trial("t", second, {
      solveRunId: "first-solve",
      verification: runner,
      history: [{ verifyRunId: null, outcome: first, endedAt: at }],
    });
    f.publish(2);
    // R3: a merged retry from another job is adopted as attempt 2, verified separately.
    const prior = {
      solveRunId: "first-solve",
      verifyRunId: null,
      verification: runner,
      outcome: second,
      history: [{ verifyRunId: null, outcome: first, endedAt: at }],
    };
    await f.trial("t", third, {
      solveRunId: "second-solve",
      verifyRunId: "verify-2",
      verification: { by: "orbit", environment: "separate" },
      source: { jobId: "source-job", trialId: "source-job.t" },
      priorAttempts: [prior],
    });
    f.publish(3);
    const read = async (reportRevision: number) =>
      (await f.query({ reportRevision, include: ["verification"] })).samples[0];
    const r1 = await read(1);
    expect(r1).toMatchObject({ attempt: 1, scoring: 1, solveRunId: "first-solve" });
    expect(r1?.evidence.verification).toMatchObject({
      status: "available",
      by: "runner",
      environment: "shared",
      review: { items: [{ criterion: "first scoring" }] },
    });
    expect((await read(2))?.evidence.verification).toMatchObject({
      by: "runner",
      review: { items: [{ criterion: "second scoring" }] },
    });
    expect(await read(3)).toMatchObject({
      attempt: 2,
      scoring: 1,
      evidence: {
        verification: {
          by: "orbit",
          environment: "separate",
          source: { jobId: "source-job", trialId: "source-job.t" },
          review: { items: [{ criterion: "retried attempt" }] },
        },
      },
    });
    // The export of R1 carries R1's verdict and marks the solve as a prior attempt.
    const out = join(f.root, "r1");
    await f.client.exportTrajectories({ jobs: ["job"], reportRevision: 1, out });
    const manifest = TrajectoryExportManifest.parse(
      JSON.parse(readFileSync(join(out, "manifest.json"), "utf8")),
    );
    expect(manifest.entries[0]?.contexts[0]).toMatchObject({
      priorAttempt: true,
      outcome: { score: 4 },
    });
  });

  it("keeps the cleanup each revision froze after cleanup is confirmed later", async () => {
    const f = fixture();
    await f.trial("t", outcome("valid", 4, { cleanup: "failed" }));
    const run = f.store.getRun("solve-t") as Run;
    f.store.putRun({ ...run, cleanup: "failed" });
    f.publish(1);
    const before = JSON.stringify(f.store.report("job", 1));
    f.store.putRun({ ...run, cleanup: "done" });
    await f.trial("t", outcome("valid", 4));
    f.publish(2);
    expect(JSON.stringify(f.store.report("job", 1))).toBe(before);
    const r1 = await f.query({ reportRevision: 1 });
    expect(r1).toMatchObject({ deliverable: false, samples: [{ cleanup: "failed" }] });
    expect(await f.query({ reportRevision: 2 })).toMatchObject({
      deliverable: true,
      samples: [{ cleanup: "done" }],
    });
  });

  it("never aligns a revision without a trajectory to one saved later", async () => {
    const f = fixture();
    f.putRun("late");
    const review = {
      files: [
        { label: "Dialogue", phase: "solve" as const, path: "dialogue.json", kind: "conversation" },
      ],
      items: [],
      details: {},
    };
    await f.trial("t", outcome("valid", 4, { review }), { solveRunId: "late" });
    writeFileSync(
      join(f.runs.dirs("late").output, "dialogue.json"),
      JSON.stringify({
        version: 1,
        kind: "conversation",
        participants: [{ id: "agent", role: "agent", label: "Agent" }],
        turns: [{ index: 0, events: [{ type: "message", actor: "agent", text: "late answer" }] }],
        verdict: { passed: true },
      }),
    );
    f.publish(1);
    expect(f.store.report("job", 1)?.methods[0]?.entries[0]?.trajectory).toBeNull();
    await f.save("late", atif("late answer"));
    f.publish(2);
    const file = async (reportRevision: number) =>
      (
        await f.query({
          reportRevision,
          include: ["environment_trajectory", "agent_trajectory"],
          content: true,
        })
      ).samples[0]?.evidence;
    const r1 = await file(1);
    expect(r1?.agent_trajectory?.status).toBe("missing");
    expect(r1?.environment_trajectory?.files[0]?.content).toMatchObject({
      turns: [{ sessionStepIds: [] }],
    });
    expect((await file(2))?.environment_trajectory?.files[0]?.content).toMatchObject({
      turns: [{ sessionStepIds: [2] }],
    });
  });
});
