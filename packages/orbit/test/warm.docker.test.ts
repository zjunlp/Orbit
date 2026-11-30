// Opt-in real Docker checks. Only containers created by this isolated Orbit home are touched.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OrbitClient } from "../src/client/index.ts";
import { orbitPaths } from "../src/config/paths.ts";
import { type StartedDaemon, startDaemon } from "../src/daemon/server.ts";
import * as docker from "../src/executor/docker.ts";

const image = process.env.ORBIT_WARM_IMAGE ?? "python:3.12-slim";
let home: string;
let daemon: StartedDaemon;
let client: OrbitClient;
const delay = () => new Promise((resolve) => setTimeout(resolve, 200));
const waitStep = async (id: string, index: number, expected = "succeeded") => {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const current = await client.warm(id);
    const step = current.warm?.steps[index];
    if (step?.state === expected) return current;
    if (["failed", "cancelled", "lost"].includes(current.state) || Date.now() >= deadline)
      throw new Error(
        `step ${index}: ${step?.state}, run ${current.state}: ${current.reason}; ${readFileSync(daemon.runs.dirs(id).log, "utf8")}`,
      );
    await delay();
  }
};
const finish = async (id: string) => {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const run = await client.get(id);
    if (run.cleanup === "done") return run;
    if (Date.now() >= deadline) throw new Error(`cleanup not confirmed: ${run.id} ${run.cleanup}`);
    await delay();
  }
};

