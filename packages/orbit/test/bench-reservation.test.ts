import { expect, it } from "vitest";
import {
  type Lease,
  leaseRequest,
  NodeResources,
  RunSpec,
  roleRequests,
} from "../src/contracts/index.ts";
import { allocateRoles } from "../src/resources/allocate.ts";
import { splitBlocker, startBlocker } from "../src/runs/placement.ts";
import { reservation } from "../src/runs/reservation.ts";

const env = { ORBIT_BENCH_RESERVATION_CPUS: "1", ORBIT_BENCH_RESERVATION_MEM_GB: "4" };
const base = {
  image: "example",
  command: ["true"],
  tags: { bench: "example", job: "job" },
  workload: { chain: "a", batch: "0" },
  resources: { cpus: 2, memGB: 8, node: "n" },
};
const node = NodeResources.parse({
  node: "n",
  probedAt: "",
  gpus: [],
  gpuError: null,
  cpu: { count: 80, load1: 0, busy: 0 },
  memory: { totalGB: 256, availableGB: 220 },
  disk: { path: "/tmp", totalGB: 100, freeGB: 80 },
});

it("keeps full reservations unless both caps are positive finite numbers", () => {
  const spec = RunSpec.parse(base);
  expect(reservation(spec, {})).toBe(spec);
  for (const invalid of [undefined, "", "0", "-1", "NaN", "Infinity", "1x"]) {
    for (const key of Object.keys(env)) {
      expect(reservation(spec, { ...env, [key]: invalid })).toBe(spec);
    }
  }
});

it("excludes untagged runs, partial tags, plain processes and GPU runs", () => {
  for (const overrides of [
    { tags: {} },
    { tags: { bench: "example" } },
    { tags: { job: "job" } },
    { backend: "process", image: undefined },
    { resources: { ...base.resources, gpus: 1 } },
  ]) {
    const spec = RunSpec.parse({ ...base, ...overrides });
    expect(reservation(spec, env)).toBe(spec);
  }
});

it("preserves execution limits for Docker and compose runs and never raises small requests", () => {
  for (const overrides of [
    { tags: { ...base.tags, phase: "solve" } },
    { tags: { ...base.tags, phase: "verify" } },
    { backend: "process", image: undefined, composeProjects: "sequential" },
    { backend: "process", image: undefined, composeProjects: "concurrent" },
  ]) {
    const spec = RunSpec.parse({ ...base, ...overrides });
    const request = reservation(spec, env);
    expect(leaseRequest(request)).toMatchObject({ cpus: 1, memGB: 4, node: "n" });
    expect(roleRequests(request)).toMatchObject([{ role: "main", cpus: 1, memGB: 4 }]);
    expect(spec.resources).toMatchObject(base.resources);
  }
  const small = RunSpec.parse({ ...base, resources: { cpus: 0.5, memGB: 2 } });
  expect(reservation(small, env).resources).toEqual(small.resources);
});

it("charges all services in full against the chain's static share", () => {
  const spec = RunSpec.parse({
    ...base,
    services: [
      { name: "cache", image: "cache", cpus: 2, memGB: 5 },
      { name: "worker", image: "worker", role: "worker", cpus: 3, memGB: 6 },
    ],
  });
  const request = reservation(spec, env);
  expect(roleRequests(request)).toMatchObject([
    { role: "main", cpus: 3, memGB: 9 },
    { role: "worker", cpus: 3, memGB: 6 },
  ]);
  expect(leaseRequest(request)).toMatchObject({ cpus: 6, memGB: 15 });
  const share = {
    dockerPerChain: 2,
    cpusPerChain: 6,
    memGBPerChain: 15,
    chains: [{ chain: "a", docker: 0, cpus: 0, memGB: 0 }],
  };
  const admission = { starting: 0, maxStarting: 8, reason: null, staticSplit: share };
  expect(splitBlocker({ ...node, admission }, request)).toBeNull();
  share.memGBPerChain--;
  expect(splitBlocker({ ...node, admission }, request)).toMatch(/memory quota/);
});

it.each([36, 48])("admits %i reserved runs while respecting slot and memory pressure", (limit) => {
  const spec = RunSpec.parse(base);
  const request = reservation(spec, env);
  const leases: Lease[] = Array.from({ length: limit - 1 }, (_, i) => ({
    ...leaseRequest(request),
    id: String(i),
    runId: String(i),
    node: "n",
    gpuIds: [],
    roles: [],
    state: "active" as const,
    createdAt: "",
    releasedAt: null,
  }));
  const admission = {
    starting: 0,
    maxStarting: 8,
    reason: null,
    activeDockerRuns: leases.length,
    maxConcurrentDockerRuns: limit,
  };
  const host = { ...node, admission };
  expect(startBlocker(host, request)).toBeNull();
  expect(allocateRoles(roleRequests(request), host, leases).ok).toBe(true);
  host.memory = { ...node.memory, availableGB: limit * 4 - 1 };
  expect(allocateRoles(roleRequests(request), host, leases)).toMatchObject({
    ok: false,
    reason: expect.stringMatching(/waiting for memory/),
  });
  admission.activeDockerRuns++;
  expect(startBlocker(host, request)).toMatch(/Docker concurrency/);
});
