import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { SshConnection } from "../src/cluster/connection.ts";
import { NodeRegistry } from "../src/cluster/registry.ts";
import * as telemetry from "../src/cluster/ssh.ts";
import * as tunnel from "../src/cluster/tunnel.ts";
import { NodeInfo } from "../src/contracts/index.ts";
import { CpuMeter } from "../src/resources/probe.ts";

const sample = `Remote banner
ORBIT_RESOURCE_1
test-host
x86_64
8
0.5
cpu 100 0 30 700 0 0 0 0
MemTotal: 8388608 kB
MemAvailable: 4194304 kB
10485760 8388608
ORBIT_GPU
0, GPU-0, L40S, 49152, 2048, 30
ORBIT_APPS
GPU-0, 125, 1536
ORBIT_PROCESSES
125 test python
ORBIT_DOCKER
{"nvidia":{}}
ORBIT_END
`;

afterEach(() => vi.restoreAllMocks());
it("shares the Linux and NVIDIA parsers and withholds missing measurements", () => {
  const report = telemetry.parseObservation("host", sample, new CpuMeter());
  const { resources } = NodeInfo.parse(report.info);
  expect(resources).toMatchObject({
    node: "host",
    memory: { totalGB: 8, availableGB: 4 },
    disk: { totalGB: 10, freeGB: 8 },
    cpu: { count: 8, load1: 0.5 },
    gpus: [
      {
        uuid: "GPU-0",
        available: false,
        externalMemMiB: 2048,
        processes: [{ pid: 125, command: "python", user: "test" }],
      },
    ],
  });
  expect(report.docker && report.gpuRuntime).toBe(true);
  const bad = telemetry.parseObservation("host", sample.replace("2048", "N/A"), new CpuMeter());
  expect(bad.info.resources.gpus[0]?.memoryReliable).toBe(false);
  expect(() =>
    telemetry.parseObservation("host", sample.split("ORBIT_APPS")[0] ?? "", new CpuMeter()),
  ).toThrow(/Incomplete/);
});
it("uses noninteractive SSH and never returns connection diagnostics containing private addresses", () => {
  expect(telemetry.sshArgs("train-node")).toEqual(
    expect.arrayContaining([
      "-T",
      "BatchMode=yes",
      "StrictHostKeyChecking=yes",
      "ForwardAgent=no",
      "--",
      "train-node",
    ]),
  );
  expect(() => telemetry.sshArgs("-oProxyCommand=invalid")).toThrow();
  expect(telemetry.sshFailure("user@example.invalid: Permission denied").message).not.toContain(
    "user@",
  );
});
it("does not install, start or contact a worker on an observe-only or Dockerless server", async () => {
  const report = telemetry.parseObservation("host", sample, new CpuMeter());
  const probe = vi.spyOn(telemetry, "observe").mockResolvedValue(report);
  const open = vi.spyOn(tunnel, "openWorker").mockRejectedValue(new Error("test failure"));
  const link = new SshConnection("host");
  expect(await link.read(true)).toMatchObject({ mode: "observe", error: null });
  await expect(link.read(false, "changed")).rejects.toThrow(/identity changed/);
  probe.mockResolvedValueOnce({ ...report, docker: false });
  expect(await link.read(false)).toMatchObject({
    mode: "observe",
    error: expect.stringMatching(/Docker/),
  });
  expect(open).not.toHaveBeenCalled();
  expect(await link.read(false)).toMatchObject({ mode: "observe", error: "test failure" });
  expect(link.client).toBeUndefined();
  await link.read(false);
  expect(open).toHaveBeenCalledTimes(1);
});
it("keeps legacy entries inert and replaces the matching registration without saving a session", () => {
  const tmp = mkdtempSync(join(tmpdir(), "orbit-ssh-"));
  try {
    const f = join(tmp, "nodes.json");
    writeFileSync(
      f,
      JSON.stringify({
        nodes: [
          { name: "node", addedAt: "old", url: "http://example.invalid", token: "synthetic" },
        ],
      }),
    );
    const registry = new NodeRegistry(f);
    expect(registry.get("node")?.host).toBeUndefined();
    registry.put({ host: "node", name: "node", machine: "machine", observeOnly: true });
    expect(registry.list()).toEqual([
      { name: "node", host: "node", machine: "machine", addedAt: "old", observeOnly: true },
    ]);
    expect(readFileSync(f, "utf8")).not.toContain("token");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
