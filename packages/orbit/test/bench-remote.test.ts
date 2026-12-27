// Real scheduling, trial linkage, worker HTTP handlers, bundle transport and SQLite.
// Adapter replies, SSH transport, resource probes and container completion are fixtures.
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { AdapterClient } from "../src/bench/library/adapter-client.ts";
import { BenchmarkRegistry } from "../src/bench/library/registry.ts";
import { stageSolveInputs } from "../src/bench/portable.ts";
import { BenchService } from "../src/bench/service.ts";
import { NodeClient, NodeError } from "../src/cluster/client.ts";
import { ClusterService } from "../src/cluster/service.ts";
import { inspectSolveOutput } from "../src/cluster/solve-output.ts";
import { createWorkerApp } from "../src/cluster/worker.ts";
import { ensureHome, orbitPaths } from "../src/config/paths.ts";
import {
  AdapterRunSpec,
  BenchJob,
  NodeResources,
  type Run,
  type RunSpecInput,
  Trial,
} from "../src/contracts/index.ts";
import { evidenceSources } from "../src/daemon/evidence-sources.ts";
import { inspectCandidate } from "../src/lib/candidate.ts";
import { pinInput, verifyInputs } from "../src/lib/input-pins.ts";
import { RunService } from "../src/runs/service.ts";
import { Store } from "../src/store/index.ts";
import { packBundle, receiveBundle, treeHash } from "../src/workspace/bundle.ts";
import { DatasetRegistry } from "../src/workspace/datasets.ts";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const at = "2026-12-19T00:00:00Z";
const fixtureImage = { image: "fixture/not-run", command: ["true"] };
function node(name: string) {
  const home = mkdtempSync(join(tmpdir(), "orbit-bench-remote-"));
  const paths = orbitPaths({ ORBIT_HOME: home, ORBIT_NODE: name });
  ensureHome(paths);
  const store = new Store(paths.db);
  const probe = async () =>
    NodeResources.parse({
      node: name,
      probedAt: new Date().toISOString(),
      gpus: [],
      gpuError: null,
      cpu: { count: 8, load1: 0, busy: 0 },
      memory: { totalGB: 64, availableGB: name === "primary" ? 0 : 60 },
      disk: { path: home, totalGB: 500, freeGB: 400 },
    });
  const runs = new RunService({ store, paths, probe });
  cleanups.push(async () => {
    await runs.stop();
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  return {
    paths,
    store,
    runs,
    datasets: new DatasetRegistry(paths.datasets),
    profiles: async () => [],
  };
}

const done = (run: Run): Run => ({
  ...run,
  state: "succeeded",
  exitCode: 0,
  cleanup: "done",
  startedAt: at,
  endedAt: at,
});

async function fixture() {
  const worker = node("worker");
  const primary = node("primary");
  await worker.runs.stop();
  const { paths, runs, store } = primary;
  const app = createWorkerApp({ ...worker, bundles: worker.paths.bundles, token: () => "fixture" });
  vi.stubGlobal("fetch", (url: string, init: RequestInit) => app.fetch(new Request(url, init)));
  const client = new NodeClient("http://fixture.invalid", "fixture");
  const cluster = new ClusterService({ ...primary, files: paths, link: async () => client });
  cleanups.push(() => cluster.stop());
  runs.setRemote(cluster);
  await cluster.addNode("worker");
  const source = join(paths.home, "source");
  mkdirSync(source);
  writeFileSync(join(source, "solve.py"), "print('fixture')\n");
  const candidate = {
    source,
    digest: inspectCandidate(source),
    command: ["python", "/orbit-candidate/solve.py"],
    feedback: "feedback.json",
  };
  const registry = new BenchmarkRegistry(paths.benchmarks);
  registry.put({ name: "fixture", adapter: "manifest", path: paths.home });
  const bench = new BenchService({ runs, paths, store, registry, self: [process.execPath] });
  cleanups.push(() => bench.stop());
  const held = join(paths.home, "private-grader.txt");
  writeFileSync(held, "not mounted");
  const job = BenchJob.parse({
    id: "job",
    state: "running",
    createdAt: at,
    endedAt: null,
    spec: {
      benchmark: "fixture",
      tasks: ["task"],
      methods: [{ name: "candidate", agent: "external", candidate }],
    },
    benchmarkContent: {
      digest: `sha256:${"a".repeat(64)}`,
      shared: [await pinInput(held)],
      tasks: {},
    },
  });
  const trial = Trial.parse({
    id: "job.1",
    jobId: job.id,
    task: "task",
    method: "candidate",
    seed: 1,
    state: "pending",
    solveRunId: null,
    verifyRunId: null,
    outcome: null,
    createdAt: at,
    endedAt: null,
  });
  store.putJob(job);
  store.putTrial(trial);
  vi.spyOn(AdapterClient.prototype, "solve").mockResolvedValue({
    spec: {
      image: fixtureImage.image,
      agentTask: {
        instruction: "Answer",
        input: { kind: "text", questions: [{ id: "task", prompt: "2+2" }] },
      },
    },
    issues: [],
  });
  const verify = vi
    .spyOn(AdapterClient.prototype, "verify")
    .mockImplementation(async (_trial, ref) => {
      const answer = readFileSync(join(ref.output, "answer"), "utf8");
      return {
        spec: { ...fixtureImage, mounts: [{ source: ref.output, target: "/solve", mode: "ro" }] },
        issues: answer === "4" ? [] : ["wrong"],
      };
    });
  vi.spyOn(AdapterClient.prototype, "score").mockResolvedValue({
    score: 1,
    maxScore: 1,
    issues: [],
    invalid: false,
  });
  bench.start();
  await expect.poll(() => worker.runs.storeList({}).length, { timeout: 5000 }).toBe(1);
  const remote = worker.runs.storeList({})[0] as Run;
  await expect.poll(() => store.getSync(remote.id)?.confirmed).toBe(true);
  const output = worker.runs.dirs(remote.id).output;
  writeFileSync(join(output, "answer"), "4");
  writeFileSync(join(output, "feedback.json"), '{"feedback":"fixture"}');
  return {
    cluster,
    worker,
    primary,
    bench,
    remote,
    output,
    verify,
    client,
    trial: () => store.getTrial(trial.id),
  };
}

it("dispatches a portable candidate, waits for retained evidence, and rescores with the worker offline", async () => {
  const { cluster, worker, primary, bench, remote, output, verify, client, trial } =
    await fixture();
  expect(remote.origin).toBe("primary");
  expect(remote.spec.resources.node).toBe("worker");
  expect(remote.spec.inputPins).toEqual([remote.spec.solveInputs]);
  expect(JSON.stringify(remote.spec)).not.toContain(primary.paths.home);
  const [code, question] = remote.spec.mounts;
  expect(code?.source).toContain(worker.paths.bundles);
  expect(readFileSync(join(code?.source ?? "", "solve.py"), "utf8")).toContain("fixture");
  expect(readFileSync(question?.source ?? "", "utf8")).toContain("2+2");
  expect(readdirSync(remote.spec.solveInputs?.path ?? "")).toEqual(["0", "1"]);
  const staged = primary.runs.get(remote.id)?.spec.solveInputs?.path;
  if (!staged) throw new Error("primary solve inputs missing");
  expect(existsSync(staged)).toBe(true);
  worker.store.putRun(done(remote));
  const send = client.request.bind(client);
  const interrupted = vi.spyOn(client, "request").mockImplementation((path, init) => {
    if (path.endsWith("solve-output")) throw new NodeError("transfer interrupted", 503);
    return send(path, init);
  });
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  await cluster.syncAll();
  expect(log).toHaveBeenCalled();
  expect(verify).not.toHaveBeenCalled();
  expect(primary.runs.get(remote.id)).toMatchObject({
    state: "succeeded",
    cleanup: "done",
    recordSync: "pending",
    lease: { state: "released" },
  });
  interrupted.mockRestore();
  await cluster.syncAll();
  await expect.poll(() => trial()?.state).toBe("verifying");
  expect(primary.runs.get(remote.id)).toMatchObject({
    recordSync: "complete",
    remoteOutput: { digest: expect.stringMatching(/^sha256:/) },
  });
  expect(verify).toHaveBeenCalledTimes(1);
  const verifier = primary.runs.get(trial()?.verifyRunId ?? "") as Run;
  expect(verifier.spec.resources.node).toBe("primary");
  expect(verifier.spec.mounts[0]?.source).toBe(primary.runs.dirs(remote.id).output);
  expect(trial()?.issues).toEqual([]);
  primary.store.putRun(done(verifier));
  primary.runs.emit("change", { run: done(verifier) });
  await expect.poll(() => trial()?.outcome?.evaluation).toBe("valid");
  expect(existsSync(dirname(staged))).toBe(false);
  cluster.removeNode("worker");
  writeFileSync(join(output, "feedback.json"), "changed on worker");
  const feedback = await evidenceSources({ runs: primary.runs, cluster }).feedback(
    primary.runs.get(remote.id) as Run,
    "feedback.json",
  );
  expect(feedback.data.toString()).toBe('{"feedback":"fixture"}');
  // A finished job can outlive all of its temporary directories.
  const staging = join(primary.paths.bench, "job");
  renameSync(staging, join(primary.paths.bench, "archived"));
  expect(bench.rescore("job").trials).toEqual(["job.1"]);
  expect(statSync(staging).mode & 0o777).toBe(0o700);
  await expect.poll(() => trial()?.state).toBe("verifying");
  expect(verify).toHaveBeenCalledTimes(2);
});

it("exports retained remote outputs offline, skipping missing or changed copies", async () => {
  const { cluster, worker, primary, bench, remote, trial } = await fixture();
  worker.store.putRun(done(remote));
  await cluster.syncAll();
  await expect.poll(() => trial()?.state).toBe("verifying");
  cluster.removeNode("worker");
  const run = primary.runs.get(remote.id) as Run;
  primary.store.putRun({ ...run, id: "ordinary", remoteOutput: undefined });
  const dest = mkdtempSync(join(tmpdir(), "orbit-bench-export-"));
  cleanups.push(() => rmSync(dest, { recursive: true, force: true }));
  const result = await bench.exportFolder("", dest);
  const verifying = trial()?.verifyRunId;
  expect(verifying).toBeTruthy();
  expect(result.runs).toBe(1);
  expect(result.skipped.sort()).toEqual(
    [
      `${verifying}: wait for execution and cleanup to finish before exporting Run files`,
      "ordinary: outputs stay on worker",
    ].sort(),
  );
  const solve = join(dest, "runs", run.id);
  expect(readFileSync(join(solve, "orbit", "output", "answer"), "utf8")).toBe("4");
  expect(JSON.parse(readFileSync(join(solve, "run.json"), "utf8"))).toMatchObject({
    remoteOutput: run.remoteOutput,
    recordSync: "complete",
  });
  writeFileSync(join(primary.runs.dirs(run.id).output, "answer"), "changed");
  const next = await bench.exportFolder("", join(dest, "again"));
  expect(next.skipped).toContainEqual(expect.stringContaining(`${run.id}: retained solve output`));
});

it("keeps local output conflicts pending until the original files have been set aside", async () => {
  const { cluster, worker, primary, remote, verify, trial } = await fixture();
  worker.store.putRun(done(remote));
  const output = primary.runs.dirs(remote.id).output;
  writeFileSync(join(output, "answer"), "local");
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  await cluster.syncAll();
  expect(log).toHaveBeenCalled();
  expect(primary.runs.get(remote.id)).toMatchObject({
    state: "succeeded",
    cleanup: "done",
    recordSync: "pending",
  });
  expect(verify).not.toHaveBeenCalled();
  expect(readFileSync(join(output, "answer"), "utf8")).toBe("local");
  renameSync(output, join(primary.paths.home, "held"));
  mkdirSync(output);
  await cluster.syncAll();
  await expect.poll(() => trial()?.state).toBe("verifying");
  expect(primary.runs.get(remote.id)).toMatchObject({
    recordSync: "complete",
    remoteOutput: { digest: expect.stringMatching(/^sha256:/) },
  });
});

it.each(["symbolic", "hard"])(
  "invalidates %s links in returned outputs without scoring or fabricating an execution failure",
  async (kind) => {
    const { cluster, worker, remote, output, verify, trial } = await fixture();
    const link = join(output, "invalid-link");
    if (kind === "symbolic") symlinkSync("../metrics.jsonl", link);
    else linkSync(join(output, "../metrics.jsonl"), link);
    worker.store.putRun(done(remote));
    await cluster.syncAll();
    await expect.poll(() => trial()?.state).toBe("done");
    expect(verify).not.toHaveBeenCalled();
    expect(trial()?.outcome).toMatchObject({
      execution: "succeeded",
      cleanup: "done",
      evaluation: "invalid",
      failure: "infra",
      score: null,
    });
  },
);

it("rejects hard links preserved by the archive at the receiving end", async () => {
  const { paths } = node("primary");
  const output = join(paths.home, "output");
  mkdirSync(output);
  writeFileSync(join(output, "a"), "answer");
  linkSync(join(output, "a"), join(output, "b"));
  const received = await receiveBundle(paths.bundles, await treeHash(output), packBundle(output));
  await expect(pinInput(received)).resolves.toMatchObject({ digest: expect.any(String) });
  await expect(inspectSolveOutput(received)).rejects.toThrow(/hard link/);
});

it("keeps the received output pinned through verification and scoring", async () => {
  const { cluster, worker, primary, remote, trial } = await fixture();
  worker.store.putRun(done(remote));
  await cluster.syncAll();
  await expect.poll(() => trial()?.state).toBe("verifying");
  const verify = primary.runs.get(trial()?.verifyRunId ?? "") as Run;
  writeFileSync(join(primary.runs.dirs(remote.id).output, "answer"), "tampered");
  await expect(verifyInputs(verify.spec.inputPins)).rejects.toThrow(/changed/);
  primary.store.putRun(done(verify));
  primary.runs.emit("change", { run: done(verify) });
  await expect.poll(() => trial()?.state).toBe("done");
  expect(trial()?.outcome).toMatchObject({ evaluation: "invalid", failure: "infra", score: null });
  expect(AdapterClient.prototype.score).not.toHaveBeenCalled();
});

it("keeps a whole-directory mount stable across retries, concurrent staging and content changes", async () => {
  const { paths } = node("primary");
  const staging = join(paths.bench, "job", "trial");
  mkdirSync(staging, { recursive: true });
  const source = join(staging, "question.json");
  writeFileSync(source, "first");
  const original = await pinInput(staging);
  const prepare = () =>
    stageSolveInputs(
      {
        ...fixtureImage,
        mounts: [{ source: staging, target: "/input", mode: "ro" }],
      },
      staging,
      "manifest",
    );
  const [first, second] = await Promise.all([prepare(), prepare()]);
  if (!first) throw new Error("missing first snapshot");
  expect(second).toEqual(first);
  for (let i = 0; i < 4; i++) expect(await prepare()).toEqual(first);
  expect(await pinInput(staging)).toEqual(original);
  expect(readdirSync(staging)).toEqual(["question.json"]);
  expect(readdirSync(dirname(first.path))).toHaveLength(1);
  expect(readdirSync(join(first.path, "0"))).toEqual(["question.json"]);
  writeFileSync(source, "second");
  const changed = await prepare();
  if (!changed) throw new Error("missing changed snapshot");
  expect(changed.digest).not.toBe(first.digest);
  expect(readFileSync(join(changed.path, "0", "question.json"), "utf8")).toBe("second");
  expect(readFileSync(join(first.path, "0", "question.json"), "utf8")).toBe("first");
  expect(readdirSync(dirname(first.path))).toHaveLength(2);
  writeFileSync(join(changed.path, "0", "question.json"), "unreviewed");
  expect(await prepare()).toBeUndefined();
  expect(readdirSync(staging)).toEqual(["question.json"]);
});

it("stages only reviewed scripts and private read-only trial sources, never general host mounts", async () => {
  const { paths, runs } = node("primary");
  const staging = join(paths.bench, "job", "trial");
  mkdirSync(staging, { recursive: true });
  const adapter = join(paths.home, "adapter.py");
  const script = join(paths.home, "subject.py");
  const question = join(staging, "question.json");
  writeFileSync(script, "print('fixture')");
  writeFileSync(question, "{}");
  const link = join(staging, "outside");
  symlinkSync(paths.home, link);
  const spec: RunSpecInput = {
    ...fixtureImage,
    mounts: [
      { source: script, target: "/subject.py" },
      { source: question, target: "/input" },
    ],
  };
  expect(await stageSolveInputs(spec, staging, adapter)).toBeUndefined();
  spec.inputPins = [await pinInput(script)];
  for (const extra of [
    { passEnv: ["API_KEY"] },
    { auth: "profile" },
    { backend: "process" as const },
    { mounts: [{ source: join(link, "subject.py"), target: "/bad" }] },
    { mounts: [{ source: question, target: "/input", mode: "rw" as const }] },
  ])
    expect(await stageSolveInputs({ ...spec, ...extra }, staging, adapter)).toBeUndefined();
  const portable = await stageSolveInputs(spec, staging, adapter);
  expect(portable?.path.startsWith(`${staging}/`)).toBe(false);
  expect(AdapterRunSpec.safeParse({ ...fixtureImage, solveInputs: portable }).success).toBe(false);
  await expect(runs.submit({ ...fixtureImage, solveInputs: portable })).rejects.toThrow(
    /only evaluation trials/,
  );
  writeFileSync(script, "changed");
  await expect(verifyInputs(spec.inputPins)).rejects.toThrow(/changed/);
});
