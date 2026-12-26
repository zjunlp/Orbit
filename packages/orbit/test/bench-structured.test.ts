// Explicit client doubles exercise CLI protocol and completion barriers; no real Runs are launched.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { Command } from "commander";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { registerBenchJobs } from "../src/cli/bench-jobs.ts";
import {
  readBenchSubmission,
  registerBenchSubmission,
  waitForBench,
} from "../src/cli/bench-submission.ts";
import { ApiError, OrbitClient } from "../src/client/index.ts";
import { BenchJobDetail, BenchTaskList, calibrationReport, Run } from "../src/contracts/index.ts";
import { contentDigest } from "../src/lib/content-digest.ts";

const dir = mkdtempSync(join(tmpdir(), "orbit-bench-structured-"));
const client = new OrbitClient({ url: "http://127.0.0.1:7717", token: "fixture", pid: 1 });
const requestId = "6fdcbf8a-4101-49aa-ae88-56bf00295e92";
const spec = {
  benchmark: "fixture",
  tasks: ["one"],
  methods: [{ name: "candidate", agent: "empty" }],
};
const time = "2026-12-07T00:00:00Z";

afterAll(() => rmSync(dir, { recursive: true, force: true }));
afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = 0;
});

function fixtureDetail() {
  return BenchJobDetail.parse({
    job: { id: "job", spec, state: "done", createdAt: time, endedAt: time },
    trials: [
      {
        id: "trial",
        jobId: "job",
        task: "one",
        method: "candidate",
        seed: 0,
        state: "done",
        solveRunId: "solve",
        verifyRunId: "verify",
        outcome: {
          execution: "succeeded",
          evaluation: "valid",
          score: 0,
          maxScore: 1,
          issues: [],
          cleanup: "done",
        },
        createdAt: time,
        endedAt: time,
      },
    ],
    summary: [],
  });
}
function fixtureRun(id: string) {
  return Run.parse({
    id,
    spec: { backend: "process", command: ["true"] },
    state: "succeeded",
    reason: null,
    exitCode: 0,
    node: "fixture",
    image: null,
    containerId: null,
    lease: null,
    code: null,
    note: "",
    cleanup: "done",
    createdAt: time,
    startedAt: time,
    endedAt: time,
  });
}
function program(connect: () => Promise<OrbitClient> = async () => client) {
  const command = new Command();
  const bench = command.command("bench");
  registerBenchSubmission(bench, connect);
  registerBenchJobs(bench, connect, vi.fn());
  return command;
}
function inputFile(value: unknown = spec) {
  const file = join(dir, "submission.json");
  writeFileSync(file, JSON.stringify(value));
  return file;
}
function capture() {
  return vi.spyOn(console, "log").mockImplementation(() => {});
}

describe("reading a calibration after an interrupted wait", () => {
  function detail(score: number, state: "running" | "rescoring" | "done" | "cancelled" = "done") {
    const data = fixtureDetail();
    const { job, trials } = data;
    const trial = trials[0];
    const method = job.spec.methods[0];
    assert(trial?.outcome && method);
    method.name = "empty";
    trial.method = method.name;
    trial.outcome.score = score;
    job.spec.calibration = { noOracle: [], rescore: true };
    job.state = state === "rescoring" ? "done" : state;
    if (state === "rescoring") job.rescore = { state: "started" };
    const report = calibrationReport(job, trials);
    assert(report);
    return { ...data, calibration: report };
  }

  async function show(data: BenchJobDetail, ...args: string[]) {
    vi.spyOn(client, "benchJob").mockResolvedValue(data);
    const bench = new Command();
    let output = "";
    registerBenchJobs(
      bench,
      async () => client,
      (json, value, text) => {
        output = json ? JSON.stringify(value) : text();
      },
    );
    await bench.parseAsync(["show", data.job.id, ...args], { from: "user" });
    expect(process.exitCode ?? 0).toBe(0);
    return output;
  }

  it("distinguishes valid scores from passing calibration and preserves the JSON detail", async () => {
    const bad = detail(1);
    const text = await show(bad);
    expect(text).toContain("fixture: NOT calibrated (job job)");
    expect(text).toContain("FAIL  empty scores the minimum");
    expect(JSON.parse(await show(bad, "--json"))).toEqual(bad);
    expect(await show(detail(0))).toContain("fixture: calibrated (job job)");
  });

  it.each(["running", "rescoring", "cancelled"] as const)(
    "shows %s without a verdict",
    async (state) => {
      const text = await show(detail(0, state));
      expect(text).toContain(`Calibration: ${state}`);
      expect(text).not.toMatch(/calibrated|PASS {2}|FAIL {2}/);
    },
  );

  it("keeps older details without calibration results readable", async () => {
    const data = fixtureDetail();
    data.job.spec.calibration = { noOracle: [], rescore: true };
    const text = await show(data);
    expect(text).toContain("job  done  fixture");
    expect(text).not.toMatch(/calibrat/i);
  });
});

