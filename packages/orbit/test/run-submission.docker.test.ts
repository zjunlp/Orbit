// Opt-in real Docker through a private Orbit daemon. No model, Agent CLI or image download.
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type ServerType, serve } from "@hono/node-server";
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from "vitest";
import { OrbitClient } from "../src/client/index.ts";
import { orbitPaths, updateConfig } from "../src/config/paths.ts";
import { isTerminal, Run, type RunSubmissionInput } from "../src/contracts/index.ts";
import { type StartedDaemon, startDaemon } from "../src/daemon/server.ts";
import { containerName } from "../src/executor/control.ts";
import * as docker from "../src/executor/docker.ts";
import { inspectCandidate } from "../src/lib/candidate.ts";
import { Store } from "../src/store/index.ts";

const image = process.env.ORBIT_TEST_IMAGE ?? "python:3.12-slim";
let home: string;
let daemon: StartedDaemon;
let client: OrbitClient;
let proxy: ServerType | undefined;
const accepted = Promise.withResolvers<void>();
const release = Promise.withResolvers<void>();
const delay = () => new Promise((resolve) => setTimeout(resolve, 100));
async function until(id: string, test: (run: Run) => boolean): Promise<Run> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const run = await client.get(id);
    if (test(run)) return run;
    if (Date.now() >= deadline)
      throw new Error(`Timed out: ${run.state}, ${run.reason}, cleanup=${run.cleanup}`);
    await delay();
  }
}

async function finishRun(run: Run) {
  if (!isTerminal(run.state)) await client.cancel(run.id);
  const done = await until(run.id, (value) => isTerminal(value.state) && value.cleanup === "done");
  if (done.lease && done.lease.state !== "released")
    throw new Error(`Lease not released: ${done.id}`);
}

const restart = async () => {
  daemon = await startDaemon(orbitPaths({ ORBIT_HOME: home }), {
    port: 0,
    tickMs: 100,
    self: [process.execPath, join(import.meta.dirname, "../src/bin.ts")],
  });
  client = new OrbitClient({ url: daemon.url, token: daemon.token, pid: process.pid });
};

