// Deterministic capacity/lease checks; synthetic telemetry, no GPUs, Docker or model calls.

import { Command } from "commander";
import { describe, expect, it } from "vitest";
import { applyOverride, taskOverride } from "../src/bench/library/resources.ts";
import { executionBudget } from "../src/bench/summary.ts";
import { formatLedger } from "../src/cli/format.ts";
import { addRunOptions, buildSpec, type RunOpts } from "../src/cli/run.ts";
import {
  BenchJobSpec,
  BenchResources,
  Gpu,
  Lease,
  NodeResources,
  ResourceRequest,
  RunSpec,
  roleRequests,
} from "../src/contracts/index.ts";
import { allocate, allocateRoles, infeasible } from "../src/resources/allocate.ts";
import { gpuCapacity, gpuHeadroomMiB } from "../src/resources/gpu-capacity.ts";
import { parseComputeApps } from "../src/resources/gpu-procs.ts";
import { classifyGpus, parseGpuCsv } from "../src/resources/probe.ts";
import { remoteBlocker } from "../src/runs/placement.ts";

const card = (index = 0, usedGiB = 4, totalGiB = 24) =>
  Gpu.parse({
    index,
    uuid: `GPU-${index}`,
    name: "Synthetic GPU",
    memTotalMiB: totalGiB * 1024,
    memUsedMiB: usedGiB * 1024,
    externalMemMiB: usedGiB * 1024,
    memoryReliable: true,
    available: usedGiB < 1,
    utilPct: 0,
    processes: [],
  });
const node = (cards = [card()]) =>
  NodeResources.parse({
    node: "synthetic",
    probedAt: "2026-12-02T00:00:00.000Z",
    gpuSharingVersion: 1,
    gpus: cards,
    gpuError: null,
    cpu: { count: 32, busy: 0, load1: 0 },
    memory: { totalGB: 128, availableGB: 128 },
    disk: { path: "/tmp", totalGB: 1000, freeGB: 900 },
  });
const request = (extra = {}) =>
  ResourceRequest.parse({ gpus: 1, gpuReservationGB: 8, cpus: 1, memGB: 1, ...extra });
const held = (runId: string, reservation?: number) =>
  Lease.parse({
    id: `lease-${runId}`,
    runId,
    node: "synthetic",
    gpuIds: ["GPU-0"],
    roles: [
      {
        role: "main",
        gpuIds: ["GPU-0"],
        cpus: 1,
        memGB: 1,
        ...(reservation ? { gpuReservationGB: reservation } : {}),
      },
    ],
    cpus: 1,
    memGB: 1,
    state: "active",
    createdAt: "2026-12-02T00:00:00.000Z",
    releasedAt: null,
  });

