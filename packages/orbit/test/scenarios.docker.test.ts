import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OrbitClient } from "../src/client/index.ts";
import { orbitPaths } from "../src/config/paths.ts";
import { type StartedDaemon, startDaemon } from "../src/daemon/server.ts";

describe.runIf(process.env.ORBIT_SCENARIO_E2E === "1")("real Docker scenario lifecycle", () => {
  let daemon: StartedDaemon;
  let client: OrbitClient;
  let root: string;

  const start = async () => {
    daemon = await startDaemon(orbitPaths({ ORBIT_HOME: join(root, "home") }), {
      port: 0,
      tickMs: 100,
      self: [process.execPath, fileURLToPath(new URL("../src/bin.ts", import.meta.url))],
    });
    client = new OrbitClient({ url: daemon.url, token: daemon.token, pid: process.pid });
  };

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "orbit-scenario-real-"));
    await start();
    const doctor = await client.doctor();
    expect(
      doctor.checks
        .filter((check) => check.name.toLowerCase().includes("docker"))
        .some((check) => !check.ok),
    ).toBe(false);
  }, 60_000);

  afterAll(async () => {
    if (client) {
      for (const run of await client.list({ limit: 1000 })) {
        if (["queued", "starting", "running"].includes(run.state)) {
          await client.cancel(run.id);
          let current = await client.get(run.id);
          while (current.cleanup === "pending") current = await client.wait(run.id, 10);
        }
      }
    }
    await daemon?.stop();
  }, 60_000);

  it("creates, registers and independently calibrates a new frozen practice benchmark", async () => {
    const preview = await client.scenarioPreview({
      template: {
        kind: "data-processing",
        difficulty: "aggregate",
        tasks: 2,
        rows: 12,
        seed: 19,
        image: process.env.ORBIT_SCENARIO_IMAGE ?? "python:3.12-slim",
      },
    });
    const created = await client.scenarioCreate({
      name: "scenario-real",
      directory: join(root, "source"),
      draft: preview.draft,
      expectedDigest: preview.digest,
    });
    expect(created.image).toMatch(/^sha256:[a-f0-9]{64}$/);
    await client.benchmarkPut(created.definition, { createOnly: true });
    const reopened = await client.scenarioDraft(created.name);
    expect(reopened.digest).toBe(created.digest);
    expect(reopened.draft.tasks).toEqual(preview.draft.tasks);
    const unauthenticated = await fetch(
      `${daemon.url}/api/v1/bench/scenarios/${created.name}/draft`,
    );
    expect(unauthenticated.status).toBe(401);
    const response = await fetch(`${daemon.url}/api/v1/bench/scenarios/${created.name}/draft`, {
      headers: { authorization: `Bearer ${daemon.token}` },
    });
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toMatchObject({ digest: created.digest });
    expect(await client.scenarioLatestCalibration(created.name)).toEqual({
      benchmark: created.name,
      digest: created.digest,
      latest: null,
    });
    const latestUrl = `${daemon.url}/api/v1/bench/scenarios/${created.name}/calibration`;
    expect((await fetch(latestUrl)).status).toBe(401);
    expect(
      (
        await fetch(latestUrl, { headers: { authorization: `Bearer ${daemon.token}` } })
      ).headers.get("cache-control"),
    ).toBe("no-store");
    const originalSource = readFileSync(join(created.directory, "scenario.json"));
    const derived = await client.scenarioPreview({
      draft: {
        ...reopened.draft,
        title: "Derived tasks",
        provenance: {
          ...reopened.draft.provenance,
          kind: "authored",
          parentDigest: created.digest,
        },
      },
    });
    await expect(
      client.scenarioCreate({
        name: "derived",
        directory: created.directory,
        draft: derived.draft,
        expectedDigest: derived.digest,
      }),
    ).rejects.toThrow("already exists");
    expect(readFileSync(join(created.directory, "scenario.json"))).toEqual(originalSource);
    const calibrationInput = { sample: 1, expectedDigest: created.digest, requestId: randomUUID() };
    await expect(
      client.scenarioCalibrate(created.name, {
        ...calibrationInput,
        expectedDigest: "0".repeat(64),
      }),
    ).rejects.toThrow(/version|digest|changed/i);
    expect(await client.benchJobs()).toHaveLength(0);
    expect(await client.list({ limit: 1000 })).toHaveLength(0);
    const [job, duplicate] = await Promise.all([
      client.scenarioCalibrate(created.name, calibrationInput),
      client.scenarioCalibrate(created.name, calibrationInput),
    ]);
    expect(duplicate.id).toBe(job.id);
    expect((await client.benchSubmission(calibrationInput.requestId)).job?.id).toBe(job.id);
    expect(await client.benchJobs()).toHaveLength(1);
    await expect(
      client.scenarioCalibrate(created.name, { ...calibrationInput, sample: 2 }),
    ).rejects.toThrow(/different.*request|different.*content/i);
    expect((await client.scenarioLatestCalibration(created.name)).latest?.job).toBe(job.id);
    await expect
      .poll(async () => (await client.scenarioCalibration(job.id)).phase, {
        timeout: 150_000,
        interval: 500,
      })
      .toBe("done");
    const result = await client.scenarioCalibration(job.id);
    expect((await client.scenarioLatestCalibration(created.name)).latest).toEqual(result);
    const detail = await client.benchJob(job.id);
    expect(
      result,
      JSON.stringify(detail.trials.map((trial) => ({ id: trial.id, outcome: trial.outcome }))),
    ).toMatchObject({ passed: true, phase: "done", digest: created.digest });
    expect(result.checks.find((check) => check.name === "wrong outputs are rejected")?.result).toBe(
      "passed",
    );
    expect(
      result.checks.find((check) => check.name === "all scenario controls independently rescored")
        ?.result,
    ).toBe("passed");
    expect(detail.trials).toHaveLength(6);
    for (const trial of detail.trials) {
      expect(trial.outcome).toMatchObject({
        score: trial.method === "oracle" ? 1 : 0,
        evaluation: "valid",
        cleanup: "done",
      });
      expect(trial.history.length).toBeGreaterThanOrEqual(1);
    }
    const completedRuns = await client.list({ limit: 1000 });
    const replacement = await client.scenarioCreate({
      name: created.name,
      directory: join(root, "replacement"),
      draft: derived.draft,
      expectedDigest: derived.digest,
    });
    expect(replacement.digest).not.toBe(created.digest);
    await client.benchmarkPut(replacement.definition);
    await daemon.stop();
    await start();
    expect((await client.scenarioCalibrate(created.name, calibrationInput)).id).toBe(job.id);
    expect((await client.benchSubmission(calibrationInput.requestId)).job?.id).toBe(job.id);
    expect(await client.scenarioCalibration(job.id)).toMatchObject({
      passed: true,
      digest: created.digest,
    });
    expect(await client.scenarioLatestCalibration(created.name)).toEqual({
      benchmark: created.name,
      digest: replacement.digest,
      latest: null,
    });
    await expect(
      client.scenarioCalibrate(created.name, { ...calibrationInput, requestId: randomUUID() }),
    ).rejects.toThrow(/version|digest|changed/i);
    expect(await client.benchJobs()).toHaveLength(1);
    expect((await client.list({ limit: 1000 })).map((run) => run.id).sort()).toEqual(
      completedRuns.map((run) => run.id).sort(),
    );
    for (const run of await client.list({ limit: 1000 })) {
      expect(run.cleanup).toBe("done");
      expect(run.lease?.state).toBe("released");
    }
  }, 180_000);
});
