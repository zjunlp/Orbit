// Real Docker/native CLI installation; the adapter checks copied bytes, with no model calls.
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OrbitClient } from "../src/client/index.ts";
import { orbitPaths } from "../src/config/paths.ts";
import { isTerminal, type Run } from "../src/contracts/index.ts";
import { type StartedDaemon, startDaemon } from "../src/daemon/server.ts";
import * as docker from "../src/executor/docker.ts";

const image = process.env.ORBIT_BUNDLE_IMAGE ?? "python:3.12-slim";
const instructions = "Captured instructions for installation validation.\n";

describe.runIf(process.env.ORBIT_BUNDLE_E2E === "1")("real candidate bundle identity", () => {
  let root: string;
  let daemon: StartedDaemon;
  let client: OrbitClient;
  const start = async () => {
    daemon = await startDaemon(orbitPaths({ ORBIT_HOME: join(root, "home") }), {
      port: 0,
      tickMs: 100,
    });
    client = new OrbitClient({ url: daemon.url, token: daemon.token, pid: process.pid });
  };
  const finish = async (id: string): Promise<Run> => {
    const deadline = Date.now() + 45_000;
    for (;;) {
      const run = await client.get(id);
      if (isTerminal(run.state) && run.cleanup === "done") return run;
      if (Date.now() >= deadline)
        throw new Error(`Run ${id} did not finish: ${run.state}, cleanup ${run.cleanup}`);
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  };
  beforeAll(async () => {
    expect(await docker.imageExists(image), "prepare a local image before this check").toBe(true);
    root = mkdtempSync(join(tmpdir(), "orbit-bundle-install-real-"));
    await start();
    await client.authPut({
      name: "installation-fixture",
      harness: "codex",
      kind: "api-key",
      secret: "explicit-fixture-not-a-real-key",
    });
    const adapter = join(root, "adapter.mjs");
    writeFileSync(
      adapter,
      `#!${process.execPath}
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
const request = JSON.parse(readFileSync(0, 'utf8'));
const answer = (value) => console.log(JSON.stringify(value));
const spec = { image: ${JSON.stringify(image)}, network: false, resources: { cpus: 1, memGB: 1, gpus: 0 }, timeoutMin: 1 };
if (request.op === 'tasks') answer({ tasks: [{ id: 'installed-bytes', title: 'Development installation check', supported: true, reason: null, tags: {} }] });
else if (request.op === 'solve') answer({ spec: { ...spec, command: ['sh', '-c', 'set -e; codex --version; cp "$CODEX_HOME/AGENTS.md" "$ORBIT_OUTPUT/instructions.txt"'] } });
else if (request.op === 'verify') answer({ spec: { ...spec, mounts: [{ source: request.solve.output, target: '/evidence', mode: 'ro' }], command: ['python', '-c', ${JSON.stringify(`import os,pathlib\nactual=pathlib.Path('/evidence/instructions.txt').read_text()\nassert actual == ${JSON.stringify(instructions)}\npathlib.Path(os.environ['ORBIT_OUTPUT'],'checked').write_text('matched')`)}] } });
else if (request.op === 'score') answer({ score: readFileSync(join(request.verify.output, 'checked'), 'utf8') === 'matched' ? 1 : 0, maxScore: 1 });
else throw new Error('unsupported operation');
`,
      { mode: 0o700 },
    );
    await client.benchmarkPut(
      { name: "installation-fixture", adapter, path: root },
      { createOnly: true },
    );
  }, 60_000);
  afterAll(async () => {
    try {
      if (client) {
        for (const job of await client.benchJobs())
          if (job.state !== "done" && job.state !== "cancelled") await client.benchCancel(job.id);
        for (const run of await client.list({ limit: 100 })) {
          if (!isTerminal(run.state)) await client.cancel(run.id);
          const ended = await finish(run.id);
          if (ended.lease) expect(ended.lease.state).toBe("released");
        }
      }
    } finally {
      await daemon?.stop();
    }
  }, 90_000);

  it("evaluates exact bytes once per request, recovers after restart and rejects queued source drift", async () => {
    const warm = await client.submit({
      name: "Candidate installation capture",
      image,
      network: false,
      resources: { cpus: 1, memGB: 1, gpus: 0 },
      timeoutMin: 5,
      warm: { idleTimeoutMin: 2 },
      command: [
        "python",
        "-c",
        `import os,pathlib\np=pathlib.Path(os.environ['ORBIT_OUTPUT'],'bundle')\np.mkdir()\n(p/'AGENTS.md').write_text(${JSON.stringify(instructions)})`,
      ],
    });
    await expect
      .poll(async () => (await client.warm(warm.id)).warm?.steps[0]?.state, { timeout: 45_000 })
      .toBe("succeeded");
    const captured = await client.exportWarmBundle(warm.id, "initial", {
      out: join(root, "candidate"),
    });
    await client.closeWarm(warm.id);
    expect((await finish(warm.id)).lease?.state).toBe("released");
    const submission = {
      requestId: randomUUID(),
      benchmark: "installation-fixture",
      methods: [
        {
          name: "candidate",
          agent: "codex",
          auth: "installation-fixture",
          model: "not-called-development-fixture",
          bundle: captured.directory,
        },
      ],
      expectedBundleDigests: { candidate: captured.bundleDigest },
    };
    const beforeJobs = (await client.benchJobs()).length;
    const beforeRuns = (await client.list({ limit: 100 })).length;
    await expect(
      client.benchSubmit({
        ...submission,
        expectedBundleDigests: { candidate: "0".repeat(64) },
      }),
    ).rejects.toThrow(/bundle.*digest/i);
    expect((await client.benchJobs()).length).toBe(beforeJobs);
    expect((await client.list({ limit: 100 })).length).toBe(beforeRuns);
    const [job, duplicate] = await Promise.all([
      client.benchSubmit(submission),
      client.benchSubmit(submission),
    ]);
    expect(duplicate.id).toBe(job.id);
    expect(job.submission?.requestId).toBe(submission.requestId);
    expect((await client.benchSubmission(submission.requestId)).job?.id).toBe(job.id);
    expect((await client.benchJobs()).length).toBe(beforeJobs + 1);
    await expect(client.benchSubmit({ ...submission, seeds: 2 })).rejects.toThrow(
      /already.*different|different.*request|different.*content/i,
    );
    await expect
      .poll(async () => (await client.benchJob(job.id)).job.state, { timeout: 90_000 })
      .toBe("done");
    const checked = await client.benchJob(job.id);
    const trial = checked.trials[0];
    expect(trial?.outcome).toMatchObject({ evaluation: "valid", score: 1 });
    expect(trial?.solveRunId).toBeTruthy();
    expect(trial?.verifyRunId).not.toBe(trial?.solveRunId);
    const solve = await finish(trial?.solveRunId as string);
    const verify = await finish(trial?.verifyRunId as string);
    expect(solve.spec.agentBundleDigest).toBe(captured.bundleDigest);
    expect(solve.lease?.state).toBe("released");
    expect(verify.lease?.state).toBe("released");
    expect(readFileSync(join(daemon.runs.dirs(solve.id).output, "instructions.txt"), "utf8")).toBe(
      instructions,
    );
    expect(readFileSync(daemon.runs.dirs(solve.id).log, "utf8")).toContain("codex-cli");

    // Pause only this disposable daemon's scheduler, then exercise real restart recovery.
    await daemon.runs.stop();
    const queuedSubmission = { ...submission, requestId: randomUUID() };
    const queued = await client.benchSubmit(queuedSubmission);
    await expect
      .poll(async () => (await client.benchJob(queued.id)).trials[0]?.solveRunId, {
        timeout: 15_000,
      })
      .toBeTruthy();
    const queuedId = (await client.benchJob(queued.id)).trials[0]?.solveRunId as string;
    expect((await client.get(queuedId)).state).toBe("queued");
    await daemon.stop();
    chmodSync(join(captured.directory, "AGENTS.md"), 0o600);
    writeFileSync(join(captured.directory, "AGENTS.md"), "Changed while the solve was queued.\n");
    await start();
    expect((await client.benchSubmission(submission.requestId)).job?.id).toBe(job.id);
    expect((await client.benchSubmit(submission)).id).toBe(job.id);
    expect((await client.benchSubmit(queuedSubmission)).id).toBe(queued.id);
    expect((await client.benchJobs()).length).toBe(beforeJobs + 2);
    const rejected = await finish(queuedId);
    expect(rejected.state).toBe("failed");
    expect(rejected.reason).toMatch(/bundle.*digest.*changed/i);
    expect(rejected.containerId).toBeNull();
    expect(rejected.lease?.state).toBe("released");
    expect(existsSync(join(daemon.runs.dirs(queuedId).output, "instructions.txt"))).toBe(false);
    await expect
      .poll(async () => (await client.benchJob(queued.id)).job.state, { timeout: 15_000 })
      .toBe("done");
    expect((await client.benchJob(queued.id)).trials[0]?.outcome?.evaluation).not.toBe("valid");
  }, 180_000);
});