describe("shared GPU memory scheduling", () => {
  it("checks only active GPU holders for both single requests and whole-role admission", () => {
    const resources = node([card(0, 0)]);
    const holder = held("previous", 4);
    const exclusive = request({ gpuReservationGB: undefined });
    expect(allocateRoles([{ ...exclusive, role: "main" }], resources, [holder]).ok).toBe(false);
    holder.state = "released";
    expect(allocate(exclusive, resources, [holder]).ok).toBe(true);
    expect(allocateRoles([{ ...exclusive, role: "main" }], resources, [holder])).toMatchObject({
      ok: true,
      gpuIds: ["GPU-0"],
    });
  });

  it("applies model constraints to direct requests as well as roles", () => {
    const resources = node([card(0, 4), { ...card(1, 0, 48), name: "NVIDIA L40S" }]);
    const selected = request({ gpuModels: ["L40S"] });
    expect(allocate(selected, resources, [])).toEqual({ ok: true, gpuIds: ["GPU-1"] });
    const absent = request({ gpuModels: ["L4"] });
    expect(infeasible(absent, resources)).toContain("0 matching");
    expect(allocate(absent, resources, [])).toMatchObject({
      ok: false,
      reason: expect.stringContaining("no matching cards"),
    });
  });

  it("reads each process list once across role matching, sorting and waiting diagnostics", () => {
    const resources = node([card(0), card(1), card(2, 0, 48)]);
    let scans = 0;
    for (const gpu of resources.gpus) {
      const processes = gpu.processes;
      Object.defineProperty(gpu, "processes", {
        get: () => {
          scans++;
          return processes;
        },
      });
    }
    const roles = [
      { ...request(), role: "main" },
      { ...request({ gpuIds: ["0"] }), role: "policy" },
    ];
    const leases = [held("owner", 4)];
    expect(allocateRoles(roles, resources, leases)).toMatchObject({
      ok: true,
      gpuIds: ["GPU-1", "GPU-0"],
    });
    expect(scans).toBe(3);
    const card0 = resources.gpus[0];
    if (!card0) throw new Error("missing fixture GPU");
    card0.memUsedMiB = 20 * 1024;
    expect(allocateRoles(roles, resources, leases)).toMatchObject({
      ok: false,
      reason: expect.stringContaining("gpu0: 0.0 GiB schedulable"),
    });
    expect(scans).toBe(6);
  });

  it("credits a Run's observed memory only once while retaining every reservation", () => {
    const gpu = card(0, 10);
    gpu.processes = [1, 2].map((pid) => ({
      pid,
      memMiB: 2 * 1024,
      runId: "owner",
      user: null,
      command: null,
      startedAt: null,
      container: null,
    }));
    const leases = [held("owner", 6), held("owner", 6)];
    expect(gpuCapacity(gpu, leases)).toMatchObject({
      externalMiB: 6 * 1024,
      reservedMiB: 12 * 1024,
      freeMiB: 6 * 1024 - gpuHeadroomMiB(gpu.memTotalMiB),
    });
    expect(allocate(request({ gpuReservationGB: 6 }), node([gpu]), leases).ok).toBe(false);
  });

  it("uses remaining memory on an externally occupied card while ordinary requests stay exclusive", () => {
    const resources = node();
    expect(allocate(request(), resources, [])).toEqual({ ok: true, gpuIds: ["GPU-0"] });
    expect(allocate(request({ gpuReservationGB: undefined }), resources, []).ok).toBe(false);
    expect(allocate(request({ gpuReservationGB: 20 }), resources, []).ok).toBe(false);
    expect(infeasible(request({ gpuReservationGB: 24 }), resources)).toBeTruthy();
    expect(infeasible(request(), resources)).toBeNull();
  });
  it("reserves memory before startup makes it visible and retains it until lease release", () => {
    const first = held("first", 8);
    const second = held("second", 8);
    expect(allocate(request(), node(), [first]).ok).toBe(true);
    expect(allocate(request(), node(), [first, second]).ok).toBe(false);
    second.state = "released";
    expect(allocate(request(), node(), [first, second]).ok).toBe(true);
    const restarted = Lease.parse(JSON.parse(JSON.stringify(first)));
    expect(gpuCapacity(card(), [restarted]).reservedMiB).toBe(8192);
  });
  it("does not double-charge measured owners but charges usage above their reservation", () => {
    const gpu = card(0, 12);
    gpu.processes = [
      {
        pid: 123,
        memMiB: 8 * 1024,
        runId: "first",
        user: null,
        command: null,
        startedAt: null,
        container: null,
      },
    ];
    const first = held("first", 8);
    const result = gpuCapacity(gpu, [first]);
    expect(result.externalMiB).toBe(4 * 1024);
    expect(result.freeMiB).toBe(24 * 1024 - gpuHeadroomMiB(24 * 1024) - 12 * 1024);
    expect(allocate(request(), node([gpu]), [first]).ok).toBe(true);
    const process = gpu.processes[0];
    if (!process) throw new Error("missing synthetic process");
    process.memMiB = 16 * 1024;
    gpu.memUsedMiB = gpu.externalMemMiB = 20 * 1024;
    expect(allocate(request(), node([gpu]), [first]).ok).toBe(false);
  });
  it("charges unknown ownership conservatively and rejects missing memory measurements", () => {
    expect(gpuCapacity(card(0, 12), [held("hidden", 8)]).freeMiB).toBeLessThan(4 * 1024);
    const unknown = card();
    unknown.memoryReliable = false;
    expect(allocate(request(), node([unknown]), []).ok).toBe(false);
  });
  it("retains exclusive ownership for old or incomplete leases", () => {
    const old = held("old");
    expect(allocate(request(), node(), [old]).ok).toBe(false);
    old.roles = [];
    expect(allocate(request(), node(), [old]).ok).toBe(false);
    old.state = "released";
    expect(allocate(request(), node(), [old]).ok).toBe(true);
    expect(
      allocate(request({ gpuReservationGB: undefined }), node([card(0, 0)]), [held("shared", 2)])
        .ok,
    ).toBe(false);
  });
  it("packs into the tightest fitting capacity and honors pins and physical size floors", () => {
    const resources = node([card(0, 4, 48), card(1, 4, 24), card(2, 18, 24)]);
    expect(allocate(request(), resources, [])).toEqual({ ok: true, gpuIds: ["GPU-1"] });
    expect(allocate(request({ gpuIds: ["0"] }), resources, [])).toEqual({
      ok: true,
      gpuIds: ["GPU-0"],
    });
    expect(allocate(request({ gpuMemGB: 48 }), resources, [])).toEqual({
      ok: true,
      gpuIds: ["GPU-0"],
    });
  });
  it("allocates heterogeneous roles together on distinct matching cards and persists each reservation", () => {
    const spec = RunSpec.parse({
      image: "synthetic",
      command: ["true"],
      resources: request(),
      services: [
        {
          name: "policy",
          image: "synthetic",
          role: "policy",
          gpus: 1,
          gpuReservationGB: 4,
          gpuModels: ["Special"],
        },
      ],
    });
    const special = card(0, 2);
    special.name = "Special";
    expect(allocateRoles(roleRequests(spec), node([special]), []).ok).toBe(false);
    expect(allocateRoles(roleRequests(spec), node([special, card(1, 10)]), [])).toMatchObject({
      ok: true,
      roles: [
        { role: "main", gpuIds: ["GPU-1"], gpuReservationGB: 8 },
        { role: "policy", gpuIds: ["GPU-0"], gpuReservationGB: 4 },
      ],
    });
  });
  it("adds explicitly reserved gpusOf service memory and rejects unbudgeted shared consumers", () => {
    const input = {
      image: "synthetic",
      command: ["true"],
      resources: request(),
      services: [{ name: "policy", image: "synthetic", gpusOf: "main", gpuReservationGB: 4 }],
    };
    const spec = RunSpec.parse(input);
    expect(roleRequests(spec)[0]?.gpuReservationGB).toBe(12);
    expect(spec.resources.gpuReservationGB).toBe(8);
    expect(
      RunSpec.safeParse({
        ...input,
        services: [{ ...input.services[0], gpuReservationGB: undefined }],
      }).success,
    ).toBe(false);
    expect(
      RunSpec.safeParse({ image: "synthetic", command: ["true"], resources: request({ gpus: 0 }) })
        .success,
    ).toBe(false);
  });
});