describe.runIf(process.env.ORBIT_E2E === "1")("real recoverable run creation", () => {
  beforeAll(async () => {
    if (!(await docker.imageExists(image))) throw new Error(`Local image required: ${image}`);
    home = mkdtempSync(join(tmpdir(), "orbit-run-submission-real-"));
    await restart();
    const doctor = await client.doctor();
    expect(doctor.checks.find((check) => check.name === "docker")?.ok).toBe(true);
    const resources = await client.resources();
    expect(resources.cpu.count).toBeGreaterThanOrEqual(1);
    expect(resources.memory.availableGB).toBeGreaterThan(1);
  });

  afterAll(async () => {
    release.resolve();
    if (proxy)
      await new Promise<void>((resolve, reject) => {
        proxy?.close((error) => (error ? reject(error) : resolve()));
        if (proxy && "closeAllConnections" in proxy) proxy.closeAllConnections();
      });
    let safe = true;
    try {
      if (client) {
        for (const run of await client.list({ limit: 100 })) await finishRun(run);
      }
    } catch (error) {
      safe = false;
      throw error;
    } finally {
      await daemon?.stop();
      if (home && safe) rmSync(home, { recursive: true, force: true });
    }
  });

  it("recovers a dropped creation response and daemon restart without creating or executing twice", async () => {
    const requestId = randomUUID();
    const spec = {
      name: "Recover run creation",
      image,
      network: false,
      resources: { cpus: 1, memGB: 1, gpus: 0 },
      timeoutMin: 5,
      command: ["sh", "-c", 'echo once >> "$ORBIT_OUTPUT/created"; sleep 120'],
    };
    const input: RunSubmissionInput = { requestId, spec };
    // The real daemon has committed before this transport fixture drops only the caller's response.
    proxy = await new Promise<ServerType>((resolve) => {
      const listener = serve(
        {
          hostname: "127.0.0.1",
          port: 0,
          fetch: async (incoming) => {
            const response = await fetch(`${daemon.url}/api/v1/runs?folder=original`, {
              method: "POST",
              headers: {
                authorization: `Bearer ${daemon.token}`,
                "content-type": "application/json",
              },
              body: await incoming.text(),
            });
            const body = await response.text();
            accepted.resolve();
            await release.promise;
            return new Response(body, {
              status: response.status,
              headers: { "content-type": "application/json" },
            });
          },
        },
        () => resolve(listener),
      );
    });
    const address = proxy.address();
    if (!address || typeof address === "string") throw new Error("Proxy did not listen");
    const abort = new AbortController();
    const sent = fetch(`http://127.0.0.1:${address.port}`, {
      method: "POST",
      body: JSON.stringify(input),
      signal: abort.signal,
    });
    await accepted.promise;
    abort.abort();
    await expect(sent).rejects.toThrow();
    release.resolve();
    const saved = (await client.runSubmission(requestId)).run;
    if (!saved) throw new Error("Creation was not persisted by the real daemon");
    const repeats = await Promise.all([
      client.submit(input, "original"),
      client.submit(input, "original"),
    ]);
    expect(repeats.map((run) => run.id)).toEqual([saved.id, saved.id]);
    const running = await until(saved.id, (run) => run.state === "running");
    const container = running.containerId;
    if (!container) throw new Error("Run has no container");
    await expect
      .poll(() => {
        try {
          return readFileSync(join(daemon.runs.dirs(saved.id).output, "created"), "utf8");
        } catch {
          return "";
        }
      })
      .toBe("once\n");
    await client.move([saved.id], "moved/later");
    await daemon.stop();
    await restart();
    const recovered = await client.submit(input, "original");
    expect(recovered).toMatchObject({
      id: saved.id,
      containerId: container,
      folder: "moved/later",
      submission: saved.submission,
    });
    expect((await client.runSubmission(requestId)).run?.id).toBe(saved.id);
    expect(readFileSync(join(daemon.runs.dirs(saved.id).output, "created"), "utf8")).toBe("once\n");
    await expect(
      client.submit({ requestId, spec: { ...spec, command: ["false"] } }, "original"),
    ).rejects.toThrow(/different|conflict/i);
    expect(await client.list()).toHaveLength(1);
    expect(
      (await client.events(saved.id)).filter((event) => event.kind === "submitted"),
    ).toHaveLength(1);
    await client.cancel(saved.id);
    expect(
      await until(saved.id, (run) => isTerminal(run.state) && run.cleanup === "done"),
    ).toMatchObject({
      state: "cancelled",
      cleanup: "done",
      lease: { state: "released" },
    });
    expect(await docker.inspectContainer(container)).toBeNull();
    expect((await client.submit(input, "original")).id).toBe(saved.id);
    expect(await client.list()).toHaveLength(1);
  }, 90_000);

  it("reattaches to the same live container after startup and failure writes were rejected", async () => {
    // Inject a write fault in this disposable database without filling the host filesystem.
    const fixture = new DatabaseSync(orbitPaths({ ORBIT_HOME: home }).db);
    let id: string;
    let containerId: string;
    try {
      fixture.exec(`CREATE TRIGGER reject_start BEFORE UPDATE ON runs
        WHEN NEW.state IN ('running','failed')
        BEGIN SELECT RAISE(ABORT, 'startup write blocked'); END`);
      ({ id } = await client.submit({
        image,
        network: false,
        resources: { cpus: 1, memGB: 1, gpus: 0 },
        timeoutMin: 2,
        command: ["sh", "-c", 'echo once >> "$ORBIT_OUTPUT/created"; exec sleep 90'],
      }));
      // A failed assertion must not leave this sleeper holding the next test's only Docker slot.
      onTestFailed(async () => finishRun(await client.get(id)), 40_000);
      await expect
        .poll(async () => (await client.logs(id, 0)).text, { timeout: 30_000 })
        .toContain("startup write blocked");
      const live = await docker.inspectContainer(containerName(id));
      if (!live) throw new Error("missing live container");
      expect(live.running).toBe(true);
      containerId = live.id;
      expect(await client.get(id)).toMatchObject({
        state: "starting",
        lease: { state: "active" },
        containerId,
      });
    } finally {
      fixture.exec("DROP TRIGGER IF EXISTS reject_start");
      fixture.close();
    }
    const recovered = await until(id, (run) => run.state === "running");
    expect(recovered.containerId).toBe(containerId);
    await client.cancel(id);
    const ended = await until(id, (run) => isTerminal(run.state) && run.cleanup === "done");
    expect(ended).toMatchObject({ state: "cancelled", lease: { state: "released" } });
    expect(await docker.inspectContainer(containerName(id))).toBeNull();
    expect(readFileSync(join(daemon.runs.dirs(id).output, "created"), "utf8")).toBe("once\n");
    expect(daemon.runs.events(id).filter((e) => e.kind === "container_start")).toHaveLength(1);
  }, 90_000);

  it("waits for manual placement before leasing and executing once on the selected node", async () => {
    const input = {
      requestId: randomUUID(),
      spec: {
        name: "Manual placement check",
        manual: true,
        image,
        network: false,
        resources: { cpus: 1, memGB: 1, gpus: 0 },
        timeoutMin: 1,
        command: [
          "sh",
          "-ec",
          `echo placed >> "$ORBIT_OUTPUT/placed"
echo '{"step":0,"placed":1}' >> "$ORBIT_METRICS"`,
        ],
      },
    };
    const held = await client.submit(input);
    await daemon.runs.tick();
    const target = { mode: "target" as const, node: daemon.runs.nodeName };
    expect((await client.previewPlacement(held.id, target)).status).toBe("ready");
    expect(existsSync(daemon.runs.dirs(held.id).orbit)).toBe(false);
    expect(await client.get(held.id)).toMatchObject({
      placement: { mode: "manual" },
      state: "queued",
      lease: null,
      containerId: null,
    });
    const dirs = daemon.runs.dirs(held.id);
    expect(statSync(dirs.log).mode & 0o777).toBe(0o600);
    const original = join(home, "held-log");
    const replacement = join(home, "other-log");
    renameSync(dirs.log, original);
    writeFileSync(dirs.log, "unrelated", { mode: 0o600 });
    await client.place(held.id, target);
    const blocked = await until(held.id, (r) => r.reason?.includes("Run output") === true);
    expect(blocked).toMatchObject({ state: "queued", lease: null, containerId: null });
    expect(existsSync(dirs.orbit)).toBe(false);
    renameSync(dirs.log, replacement);
    renameSync(original, dirs.log);
    const done = await until(held.id, (r) => isTerminal(r.state) && r.cleanup === "done");
    expect(readFileSync(replacement, "utf8")).toBe("unrelated");
    expect(existsSync(join(dirs.root, "phase-state"))).toBe(false);
    expect(done).toMatchObject({
      state: "succeeded",
      lease: { state: "released", node: target.node },
      placement: target,
    });
    expect((await client.submit(input)).id).toBe(held.id);
    expect((await client.events(held.id)).filter((e) => e.kind === "leased")).toHaveLength(1);
    expect(readFileSync(join(daemon.runs.dirs(held.id).output, "placed"), "utf8")).toBe("placed\n");
    expect((await client.metrics(held.id)).summary.placed).toBe(1);
  }, 60_000);

  it("keeps the last filtered log across a restart until credentials can be read again", async () => {
    const marker = randomUUID();
    const profile = await client.authPut({
      name: "redaction-test",
      harness: "codex",
      kind: "api-key",
      secret: marker,
    });
    const auth = orbitPaths({ ORBIT_HOME: home }).auth;
    const saved = readFileSync(auth);
    const { id } = await client.submit({
      image,
      network: false,
      timeoutMin: 2,
      resources: { cpus: 1, memGB: 0.5, gpus: 0 },
      command: [
        "python",
        "-u",
        "-c",
        `
import os, time
from pathlib import Path
root = Path(os.environ['ORBIT_OUTPUT'])
for part in ['before', 'during']:
    path = root / part
    while not path.exists():
        time.sleep(0.05)
    print(part, path.read_text(), '.' * 128)
    path.unlink()
    (root / (part + '.done')).touch()
time.sleep(90)
`,
      ],
    });
    const dirs = daemon.runs.dirs(id);
    const log = () => readFileSync(dirs.log, "utf8");
    const send = async (part: string) => {
      writeFileSync(join(dirs.output, part), marker);
      await expect
        .poll(() => existsSync(join(dirs.output, `${part}.done`)), { timeout: 10_000 })
        .toBe(true);
    };
    try {
      const live = await until(id, (r) => r.state === "running");
      await send("before");
      await expect.poll(log, { timeout: 10_000 }).toContain("before [redacted]");
      await daemon.stop();
      const original = log();
      expect(original).not.toContain(marker);
      writeFileSync(auth, "{");
      await restart();
      await send("during");
      expect(log()).toBe(original);
      expect((await client.logs(id, 0)).text).toBe(original);
      expect((await client.get(id)).containerId).toBe(live.containerId);
      await client.cancel(id);
      expect((await client.get(id)).lease?.state).toBe("active");
      writeFileSync(auth, saved);
      const ended = await until(id, (r) => isTerminal(r.state) && r.cleanup === "done");
      expect(ended).toMatchObject({ state: "cancelled", lease: { state: "released" } });
      expect(log()).not.toContain(marker);
      expect(log().match(/before \[redacted\]/g)).toHaveLength(1);
      expect(log().match(/during \[redacted\]/g)).toHaveLength(1);
      expect((await client.logs(id, 0)).text).toBe(log());
    } finally {
      writeFileSync(auth, saved);
      if ((await client.get(id)).cleanup === "done") await client.authRemove(profile.name);
    }
  }, 90_000);

  it("keeps one candidate input after storage recovery and removes it after verification", async () => {
    const path = mkdtempSync(join(home, "candidate-benchmark-"));
    const adapter = join(path, "adapter.cjs");
    const source = mkdtempSync(join(home, "candidate-source-"));
    const benchmark = "candidate-storage";
    writeFileSync(
      join(source, "solve.py"),
      `import json, os, pathlib
task = json.load(open(os.environ["ORBIT_CANDIDATE_TASK"]))
answer = task["input"]["questions"][0]["prompt"]
(pathlib.Path(os.environ["ORBIT_OUTPUT"]) / "answer").write_text(answer)
`,
    );
    writeFileSync(
      adapter,
      `#!${process.execPath}
const fs = require("node:fs");
const req = JSON.parse(fs.readFileSync(0, "utf8"));
const run = {image: ${JSON.stringify(image)}, network: false, resources: {cpus: 1, memGB: 1, gpus: 0}};
if (req.op === "tasks") console.log(JSON.stringify({
  tasks: [{id: "one", supported: true, title: null, reason: null}],
  capabilities: {methods: ["external"], conditions: {}, scoreKind: "binary", rescore: "score", candidateProtocol: "orbit.candidate/1"}
}));
else if (req.op === "solve") console.log(JSON.stringify({spec: {
  ...run, agentTask: {instruction: "Copy", input: {kind: "text", questions: [{id: "one", prompt: "ready"}]}}
}}));
else if (req.op === "verify") console.log(JSON.stringify({spec: {
  ...run, mounts: [{source: req.solve.output, target: "/answer", mode: "ro"}],
  command: ["sh", "-c", 'test ! -e /orbit-candidate && test "$(cat /answer/answer)" = ready && echo 1 > "$ORBIT_OUTPUT/score"']
}}));
else if (req.op === "score") console.log(JSON.stringify({
  score: Number(fs.readFileSync(req.verify.output + "/score", "utf8")), maxScore: 1
}));
`,
      { mode: 0o700 },
    );
    await client.benchmarkPut({ name: benchmark, adapter, path });
    // The page limit belongs to the daemon connection. Only this private fixture uses it.
    const db = (daemon.runs as unknown as { store: Store }).store.db;
    const limit = Number(db.prepare("PRAGMA max_page_count").get()?.max_page_count);
    const current = Number(db.prepare("PRAGMA page_count").get()?.page_count);
    let attempts = 0;
    db.function("observe_candidate", () => ++attempts);
    db.exec(`CREATE TABLE candidate_probe (data BLOB);
      CREATE TEMP TRIGGER candidate_pressure BEFORE INSERT ON runs
      WHEN json_extract(NEW.doc, '$.spec.tags.bench') = 'candidate-storage'
      BEGIN SELECT observe_candidate(); INSERT INTO candidate_probe VALUES (zeroblob(8000000)); END;
      PRAGMA max_page_count = ${current + 128}`);
    let jobId: string;
    let staging: string;
    try {
      const candidate = {
        source,
        digest: inspectCandidate(source),
        command: ["python3", "/orbit-candidate/solve.py"],
      };
      const job = await client.benchSubmit({
        benchmark,
        tasks: ["one"],
        methods: [{ name: "copy", agent: "external", candidate }],
      });
      jobId = job.id;
      const trial = (await client.benchJob(jobId)).trials[0];
      if (!trial) throw new Error("missing candidate trial");
      staging = join(orbitPaths({ ORBIT_HOME: home }).bench, jobId, trial.id);
      await expect.poll(() => attempts, { timeout: 20_000 }).toBeGreaterThanOrEqual(2);
      expect(readdirSync(staging)).toEqual([]);
      expect((await client.benchJob(jobId)).trials[0]?.state).toBe("pending");
    } finally {
      db.exec(
        `PRAGMA max_page_count = ${limit}; DROP TRIGGER candidate_pressure; DROP TABLE candidate_probe`,
      );
    }
    await expect
      .poll(async () => (await client.benchJob(jobId)).job.state, { timeout: 45_000 })
      .toBe("done");
    await expect
      .poll(async () => (await client.benchJob(jobId)).trials[0]?.outcome?.cleanup, {
        timeout: 25_000,
      })
      .toBe("done");
    const final = await client.benchJob(jobId);
    expect(final.trials[0]?.outcome).toMatchObject({
      evaluation: "valid",
      score: 1,
      cleanup: "done",
    });
    const members = (await client.list({ limit: 100 })).filter(
      (run) => run.spec.tags.job === jobId,
    );
    expect(members).toHaveLength(2);
    expect(
      members.every((run) => run.state === "succeeded" && run.lease?.state === "released"),
    ).toBe(true);
    expect(existsSync(staging)).toBe(false);
    expect(existsSync(join(source, "solve.py"))).toBe(true);
  }, 90_000);

  it("cancels an entire Job without ever leasing its queued siblings", async () => {
    const paths = orbitPaths({ ORBIT_HOME: home });
    const path = mkdtempSync(join(home, "manifest-"));
    const tasks = ["one", "two", "three"];
    writeFileSync(
      join(path, "orbit-bench.yaml"),
      JSON.stringify({
        version: 1,
        image,
        tasks: { list: tasks.map((id) => ({ id })) },
        methods: {
          oracle: {
            command: ["sleep", "90"],
            resources: { cpus: 1, memGB: 1, gpus: 0 },
            network: false,
            timeoutMin: 2,
          },
        },
        result: { file: "result.json", score: { path: "pass" } },
      }),
    );
    updateConfig(paths, (config) => {
      config.maxConcurrentDockerRuns = 1;
    });
    try {
      await client.benchmarkPut({ name: "cancel-siblings", adapter: "manifest", path });
      const job = await client.benchSubmit({
        benchmark: "cancel-siblings",
        tasks,
        methods: [{ name: "oracle", agent: "oracle" }],
      });
      const members = async () =>
        (await client.list({ limit: 100 })).filter((r) => r.spec.tags.job === job.id);
      await expect
        .poll(async () => (await members()).map((run) => run.state).sort(), {
          timeout: 40_000,
          interval: 200,
        })
        .toEqual(["queued", "queued", "running"]);
      const live = (await members()).find((r) => r.state === "running");
      if (!live?.containerId) throw new Error("missing live container");
      expect((await client.benchCancel(job.id)).state).toBe("cancelled");
      await expect
        .poll(async () => (await members()).filter((r) => r.cleanup === "done").length, {
          timeout: 30_000,
          interval: 200,
        })
        .toBe(3);
      const final = await members();
      expect(final).toHaveLength(3);
      for (const run of final) {
        expect(run.state).toBe("cancelled");
        if (run.id === live.id) expect(run.lease?.state).toBe("released");
        else expect(run).toMatchObject({ lease: null, startedAt: null, containerId: null });
      }
      expect(await docker.inspectContainer(live.containerId)).toBeNull();
      await expect
        .poll(async () => (await client.benchJob(job.id)).trials.map((t) => t.outcome?.cleanup))
        .toEqual(["done", "done", "done"]);
    } finally {
      updateConfig(paths, (config) => {
        delete config.maxConcurrentDockerRuns;
      });
    }
  }, 90_000);

  it("retires live and queued Warm runs on upgrade while preserving ordinary execution", async () => {
    const spec = {
      image,
      network: false,
      command: ["sh", "-c", "sleep 120"],
      resources: { cpus: 1, memGB: 1, gpus: 0 },
    };
    const legacy = await client.submit(spec);
    const ordinary = await client.submit(spec);
    const live = await until(legacy.id, (r) => r.state === "running");
    await until(ordinary.id, (r) => r.state === "running");
    await daemon.stop();
    const store = new Store(orbitPaths({ ORBIT_HOME: home }).db);
    const warm = { startupMs: 1, readyAt: live.startedAt, closing: false, steps: [] };
    const saved = store.getRun(live.id);
    if (!saved) throw new Error("missing private test Run");
    const oldSpec = {
      ...saved.spec,
      timeoutMin: 10,
      warm: { idleTimeoutMin: 10, initialStepTimeoutMin: 10, maxSteps: 64 },
    };
    const queued = Run.parse({
      ...saved,
      id: `queued-${randomUUID()}`,
      spec: oldSpec,
      warm,
      state: "queued",
      containerId: null,
      lease: null,
      startedAt: null,
    });
    store.putRun({ ...saved, spec: oldSpec, warm });
    store.putRun(queued);
    store.db.exec(
      "DROP TABLE storage_root; DROP INDEX runs_pending_cleanup; PRAGMA user_version = 16",
    );
    store.close();
    await restart();
    const ended = await until(live.id, (r) => isTerminal(r.state) && r.cleanup === "done");
    expect(ended).toMatchObject({
      state: "cancelled",
      lease: { state: "released" },
      warm,
      spec: { warm: oldSpec.warm },
    });
    expect(await docker.inspectContainer(live.containerId as string)).toBeNull();
    const neverStarted = await until(queued.id, (r) => isTerminal(r.state) && r.cleanup === "done");
    expect(neverStarted).toMatchObject({
      state: "cancelled",
      containerId: null,
      lease: null,
      warm,
    });
    expect((await client.get(ordinary.id)).state).toBe("running");
    await client.cancel(ordinary.id);
    await until(ordinary.id, (r) => isTerminal(r.state) && r.cleanup === "done");
  }, 90_000);
});
