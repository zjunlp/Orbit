// Real Docker. By default inject a local worker. An explicit SSH alias exercises actual
// bootstrap and transfer. Limit advertised primary CPU so only the worker fits the solve.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { OrbitClient } from "../src/client/index.ts";
import { NodeClient } from "../src/cluster/client.ts";
import { orbitPaths } from "../src/config/paths.ts";
import { isTerminal } from "../src/contracts/index.ts";
import { type StartedDaemon, startDaemon } from "../src/daemon/server.ts";
import { imageExists, inspectContainer } from "../src/executor/docker.ts";
import { probeNode } from "../src/resources/probe.ts";

it.runIf(process.env.ORBIT_REMOTE_BENCH_E2E === "1")(
  "solves a manifest on a worker and verifies the received output locally",
  async () => {
    const image = process.env.ORBIT_REMOTE_BENCH_IMAGE ?? "python:3.12-slim";
    expect(await imageExists(image), "prepare the cached image for this offline check").toBe(true);
    const temp = mkdtempSync(join(tmpdir(), "orbit-remote-bench-real-"));
    const paths = (node: string) =>
      orbitPaths({ ORBIT_HOME: join(temp, node), ORBIT_NODE: node, ORBIT_GPUS: "none" });
    const options = {
      self: [process.execPath, fileURLToPath(new URL("../src/bin.ts", import.meta.url))],
      port: 0,
      tickMs: 200,
      heartbeatMs: 500,
      syncMs: 300,
    };
    const sshHost = process.env.ORBIT_REMOTE_BENCH_SSH_HOST;
    const worker = sshHost ? undefined : await startDaemon(paths("worker"), options);
    let primary: StartedDaemon | undefined;
    let cleaned = false;
    try {
      primary = await startDaemon(paths("primary"), {
        ...options,
        link: worker
          ? async () => new NodeClient(worker.url, worker.cluster.workerToken())
          : undefined,
        probe: async () => ({
          ...(await probeNode(temp, { node: "primary", gpus: [] })),
          cpu: { count: 1, busy: 0, load1: 0 },
        }),
      });
      const client = new OrbitClient({ url: primary.url, token: primary.token, pid: process.pid });
      const node = await client.nodeAdd(sshHost || "worker");
      expect(node.mode, node.error ?? undefined).toBe("execute");
      writeFileSync(
        join(temp, "orbit-bench.yaml"),
        JSON.stringify({
          version: 1,
          image,
          tasks: { list: [{ id: "one" }] },
          files: { "result.json": '{"pass":1}' },
          methods: {
            oracle: {
              command: ["sh", "-c", 'cp /orbit-config/result.json "$ORBIT_OUTPUT/result.json"'],
              resources: { cpus: 2, memGB: 1, gpus: 0 },
              network: false,
              timeoutMin: 1,
            },
          },
          result: { file: "result.json", score: { path: "pass" } },
        }),
      );
      await client.benchmarkPut({ name: "fixture", adapter: "manifest", path: temp });
      const job = await client.benchSubmit({
        benchmark: "fixture",
        tasks: ["one"],
        methods: [{ name: "oracle", agent: "oracle" }],
      });
      await expect
        .poll(async () => (await client.benchJob(job.id)).trials[0]?.outcome?.cleanup, {
          timeout: 60_000,
          interval: 300,
        })
        .toBe("done");
      const detail = await client.benchJob(job.id);
      expect(detail.job.state).toBe("done");
      const [trial] = detail.trials;
      expect(trial?.outcome).toMatchObject({ evaluation: "valid", score: 1, cleanup: "done" });
      const solve = await client.get(trial?.solveRunId ?? "");
      const verify = await client.get(trial?.verifyRunId ?? "");
      expect(solve).toMatchObject({
        remote: true,
        node: sshHost || "worker",
        recordSync: "complete",
        remoteOutput: { digest: expect.any(String) },
      });
      expect(verify).toMatchObject({ remote: false, node: "primary" });
      for (const run of [solve, verify]) {
        expect(run.lease?.state).toBe("released");
        expect(run.cleanup).toBe("done");
        if (!run.remote || worker)
          expect(await inspectContainer(run.containerId as string)).toBeNull();
      }
    } finally {
      try {
        for (const daemon of [primary, worker]) {
          if (!daemon) continue;
          for (const run of daemon.runs.storeList({}))
            if (!isTerminal(run.state)) await daemon.runs.cancel(run.id);
          await expect
            .poll(() => daemon.runs.storeList({}).every((r) => r.cleanup === "done"), {
              timeout: 20_000,
            })
            .toBe(true);
        }
        cleaned = true;
      } finally {
        await primary?.stop();
        await worker?.stop();
        if (cleaned) rmSync(temp, { recursive: true, force: true });
      }
    }
  },
  process.env.ORBIT_REMOTE_BENCH_SSH_HOST ? 480_000 : 110_000,
);