it("retains shared reservations through benchmark overrides and conditions without changing legacy budget shapes", () => {
  const resources = BenchResources.parse({ version: 1, default: { gpus: 1, gpuReservationGB: 8 } });
  const overrides = taskOverride(resources, "task");
  const spec = RunSpec.parse(applyOverride({ image: "synthetic", command: ["true"] }, overrides));
  expect(spec.resources.gpuReservationGB).toBe(8);
  const oldJob = {
    spec: BenchJobSpec.parse({
      benchmark: "fixture",
      methods: [{ name: "oracle", agent: "oracle" }],
      timeoutMin: 1,
    }),
    resources: { task: { gpus: 1 } },
  };
  expect(executionBudget(oldJob, "task")).not.toHaveProperty("gpuReservationGB");
  const sharedJob = { ...oldJob, resources: { task: overrides } };
  expect(executionBudget(sharedJob, "task")).toHaveProperty("gpuReservationGB", 8);
});

it("keeps CLI physical size filters separate from shared peak reservations", async () => {
  const command = addRunOptions(new Command()).exitOverride();
  command.parse(
    [
      "--image",
      "synthetic",
      "--no-project",
      "--gpus",
      "1",
      "--gpu-mem",
      "24",
      "--gpu-reserve",
      "8",
    ],
    { from: "user" },
  );
  const spec = RunSpec.parse(await buildSpec(command.opts<RunOpts>(), ["true"]));
  expect(spec.resources).toMatchObject({ gpus: 1, gpuMemGB: 24, gpuReservationGB: 8 });
});

