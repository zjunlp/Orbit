// Opt-in real Docker development checks; only this private daemon's labelled resources are used.
import { execFileSync } from "node:child_process";
import {
  type DisposableTempDir,
  existsSync,
  mkdtempDisposableSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { solveVerdict } from "../src/bench/classify.ts";
import { OrbitClient } from "../src/client/index.ts";
import { type OrbitPaths, orbitPaths } from "../src/config/paths.ts";
import { type StartedDaemon, startDaemon } from "../src/daemon/server.ts";
import * as docker from "../src/executor/docker.ts";
import { LABEL_PARENT } from "../src/executor/layout.ts";

let home: DisposableTempDir;
let paths: OrbitPaths;
const image = process.env.ORBIT_PHASE_IMAGE ?? "alpine:latest";
let daemon: StartedDaemon;
let client: OrbitClient;
const start = async () => {
  daemon = await startDaemon(paths, { port: 0, tickMs: 100 });
  client = new OrbitClient({ url: daemon.url, token: daemon.token, pid: process.pid });
};
const finish = async (id: string) => {
  let run = await client.get(id);
  while (
    !["succeeded", "failed", "cancelled", "lost"].includes(run.state) ||
    run.cleanup === "pending"
  )
    run = await client.wait(id, 10);
  return run;
};
const output = (id: string, file: string) => join(paths.runs, id, "orbit", "output", file);
const base = { image, root: true, network: false, resources: { gpus: 0, cpus: 1, memGB: 0.25 } };

describe.runIf(process.env.ORBIT_E2E === "1")("real durable ending phases", () => {
  beforeAll(() => {
    home = mkdtempDisposableSync(join(tmpdir(), "orbit-phases-real-"));
    paths = orbitPaths({ ORBIT_HOME: home.path });
    return start();
  });
  afterAll(async () => {
    if (client)
      for (const run of await client.list({ limit: 1000 })) {
        if (!["succeeded", "failed", "cancelled", "lost"].includes(run.state)) {
          await client.cancel(run.id);
          await finish(run.id);
        }
      }
    await daemon?.stop();
    home?.remove();
  });

  it("runs the ownership hook once when Docker times out reading its initial status", async () => {
    const read = docker.execRead;
    const probe = vi
      .spyOn(docker, "execRead")
      .mockImplementationOnce((id, argv, limit) =>
        read(id, ["sh", "-c", `sleep 12; ${argv[2]}`], limit),
      );
    try {
      const uid = process.getuid?.();
      const gid = process.getgid?.();
      const run = await client.submit({
        ...base,
        command: [
          "sh",
          "-c",
          `mkdir -p /orbit/agent && chown ${uid}:${gid} /orbit/agent && umask 077 && echo trace > /orbit/agent/trace`,
        ],
        hooks: [
          {
            command: `chown -hR ${uid}:${gid} /orbit/agent && echo done >> "$ORBIT_OUTPUT/count"`,
            timeoutSec: 20,
          },
        ],
      });
      const done = await finish(run.id);
      expect(done.phases.find((p) => p.name === "finalize")).toMatchObject({ state: "done" });
      expect(done).toMatchObject({ cleanup: "done", lease: { state: "released" } });
      expect(readFileSync(output(run.id, "count"), "utf8")).toBe("done\n");
      expect(statSync(join(paths.runs, run.id, "orbit/agent/trace"))).toMatchObject({ uid, gid });
      expect(
        (await client.events(run.id)).some((e) =>
          e.message.includes("hook-0 initial status read 1:"),
        ),
      ).toBe(true);
      expect(probe).toHaveBeenCalled();
      await expect(probe.mock.results[0]?.value).resolves.toMatchObject({ code: 124, stdout: "" });
    } finally {
      probe.mockRestore();
    }
  }, 60000);

  it("reattaches during a non-idempotent finalize and keeps its evidence exactly once", async () => {
    const run = await client.submit({
      ...base,
      command: ["true"],
      services: [
        {
          name: "sim",
          image,
          command: ["sleep", "3600"],
          cpus: 0.25,
          memGB: 0.1,
          collect: ["/tmp/verdict"],
        },
      ],
      hooks: [
        { command: 'echo finalize >> "$ORBIT_OUTPUT/count"', timeoutSec: 5 },
        { service: "sim", command: "sleep 4; echo verdict > /tmp/verdict", timeoutSec: 15 },
      ],
    });
    await expect
      .poll(() => existsSync(join(paths.runs, run.id, "orbit/phases/services/sim/hook-1/pid")), {
        timeout: 20000,
      })
      .toBe(true);
    await daemon.stop();
    await start();
    const done = await finish(run.id);
    expect(done).toMatchObject({
      state: "succeeded",
      cleanup: "done",
      lease: { state: "released" },
    });
    expect(readFileSync(output(run.id, "count"), "utf8")).toBe("finalize\n");
    expect(existsSync(join(paths.runs, run.id, "phase-state", "hook-0.result.json"))).toBe(true);
    expect(readFileSync(output(run.id, "services/sim/tmp/verdict"), "utf8")).toBe("verdict\n");
    expect(done.phases.find((p) => p.name === "finalize")).toMatchObject({
      state: "done",
      attempts: 1,
    });
    expect(
      await docker.inspectContainer(run.containerId ?? (done.containerId as string)),
    ).toBeNull();
  }, 60000);

  it("cancels the Agent but still finalizes and collects while skipping render", async () => {
    const run = await client.submit({
      ...base,
      command: ["sh", "-c", 'touch "$ORBIT_OUTPUT/started"; sleep 60'],
      after: {
        command: ["sh", "-c", "echo verdict > /tmp/verdict"],
        timeoutMin: 1,
        collect: ["/tmp/verdict"],
        render: { command: ["sh", "-c", 'touch "$ORBIT_OUTPUT/rendered"'], timeoutMin: 1 },
      },
    });
    await expect.poll(() => existsSync(output(run.id, "started")), { timeout: 20000 }).toBe(true);
    await client.cancel(run.id);
    const done = await finish(run.id);
    expect(done.after?.reason).toBeNull();
    expect(done).toMatchObject({
      state: "cancelled",
      cleanup: "done",
      after: { state: "succeeded" },
      lease: { state: "released" },
    });
    expect(done.phases.find((p) => p.name === "render")?.state).toBe("skipped");
    expect(existsSync(join(paths.runs, run.id, "phase-state", "solve-collected"))).toBe(true);
    expect(readFileSync(output(run.id, "after/tmp/verdict"), "utf8")).toBe("verdict\n");
    expect(existsSync(output(run.id, "rendered"))).toBe(false);
  }, 60000);

  it.each([false, true])(
    "bounds Agent installation and leaves the main command its own budget (stall=%s)",
    async (stall) => {
      const name = stall ? "setup-stalls" : "setup-finishes";
      await client.agentPut({
        name,
        install: {
          kind: "install",
          binary: "sh",
          script: stall ? 'echo installing; trap "" TERM; sleep 60' : "echo installing",
        },
        auth: { secretEnv: { "api-key": "FIXTURE_AGENT_KEY" } },
        command: { run: ["sh", "-c", "{instruction}"] },
      });
      await client.authPut({ name, harness: name, kind: "api-key", secret: "fixture" });
      vi.stubEnv("ORBIT_AGENT_SETUP_TIMEOUT_SEC", "3");
      try {
        const run = await client.submit({
          ...base,
          auth: name,
          command: ["sh", "-c", 'sleep 4; echo ran > "$ORBIT_OUTPUT/agent"'],
          services: [{ name: "sim", image, command: ["sleep", "3600"], cpus: 0.25, memGB: 0.1 }],
          hooks: [{ service: "sim", command: "true", timeoutSec: 5 }],
        });
        if (stall) {
          await expect
            .poll(() => existsSync(join(paths.runs, run.id, "orbit/agent/setup.log")), {
              timeout: 20000,
            })
            .toBe(true);
          await daemon.stop();
          await start();
        }
        const done = await finish(run.id);
        expect(done).toMatchObject({
          state: stall ? "failed" : "succeeded",
          cleanup: "done",
          lease: { state: "released" },
        });
        expect(await docker.containersWithLabel(LABEL_PARENT, run.id)).toEqual([]);
        expect(existsSync(output(run.id, "agent"))).toBe(!stall);
        const events = await client.events(run.id);
        const kinds = [
          "image_ready",
          "mounts_ready",
          "network_start",
          "network_ready",
          "agent_prepare",
          "agent_ready",
          "container_start",
          "container_created",
          "container_running",
          stall ? "agent_install_failed" : "agent_installed",
          "command",
        ];
        const times = kinds.map((kind) => {
          const matches = events.filter((e) => e.kind === kind);
          expect(matches, kind).toHaveLength(1);
          return Date.parse(matches[0]?.at ?? "");
        });
        expect(times).toEqual([...times].sort((a, b) => a - b));
        if (stall) {
          expect(done.reason).toContain("Agent install failed (timed out after 3s)");
          expect(solveVerdict(done)).toMatchObject({ verify: false, failure: "agent_install" });
        }
      } finally {
        vi.unstubAllEnvs();
      }
    },
    60000,
  );

  it("times out a finalizer with TERM-resistant children before collecting", async () => {
    const run = await client.submit({
      ...base,
      command: ["true"],
      after: {
        command: ["sh", "-c", '(trap "" TERM; sleep 5; echo late > "$ORBIT_OUTPUT/late") & wait'],
        timeoutMin: 0.01,
      },
    });
    const done = await finish(run.id);
    expect(done.after?.state).toBe("timeout");
    expect(done.phases.find((p) => p.name === "finalize")?.state).toBe("timeout");
    expect(done.cleanup).toBe("done");
    expect(existsSync(output(run.id, "late"))).toBe(false);
    expect(await docker.inspectContainer(done.containerId as string)).toBeNull();
  }, 60000);

  it("records a paused service separately from a successful command and releases its lease", async () => {
    const run = await client.submit({
      ...base,
      command: [
        "sh",
        "-c",
        'touch "$ORBIT_OUTPUT/ready"; until test -f "$ORBIT_OUTPUT/finish"; do sleep 1; done',
      ],
      services: [{ name: "db", image, command: ["sleep", "300"], cpus: 0.25, memGB: 0.1 }],
      dependsOn: ["db"],
    });
    await expect.poll(() => existsSync(output(run.id, "ready")), { timeout: 30_000 }).toBe(true);
    const service = (await client.get(run.id)).services[0]?.containerId;
    if (!service) throw new Error("missing test service");
    expect(await docker.containersWithLabel(LABEL_PARENT, run.id)).toEqual([service]);
    try {
      execFileSync("docker", ["pause", service], { timeout: 10_000 });
      expect(await docker.inspectContainer(service)).toMatchObject({
        running: true,
        status: "paused",
      });
    } finally {
      writeFileSync(output(run.id, "finish"), "");
    }
    const done = await finish(run.id);
    expect(done).toMatchObject({
      state: "succeeded",
      services: [{ failure: "paused", stopState: "done" }],
      cleanup: "done",
      lease: { state: "released" },
    });
    expect(await docker.inspectContainer(service)).toBeNull();
  }, 90_000);

  it("finalizes a service after main exits, then stops dependencies in reverse order and removes volumes", async () => {
    const run = await client.submit({
      ...base,
      command: ["true"],
      volumes: ["evidence"],
      services: [
        {
          name: "sim",
          image,
          command: ["sleep", "3600"],
          cpus: 0.25,
          memGB: 0.1,
          volumes: [{ volume: "evidence", target: "/evidence" }],
          collect: ["/evidence"],
        },
        {
          name: "monitor",
          image,
          command: ["sleep", "3600"],
          dependsOn: ["sim"],
          cpus: 0.25,
          memGB: 0.1,
        },
      ],
      hooks: [{ service: "sim", command: "echo trusted > /evidence/verdict", timeoutSec: 5 }],
    });
    const done = await finish(run.id);
    expect(done).toMatchObject({
      state: "succeeded",
      cleanup: "done",
      lease: { state: "released" },
    });
    expect(readFileSync(output(run.id, "services/sim/evidence/verdict"), "utf8")).toBe("trusted\n");
    const events = await client.events(run.id);
    expect(
      events
        .filter((e) => e.kind === "service" && e.message.endsWith(": stopped"))
        .map((e) => e.message),
    ).toEqual(["monitor: stopped", "sim: stopped"]);
    expect(await docker.containersWithLabel(LABEL_PARENT, run.id)).toEqual([]);
    expect(await docker.networksWithLabel(LABEL_PARENT, run.id)).toEqual([]);
    expect(await docker.volumesWithLabel(LABEL_PARENT, run.id)).toEqual([]);
  }, 60000);
});