describe.runIf(process.env.ORBIT_E2E === "1")("real warm development environment", () => {
  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), "orbit-warm-real-"));
    daemon = await startDaemon(orbitPaths({ ORBIT_HOME: home }), { port: 0, tickMs: 100 });
    client = new OrbitClient({ url: daemon.url, token: daemon.token, pid: process.pid });
  });
  afterAll(async () => {
    if (client)
      for (const run of await client.list({ limit: 100 })) {
        if (["queued", "starting", "running"].includes(run.state)) await client.cancel(run.id);
        await finish(run.id);
      }
    await daemon?.stop();
    if (home) rmSync(home, { recursive: true, force: true });
  });

  it("reuses the same Docker container, resets only the workspace and survives daemon restart without replay", async () => {
    const project = join(home, "project");
    mkdirSync(project);
    writeFileSync(join(project, "seed"), "original\n");
    execFileSync("git", ["init", "-q", project]);
    execFileSync("git", ["-C", project, "add", "."]);
    execFileSync("git", [
      "-C",
      project,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.test",
      "commit",
      "-qm",
      "fixture",
    ]);
    const submitted = await client.submit({
      image,
      project,
      network: false,
      resources: { cpus: 1, memGB: 1 },
      timeoutMin: 5,
      warm: { idleTimeoutMin: 2 },
      command: [
        "sh",
        "-c",
        'echo changed > seed; echo persisted > /tmp/warm-persist; echo first > "$ORBIT_OUTPUT/result"',
      ],
    });
    const first = await waitStep(submitted.id, 0);
    expect(first.warm?.startupMs).toBeGreaterThan(0);
    const container = first.containerId as string;
    const mode = execFileSync(
      "docker",
      ["inspect", "--format", "{{.HostConfig.PidMode}}", container],
      { encoding: "utf8" },
    ).trim();
    expect(mode).toBe("");
    await client.warmStep(first.id, {
      requestId: "reset",
      command: [
        "sh",
        "-c",
        'test "$(cat seed)" = original; test "$(cat /tmp/warm-persist)" = persisted; echo second > "$ORBIT_OUTPUT/result"',
      ],
      resetWorkspace: true,
    });
    const second = await waitStep(first.id, 1);
    expect(second.containerId).toBe(container);
    expect(
      readFileSync(join(daemon.runs.dirs(first.id).output, "warm/0000/output/result"), "utf8"),
    ).toBe("first\n");
    expect(
      readFileSync(join(daemon.runs.dirs(first.id).output, "warm/0001/output/result"), "utf8"),
    ).toBe("second\n");
    const request = {
      requestId: "restart",
      command: ["sh", "-c", "echo once >> executions; sleep 2; echo done"],
    };
    await client.warmStep(first.id, request);
    await expect
      .poll(async () => (await client.warm(first.id)).warm?.steps[2]?.state, { timeout: 10_000 })
      .toBe("running");
    await daemon.stop();
    daemon = await startDaemon(orbitPaths({ ORBIT_HOME: home }), { port: 0, tickMs: 100 });
    client = new OrbitClient({ url: daemon.url, token: daemon.token, pid: process.pid });
    await client.warmStep(first.id, request);
    const third = await waitStep(first.id, 2);
    expect(third.containerId).toBe(container);
    expect(third.warm?.steps).toHaveLength(3);
    expect(readFileSync(join(daemon.runs.dirs(first.id).workspace, "executions"), "utf8")).toBe(
      "once\n",
    );
    await client.closeWarm(first.id);
    expect(await finish(first.id)).toMatchObject({
      state: "succeeded",
      cleanup: "done",
      lease: { state: "released" },
    });
    expect(await docker.inspectContainer(container)).toBeNull();
  }, 90_000);

  it("cancels and times out individual commands while preserving the container and isolating background processes", async () => {
    const submitted = await client.submit({
      image,
      network: false,
      resources: { cpus: 1, memGB: 1 },
      timeoutMin: 5,
      warm: {},
      command: ["true"],
    });
    const first = await waitStep(submitted.id, 0);
    await client.warmStep(first.id, { requestId: "cancel", command: ["sleep", "30"] });
    await expect
      .poll(async () => (await client.warm(first.id)).warm?.steps[1]?.state, { timeout: 10_000 })
      .toBe("running");
    await client.cancelWarmStep(first.id, "cancel");
    await waitStep(first.id, 1, "cancelled");
    await client.warmStep(first.id, {
      requestId: "timeout",
      timeoutMin: 0.02,
      command: ["sleep", "30"],
    });
    await waitStep(first.id, 2, "failed");
    await client.warmStep(first.id, {
      requestId: "background",
      command: ["sh", "-c", "sleep 30 >/dev/null 2>&1 & echo $! > child-pid"],
    });
    await waitStep(first.id, 3);
    await client.warmStep(first.id, {
      requestId: "check-background",
      command: ["sh", "-c", '! kill -0 "$(cat child-pid)" 2>/dev/null'],
    });
    expect((await waitStep(first.id, 4)).containerId).toBe(first.containerId);
    await client.closeWarm(first.id);
    await finish(first.id);
  }, 90_000);

  it("closes an idle environment and releases its lease", async () => {
    const run = await client.submit({
      image,
      network: false,
      resources: { cpus: 1, memGB: 1 },
      timeoutMin: 1,
      warm: { idleTimeoutMin: 0.02 },
      command: ["true"],
    });
    await waitStep(run.id, 0);
    expect(await finish(run.id)).toMatchObject({
      state: "succeeded",
      lease: { state: "released" },
    });
  }, 45_000);

  it("marks an interrupted command uncertain instead of replaying it", async () => {
    const run = await client.submit({
      image,
      network: false,
      resources: { cpus: 1, memGB: 1 },
      timeoutMin: 2,
      warm: {},
      command: ["sh", "-c", 'echo started > "$ORBIT_OUTPUT/started"; sleep 30'],
    });
    let current = run;
    await expect
      .poll(
        async () => {
          current = await client.warm(run.id);
          return (
            Boolean(current.containerId) &&
            existsSync(join(daemon.runs.dirs(run.id).output, "warm/0000/output/started"))
          );
        },
        { timeout: 30_000 },
      )
      .toBe(true);
    execFileSync("docker", ["kill", current.containerId as string]);
    const ended = await finish(run.id);
    expect(ended.warm?.steps[0]?.state).toBe("lost");
    await expect(
      client.warmStep(run.id, { requestId: "new-attempt", command: ["true"] }),
    ).rejects.toThrow("not ready");
  }, 45_000);
  it.runIf(process.env.ORBIT_WARM_CODEX === "1")(
    "runs the installed native Codex CLI twice with a fixture credential and no model calls",
    async () => {
      await client.authPut({
        name: "warm-codex-fixture",
        harness: "codex",
        kind: "api-key",
        secret: "fixture-not-a-real-key",
      });
      const run = await client.submit({
        image,
        auth: "warm-codex-fixture",
        network: false,
        resources: { cpus: 1, memGB: 1 },
        timeoutMin: 2,
        warm: {},
        command: ["codex", "--version"],
      });
      const first = await waitStep(run.id, 0);
      expect((await client.warmLog(run.id, "initial")).text).toContain("codex-cli");
      await client.warmStep(run.id, { requestId: "codex-again", command: ["codex", "--version"] });
      expect((await waitStep(run.id, 1)).containerId).toBe(first.containerId);
      expect((await client.warmLog(run.id, "codex-again")).text).toContain("codex-cli");
      await client.closeWarm(run.id);
      await finish(run.id);
    },
    45_000,
  );
});