it("does not send shared requests to workers that cannot retain reservations", () => {
  const spec = RunSpec.parse({ image: "synthetic", command: ["true"], resources: request() });
  const old = node();
  delete old.gpuSharingVersion;
  const worker = {
    name: "worker",
    online: true,
    resources: old,
    leases: [],
    datasets: [],
    profiles: [],
  };
  expect(remoteBlocker(spec, worker)).toBe("shared GPU reservations require an updated worker");
  old.gpuSharingVersion = 1;
  expect(remoteBlocker(spec, worker)).toBeNull();
});

it("keeps remaining memory usable for sharing without misclassifying partial process reports as exclusive-free", () => {
  const resources = node(
    classifyGpus(
      parseGpuCsv("0, GPU-test, Synthetic, 24576, 8192, 0"),
      parseComputeApps("GPU-test, 11, 256"),
    ),
  );
  expect(allocate(request({ gpuReservationGB: undefined }), resources, []).ok).toBe(false);
  expect(allocate(request(), resources, [])).toEqual({ ok: true, gpuIds: ["GPU-test"] });
  expect(allocate(request({ gpuReservationGB: 16 }), resources, []).ok).toBe(false);
});

it("rejects an explicitly invalid memory reading even if a report claims the GPU is available", () => {
  const gpu = card(0, 0);
  gpu.memoryReliable = false;
  const spec = RunSpec.parse({ image: "fixture", command: ["true"], resources: { gpus: 1 } });
  expect(allocate(spec.resources, node([gpu]), [])).toMatchObject({
    ok: false,
    reason: expect.stringContaining("memory measurement unavailable"),
  });
  expect(allocateRoles(roleRequests(spec), node([gpu]), []).ok).toBe(false);
  const modelSpec = RunSpec.parse({
    image: "fixture",
    command: ["true"],
    resources: { gpus: 0 },
    services: [
      { name: "helper", image: "fixture", role: "helper", gpus: 1, gpuModels: ["Synthetic"] },
    ],
  });
  expect(allocateRoles(roleRequests(modelSpec), node([gpu]), [])).toMatchObject({
    ok: false,
    reason: expect.stringContaining("memory measurement unavailable"),
  });
  // Legacy worker reports without the flag retain their explicit exclusive availability.
  delete gpu.memoryReliable;
  expect(allocateRoles(roleRequests(spec), node([gpu]), []).ok).toBe(true);
});

it("reports unknown memory separately from idle or external use in the CLI", () => {
  const gpu = card(0, 0);
  gpu.memoryReliable = false;
  gpu.available = false;
  const output = formatLedger({ resources: node([gpu]), leases: [], queued: [], nodes: [] });
  expect(output).toContain("unknown/24576 MiB");
  expect(output).toContain("memory measurement unavailable");
  expect(output).not.toContain("busy (external");
  expect(output).not.toContain("  free");
});