describe("structured benchmark input", () => {
  it("exposes complete task discovery without dropping public questions or capabilities", async () => {
    const listing = BenchTaskList.parse({
      tasks: [
        {
          id: "one",
          title: null,
          supported: true,
          reason: null,
          public: { prompt: "Compute 2+2", metadata: { split: "train" } },
        },
      ],
      capabilities: {
        methods: ["external"],
        candidateProtocol: "orbit.candidate/1",
        conditions: {},
        scoreKind: "binary",
        rescore: "score",
      },
    });
    const info = vi.spyOn(client, "benchInfo").mockResolvedValue(listing);
    const output = capture();
    await program().parseAsync(["node", "orbit", "bench", "info", "fixture", "--json"]);
    expect(JSON.parse(String(output.mock.calls.at(-1)?.[0]))).toEqual(listing);
    await program().parseAsync([
      "node",
      "orbit",
      "bench",
      "info",
      "fixture",
      "--method",
      "codex",
      "--json",
    ]);
    expect(info).toHaveBeenLastCalledWith("fixture", "codex");
  });

  it("reads files and chunked stdin with identical normalization", async () => {
    const input = { ...spec, name: "quotes ' $HOME 中文 𝄞" };
    const bytes = Buffer.from(JSON.stringify(input));
    const fromStdin = await readBenchSubmission(
      "-",
      Readable.from([bytes.subarray(0, 33), bytes.subarray(33)]),
    );
    expect(fromStdin).toEqual(await readBenchSubmission(inputFile(input)));
    expect(fromStdin).toMatchObject({ name: input.name, seeds: 1, options: {}, lineage: {} });
  });
  it("rejects invalid UTF-8, oversized stdin and unknown fields", async () => {
    for (const bytes of [
      Buffer.from([0xff]),
      Buffer.alloc(1024 * 1024 + 1),
      Buffer.from(JSON.stringify({ ...spec, taks: [] })),
    ])
      await expect(readBenchSubmission("-", Readable.from([bytes]))).rejects.toThrow();
    const oversized = join(dir, "oversized.json");
    writeFileSync(oversized, Buffer.alloc(1024 * 1024 + 1));
    await expect(readBenchSubmission(oversized)).rejects.toThrow(/exceeds/);
  });
  it("checks workload estimates and rejects undeclared feedback fields", async () => {
    const workload = { chain: "a", batch: "b", solveMs: 500, next: { gapMs: 0, workMs: 200 } };
    const progress = { rounds: 0, sumMs: 0, releasedAtMs: 100 };
    const read = (fields: object) =>
      readBenchSubmission(inputFile({ ...spec, workload: { ...workload, ...fields } }));
    expect((await read({})).workload?.next?.probability).toBe(1);
    expect((await read({ solveMs: undefined, progress })).workload?.progress).toEqual(progress);
    for (const fields of [
      { chain: "a/b" },
      { batch: "" },
      { solveMs: 0 },
      { verifyMs: -1 },
      { solveMs: Number.MAX_SAFE_INTEGER + 1 },
      { progress: { ...progress, rounds: -1 } },
      { progress: { ...progress, sumMs: 1 } },
      { progress: { ...progress, releasedAtMs: -1 } },
      { progress: { ...progress, score: 1 } },
      { score: 1 },
      { next: { ...workload.next, probability: 1.1 } },
      { next: { ...workload.next, actualArrival: 10 } },
    ])
      await expect(read(fields)).rejects.toThrow();
  });
  it("pins the structure check offline and refuses an older daemon before checking or submitting", async () => {
    const current = { solves: 1, separateVerifies: 1 };
    const next = { ...current, stage: "train", gate: "proposal-or-replay" };
    const structure = {
      version: 1,
      planId: "full-v1",
      measurement: 0,
      stage: "train",
      current,
      remainingMeasurements: 2,
      outgoing: { kind: "required", next },
    };
    const workload = {
      chain: "one",
      batch: "train-0",
      progress: { rounds: 0, sumMs: 0, releasedAtMs: 100 },
      online: { stage: "step" },
      structure,
    };
    for (const invalid of [
      { online: undefined },
      { solveMs: 100 },
      { verifyMs: 100 },
      { next: { gapMs: 0, workMs: 200 } },
      { structure: { ...structure, current: { ...current, solves: 0 } } },
      { structure: { ...structure, outgoing: { kind: "required" } } },
      { structure: { ...structure, outgoing: { kind: "terminal", next } } },
      { structure: { ...structure, outgoing: { kind: "unknown", next } } },
    ]) {
      await expect(
        readBenchSubmission(inputFile({ ...spec, workload: { ...workload, ...invalid } })),
      ).rejects.toThrow();
    }
    const output = capture();
    const old = { ok: true as const, pid: 1, version: "old", startedAt: time };
    const health = vi.spyOn(client, "health").mockResolvedValue(old);
    const check = vi.spyOn(client, "benchCheck");
    const submit = vi.spyOn(client, "benchSubmit").mockResolvedValue(fixtureDetail().job);
    const args = ["node", "orbit", "bench", "submit", inputFile({ ...spec, workload }), "--json"];
    await program().parseAsync([...args, "--plan"]);
    expect(health).not.toHaveBeenCalled();
    const plan = JSON.parse(String(output.mock.calls.at(-1)?.[0]));
    expect(plan.enforcedChecks).toEqual(["bench.schedulingStructure"]);
    expect(plan.body.workload).toEqual(workload);
    expect(plan.payloadDigest).toBe(contentDigest({ body: plan.body, folder: plan.folder }));
    for (const flags of [["--check"], []]) {
      await program().parseAsync([...args, ...flags]);
      expect(JSON.parse(String(output.mock.calls.at(-1)?.[0])).error).toMatchObject({
        kind: "rejected",
        message: expect.stringMatching(/does not support scheduling structure/),
      });
    }
    expect(check).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    health.mockResolvedValue({ ...old, checks: ["bench.schedulingStructure"] });
    await program().parseAsync(args);
    expect(submit).toHaveBeenCalledWith(plan.body, plan.folder);
  });

  it("refuses a pinned SDK or JSON request on a daemon without identity checks", async () => {
    const output = capture();
    const health = vi
      .spyOn(client, "health")
      .mockResolvedValue({ ok: true, pid: 1, version: "old", startedAt: time });
    const submit = vi.spyOn(client, "benchSubmit");
    const args = [
      "node",
      "orbit",
      "bench",
      "submit",
      inputFile({ ...spec, expectedIdentities: { candidate: `sha256:${"a".repeat(64)}` } }),
      "--json",
    ];
    await program().parseAsync([...args, "--plan"]);
    expect(health).not.toHaveBeenCalled();
    expect(JSON.parse(String(output.mock.calls.at(-1)?.[0])).enforcedChecks).toContain(
      "bench.expectedIdentities",
    );
    await program().parseAsync(args);
    expect(health).toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    expect(JSON.parse(String(output.mock.calls.at(-1)?.[0])).error).toMatchObject({
      kind: "rejected",
      message: expect.stringMatching(/does not check/),
    });
  });

  it("rejects a content pin if the daemon only supports Harness pins", async () => {
    const output = capture();
    vi.spyOn(client, "health").mockResolvedValue({
      ok: true,
      pid: 1,
      version: "old",
      startedAt: time,
      checks: ["bench.expectedIdentities"],
    });
    const submit = vi.spyOn(client, "benchSubmit");
    const file = inputFile({ ...spec, expectedBenchmarkContentDigest: `sha256:${"b".repeat(64)}` });
    const args = ["node", "orbit", "bench", "submit", file, "--json"];
    await program().parseAsync([...args, "--plan"]);
    expect(JSON.parse(String(output.mock.calls.at(-1)?.[0])).enforcedChecks).toContain(
      "bench.expectedBenchmarkContentDigest",
    );
    await program().parseAsync(args);
    expect(submit).not.toHaveBeenCalled();
    expect(JSON.parse(String(output.mock.calls.at(-1)?.[0])).error.message).toMatch(
      /cannot check pinned benchmark content/,
    );
  });
  it("plans offline and submits exactly the fingerprinted body with equivalent defaults", async () => {
    const output = capture();
    const connect = vi.fn(async () => client);
    await program(connect).parseAsync([
      "node",
      "orbit",
      "bench",
      "submit",
      inputFile(),
      "--plan",
      "--json",
      "--folder",
      "study",
      "--request-id",
      requestId,
    ]);
    const plan = JSON.parse(String(output.mock.calls.at(-1)?.[0]));
    expect(connect).not.toHaveBeenCalled();
    expect(plan.body.requestId).toBeUndefined();
    expect(plan.payloadDigest).toBe(contentDigest({ body: plan.body, folder: "study" }));
    const submit = vi.spyOn(client, "benchSubmit").mockResolvedValue(fixtureDetail().job);
    await program().parseAsync([
      "node",
      "orbit",
      "bench",
      "submit",
      inputFile({ ...spec, seeds: 1, options: {}, lineage: {} }),
      "--json",
      "--folder",
      "study",
      "--request-id",
      requestId,
    ]);
    expect(submit).toHaveBeenCalledWith({ ...plan.body, requestId }, "study");
  });
  it.each([
    [409, "rejected"],
    [400, "rejected"],
    [408, "uncertain"],
    [503, "uncertain"],
  ])("classifies HTTP %s as %s without looking up an old job", async (status, kind) => {
    const output = capture();
    vi.spyOn(client, "benchSubmit").mockRejectedValue(new ApiError(status, "fixture failure"));
    const lookup = vi.spyOn(client, "benchSubmission");
    await program().parseAsync([
      "node",
      "orbit",
      "bench",
      "submit",
      inputFile(),
      "--json",
      "--request-id",
      requestId,
    ]);
    expect(JSON.parse(String(output.mock.calls.at(-1)?.[0]))).toEqual({
      error: { kind, status, message: "fixture failure" },
    });
    expect(lookup).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });
  it("rejects conflicting request identities before connecting", async () => {
    const output = capture();
    const connect = vi.fn(async () => client);
    await program(connect).parseAsync([
      "node",
      "orbit",
      "bench",
      "submit",
      inputFile({ ...spec, requestId }),
      "--json",
      "--request-id",
      "c3840461-8c97-4ec6-b2ba-02490b25c06e",
    ]);
    expect(JSON.parse(String(output.mock.calls.at(-1)?.[0]))).toMatchObject({
      error: { kind: "rejected", message: expect.stringMatching(/conflicts/) },
    });
    expect(connect).not.toHaveBeenCalled();
  });
});

