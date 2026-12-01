// Production process attribution and capacity calculation; explicit /proc and Docker command fixtures.
import { readFile } from "node:fs/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { formatLedger } from "../src/cli/format.ts";
import { Lease, NodeResources, ResourceRequest } from "../src/contracts/index.ts";
import { exec } from "../src/lib/exec.ts";
import { allocate } from "../src/resources/allocate.ts";
import { gpuCapacity } from "../src/resources/gpu-capacity.ts";
import { classifyGpus, parseGpuCsv } from "../src/resources/probe.ts";

vi.mock("node:fs/promises", async (original) => ({
  ...(await original<typeof import("node:fs/promises")>()),
  readFile: vi.fn(),
}));
vi.mock("../src/lib/exec.ts", () => ({ exec: vi.fn() }));

afterEach(() => vi.restoreAllMocks());

const files = new Map<string, string>();
let containers: { id: string; name: string; run: string; parent: string }[];
let dockerCode: number;
let now: number;

beforeEach(() => {
  vi.resetModules();
  vi.restoreAllMocks();
  now = 10_000;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  files.clear();
  files.set("/etc/passwd", "fixture:x:1000:1000::/tmp:/bin/sh\n");
  files.set("/proc/stat", "btime 1700000000\n");
  containers = [];
  dockerCode = 0;
  vi.mocked(readFile).mockImplementation(async (path) => {
    const value = files.get(String(path));
    if (value === undefined) throw new Error("unreadable fixture");
    return value;
  });
  vi.mocked(exec).mockImplementation(async (file, args = []) => {
    if (file === "getconf") return { code: 0, stdout: "100\n", stderr: "" };
    if (file !== "docker" || args[0] !== "ps") throw new Error("unexpected fixture command");
    const format = args[args.indexOf("--format") + 1] ?? "";
    const parent = format.includes('"orbit.parent"');
    return {
      code: dockerCode,
      stderr: dockerCode ? "fixture Docker unavailable" : "",
      stdout: dockerCode
        ? ""
        : containers
            .map((c) => [c.id, c.name, c.run, ...(parent ? [c.parent] : [])].join("\t"))
            .join("\n"),
    };
  });
});

function processFixture(pid: number, id: string | null, cgroup = "v2") {
  const fields = Array(25).fill("0");
  fields[0] = "S";
  fields[19] = "100";
  for (const [name, value] of Object.entries({
    status: "Uid:\t1000\t1000\t1000\t1000\n",
    stat: `${pid} (python) ${fields.join(" ")}`,
    comm: "python\n",
    cmdline: "python\0policy.py\0--token\0fixture-secret\0",
    cgroup: id
      ? cgroup === "v2"
        ? `0::/system.slice/docker-${id}.scope\n`
        : `12:memory:/docker/${id}\n`
      : "0::/user.slice\n",
  }))
    files.set(`/proc/${pid}/${name}`, value);
}

it("attributes a GPU service's parent label and avoids charging its memory twice", async () => {
  const id = "a".repeat(64);
  containers.push({ id, name: "orbit-fixture-policy", run: "", parent: "service-run" });
  processFixture(11, id);
  const { describeProcesses } = await import("../src/resources/gpu-procs.ts");
  const apps = [{ uuid: "GPU-fixture", pid: 11, memMiB: 6144 }];
  const descriptions = await describeProcesses(apps);
  expect(descriptions.get(11)).toMatchObject({
    runId: "service-run",
    container: "orbit-fixture-policy",
  });
  expect(JSON.stringify([...descriptions])).not.toContain("fixture-secret");
  const [gpu] = classifyGpus(
    parseGpuCsv("0, GPU-fixture, Synthetic, 24576, 8192, 0"),
    apps,
    descriptions,
  );
  if (!gpu) throw new Error("missing fixture GPU");
  const held = Lease.parse({
    id: "held",
    runId: "service-run",
    node: "fixture",
    gpuIds: [gpu.uuid],
    roles: [{ role: "policy", gpuIds: [gpu.uuid], gpuReservationGB: 6, cpus: 1, memGB: 1 }],
    cpus: 2,
    memGB: 2,
    state: "active",
    createdAt: new Date(now).toISOString(),
    releasedAt: null,
  });
  expect(gpuCapacity(gpu, [held])).toMatchObject({
    externalMiB: 2048,
    reservedMiB: 6144,
    shared: [{ usedMiB: 6144 }],
  });
  const resources = NodeResources.parse({
    node: "fixture",
    probedAt: new Date(now).toISOString(),
    gpus: [gpu],
    gpuError: null,
    cpu: { count: 16, busy: 0, load1: 0 },
    memory: { totalGB: 64, availableGB: 60 },
    disk: { path: "/tmp", totalGB: 100, freeGB: 90 },
  });
  expect(formatLedger({ resources, leases: [held], queued: [], nodes: [] })).toContain(
    "run service-run (orbit-fixture-policy)",
  );
  expect(
    allocate(
      ResourceRequest.parse({ gpus: 1, gpuReservationGB: 12, cpus: 1, memGB: 1 }),
      resources,
      [held],
    ).ok,
  ).toBe(true);
});

it("keeps main-label precedence and unknown owners across container and process kinds", async () => {
  for (const [i, labels] of [
    { run: "main-run", parent: "parent-run" },
    { run: "", parent: "benchmark-run" },
    { run: "", parent: "" },
  ].entries()) {
    const id = String(i + 1).repeat(64);
    containers.push({ id, name: `fixture-${i}`, ...labels });
    processFixture(i + 20, id, i === 1 ? "v1" : "v2");
  }
  processFixture(23, "f".repeat(64));
  processFixture(24, null);
  const { describeProcesses } = await import("../src/resources/gpu-procs.ts");
  const descriptions = await describeProcesses(
    [20, 21, 22, 23, 24, 25].map((pid) => ({ uuid: "GPU-fixture", pid, memMiB: 16 })),
  );
  expect([...descriptions.values()].map((p) => p.runId)).toEqual([
    "main-run",
    "benchmark-run",
    null,
    null,
    null,
    null,
  ]);
});

it("refreshes parent ownership after the existing cache window and stays unknown on Docker failure", async () => {
  const id = "b".repeat(64);
  processFixture(30, id);
  const { describeProcesses } = await import("../src/resources/gpu-procs.ts");
  const apps = [{ uuid: "GPU-fixture", pid: 30, memMiB: 16 }];
  expect((await describeProcesses(apps)).get(30)?.runId).toBeNull();
  containers.push({ id, name: "new-service", run: "", parent: "new-run" });
  now += 5001;
  expect((await describeProcesses(apps)).get(30)?.runId).toBe("new-run");
  dockerCode = 1;
  now += 5001;
  expect((await describeProcesses(apps)).get(30)?.runId).toBeNull();
});