describe("benchmark completion barrier", () => {
  it("limits outstanding Run lookups when an older daemon returns full details", async () => {
    const detail = fixtureDetail();
    const trial = detail.trials[0];
    assert(trial);
    detail.trials = Array.from({ length: 129 }, (_, i) => ({
      ...trial,
      id: `trial-${i}`,
      solveRunId: `run-${i}`,
    }));
    vi.spyOn(client, "benchJobPoll").mockResolvedValue(detail);
    let current = 0;
    let peak = 0;
    const get = vi.spyOn(client, "get").mockImplementation(async (id) => {
      peak = Math.max(peak, ++current);
      await Promise.resolve();
      current--;
      return fixtureRun(id);
    });
    expect(await waitForBench(client, "job", vi.fn())).toEqual(detail);
    expect(get).toHaveBeenCalledTimes(130);
    expect(peak).toBeLessThanOrEqual(8);
    get.mockResolvedValue(fixtureRun("different"));
    await expect(waitForBench(client, "job", vi.fn())).rejects.toThrow("different Run");
  });
  it("rejects a mismatched pending, failed, ready or legacy response before following it", async () => {
    const detail = fixtureDetail();
    detail.job.id = "other";
    const poll = vi.spyOn(client, "benchJobPoll");
    const get = vi.spyOn(client, "get");
    const pause = vi.fn(async () => {});
    poll
      .mockResolvedValueOnce({ status: "pending", jobId: "other" })
      .mockResolvedValueOnce({ status: "cleanup_failed", jobId: "other", runs: ["run"] })
      .mockResolvedValueOnce({ status: "ready", detail })
      .mockResolvedValueOnce(detail);
    for (let i = 0; i < 4; i++)
      await expect(waitForBench(client, "job", pause)).rejects.toThrow("different evaluation");
    expect(get).not.toHaveBeenCalled();
    expect(pause).not.toHaveBeenCalled();
  });
  it("waits for trial completion, execution, cleanup and lease release, including earlier attempts", async () => {
    const detail = fixtureDetail();
    const trial = detail.trials[0];
    assert(trial?.outcome);
    const outcome = trial.outcome;
    trial.history.push({ verifyRunId: "old-scoring", outcome, endedAt: time });
    trial.priorAttempts = [
      {
        solveRunId: "old-solve",
        verifyRunId: "old-verify",
        outcome,
        history: [{ verifyRunId: "old-attempt-scoring", outcome, endedAt: time }],
      },
    ];
    let step = 0;
    const pause = vi.fn(async () => {
      step += 1;
    });
    vi.spyOn(client, "benchJobPoll").mockImplementation(async () => {
      const next = structuredClone(detail);
      if (step === 0) next.job.state = "running";
      if (step === 1) {
        const trial = next.trials[0];
        assert(trial);
        trial.state = "verifying";
      }
      return next;
    });
    const get = vi.spyOn(client, "get").mockImplementation(async (id) => {
      const run = fixtureRun(id);
      if (id === "old-solve") {
        if (step === 2) run.state = "running";
        if (step === 3) run.cleanup = "pending";
        if (step === 4)
          run.lease = {
            id: "lease",
            runId: id,
            node: "fixture",
            gpuIds: [],
            roles: [],
            cpus: 1,
            memGB: 1,
            state: "active",
            createdAt: time,
            releasedAt: null,
          };
      }
      return run;
    });
    expect(await waitForBench(client, "job", pause)).toEqual(detail);
    expect(pause).toHaveBeenCalledTimes(5);
    expect(new Set(get.mock.calls.map(([id]) => id))).toEqual(
      new Set(["solve", "verify", "old-scoring", "old-solve", "old-verify", "old-attempt-scoring"]),
    );
  });
  it("recovers read transport failures on the same Job and still confirms cleanup", async () => {
    const detail = fixtureDetail();
    const job = vi
      .spyOn(client, "benchJobPoll")
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockRejectedValueOnce(new ApiError(503, "temporarily unavailable"))
      .mockResolvedValue(detail);
    vi.spyOn(client, "get")
      .mockRejectedValueOnce(new DOMException("read timed out", "TimeoutError"))
      .mockImplementation(async (id) => fixtureRun(id));
    const submit = vi.spyOn(client, "benchSubmit");
    const cancel = vi.spyOn(client, "benchCancel");
    const pause = vi.fn(async () => {});
    expect(await waitForBench(client, "job", pause)).toEqual(detail);
    expect(job.mock.calls.every(([id]) => id === "job")).toBe(true);
    expect(pause).toHaveBeenCalledTimes(3);
    expect(submit).not.toHaveBeenCalled();
    expect(cancel).not.toHaveBeenCalled();
  });
  it.each([401, 404, 409])("does not retry explicit HTTP %i read errors", async (status) => {
    const error = new ApiError(status, "explicit read rejection");
    const job = vi.spyOn(client, "benchJobPoll").mockRejectedValue(error);
    const pause = vi.fn(async () => {});
    await expect(waitForBench(client, "job", pause)).rejects.toBe(error);
    expect(job).toHaveBeenCalledTimes(1);
    expect(pause).not.toHaveBeenCalled();
  });
  it("bounds repeated read failures instead of reporting completion", async () => {
    const error = new TypeError("fetch failed");
    const job = vi.spyOn(client, "benchJobPoll").mockRejectedValue(error);
    const pause = vi.fn(async () => {});
    await expect(waitForBench(client, "job", pause)).rejects.toBe(error);
    expect(job).toHaveBeenCalledTimes(5);
    expect(pause).toHaveBeenCalledTimes(4);
  });
  it("fails explicitly if any retained Run cannot clean up", async () => {
    vi.spyOn(client, "benchJobPoll").mockResolvedValue(fixtureDetail());
    vi.spyOn(client, "get").mockImplementation(async (id) => ({
      ...fixtureRun(id),
      cleanup: "failed",
    }));
    await expect(waitForBench(client, "job", vi.fn())).rejects.toThrow(
      /cleanup failed.*solve.*verify/,
    );
    const output = capture();
    await program().parseAsync(["node", "orbit", "bench", "wait", "job", "--json"]);
    expect(JSON.parse(String(output.mock.calls.at(-1)?.[0]))).toMatchObject({
      error: {
        kind: "wait_failed",
        jobId: "job",
        message: expect.stringMatching(/cleanup failed/),
      },
    });
    expect(process.exitCode).toBe(1);
  });
  it.each(["valid", "invalid", "cancelled", "failed"])(
    "preserves complete %s detail and uses an honest exit code",
    async (condition) => {
      const detail = fixtureDetail();
      const outcome = detail.trials[0]?.outcome;
      assert(outcome);
      if (condition === "invalid") outcome.evaluation = "invalid";
      if (condition === "cancelled") detail.job.state = "cancelled";
      if (condition === "failed") outcome.execution = "failed";
      vi.spyOn(client, "benchJobPoll").mockResolvedValue(detail);
      vi.spyOn(client, "get").mockImplementation(async (id) => fixtureRun(id));
      const output = capture();
      await program().parseAsync(["node", "orbit", "bench", "wait", "job", "--json"]);
      expect(JSON.parse(String(output.mock.calls.at(-1)?.[0]))).toEqual(detail);
      expect(process.exitCode ?? 0).toBe(condition === "valid" ? 0 : 1);
    },
  );
  it("retains the accepted job and request IDs when submit --wait cannot read status", async () => {
    const submit = vi.spyOn(client, "benchSubmit").mockResolvedValue(fixtureDetail().job);
    vi.spyOn(client, "benchJobPoll").mockRejectedValue(new ApiError(403, "status unavailable"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const output = capture();
    const args = ["bench", "submit", inputFile({ ...spec, requestId }), "--wait"];
    await program().parseAsync([...args, "--json"], { from: "user" });
    expect(JSON.parse(String(output.mock.calls.at(-1)?.[0]))).toEqual({
      error: {
        kind: "wait_failed",
        jobId: "job",
        requestId,
        status: 403,
        message: "status unavailable",
      },
    });
    expect(submit).toHaveBeenCalledTimes(1);
    expect(process.exitCode).toBe(1);
    await expect(program().parseAsync(args, { from: "user" })).rejects.toThrow(
      "orbit bench wait job",
    );
  });
  it.each(["submit", "run"])("%s --wait uses the same complete result contract", async (cmd) => {
    const detail = fixtureDetail();
    vi.spyOn(client, "benchSubmit").mockResolvedValue(detail.job);
    vi.spyOn(client, "benchJobPoll").mockResolvedValue(detail);
    vi.spyOn(client, "get").mockImplementation(async (id) => fixtureRun(id));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const output = capture();
    await program().parseAsync([
      "node",
      "orbit",
      "bench",
      ...(cmd === "submit" ? ["submit", inputFile()] : ["run", "demo", "-m", "empty"]),
      "--wait",
      "--json",
    ]);
    expect(JSON.parse(String(output.mock.calls.at(-1)?.[0]))).toEqual(detail);
  });
});
