// Real doctor/preflight and SQLite, explicit Docker/tool replies; no container is launched here.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ensureHome, orbitPaths } from "../src/config/paths.ts";
import { NodeResources } from "../src/contracts/index.ts";
import { runDoctor } from "../src/daemon/doctor.ts";
import { dockerHostInfo } from "../src/executor/docker.ts";
import { AgentRegistry } from "../src/harness/registry.ts";
import { exec } from "../src/lib/exec.ts";
import { RunService } from "../src/runs/service.ts";
import { Store } from "../src/store/index.ts";

vi.mock("../src/lib/exec.ts", () => ({ exec: vi.fn() }));
let info: string;
const fixtures: { root: string; store: Store; runs: RunService }[] = [];
beforeEach(() => {
  info = JSON.stringify({
    root: tmpdir(),
    security: ["name=seccomp,profile=builtin", "name=userns"],
  });
  vi.mocked(exec).mockImplementation(async (cmd, args) => ({
    code: 0,
    stdout:
      cmd === "docker" && args[0] === "info"
        ? args.join(" ").includes("SecurityOptions")
          ? info
          : tmpdir()
        : "fixture",
    stderr: "",
  }));
});
afterEach(async () => {
  for (const f of fixtures.splice(0)) {
    await f.runs.stop();
    f.store.close();
    rmSync(f.root, { recursive: true, force: true });
  }
  vi.clearAllMocks();
});
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "orbit-docker-permissions-"));
  const paths = orbitPaths({ ORBIT_HOME: root, ORBIT_NODE: "fixture" });
  ensureHome(paths);
  const store = new Store(paths.db);
  const resources = NodeResources.parse({
    node: "fixture",
    probedAt: new Date().toISOString(),
    gpus: [],
    gpuError: null,
    cpu: { count: 8, busy: 0, load1: 0 },
    memory: { totalGB: 64, availableGB: 60 },
    disk: { path: root, totalGB: 1000, freeGB: 900 },
  });
  const runs = new RunService({ store, paths, probe: async () => resources });
  fixtures.push({ root, store, runs });
  return { paths, store, runs, resources };
}

it.each(["name=userns", "userns", "name=rootless"])(
  "doctor reports %s without claiming the bind mount was tested",
  async (option) => {
    const f = fixture();
    info = JSON.stringify({ root: tmpdir(), security: [option] });
    const check = (await runDoctor(f.paths)).checks.find((c) => c.name === "docker permissions");
    expect(check).toMatchObject({ ok: true, warn: true });
    expect(check?.detail).toMatch(/userns-remap|rootless/);
    expect(check?.detail).toContain("write");
    expect(vi.mocked(exec).mock.calls.some(([, args]) => args[0] === "run")).toBe(false);
  },
);

it("keeps malformed Docker security reports unknown", async () => {
  const f = fixture();
  info = JSON.stringify({ root: tmpdir(), security: null });
  const check = (await runDoctor(f.paths)).checks.find((c) => c.name === "docker permissions");
  expect(check).toMatchObject({ ok: true, warn: true });
  expect(check?.detail).toContain("not checked");
});

it("includes a local remapping warning in read-only Run preflight", async () => {
  const f = fixture();
  const report = await f.runs.check({
    image: "fixture",
    command: ["true"],
    resources: { cpus: 1, memGB: 1, gpus: 0 },
  });
  expect(report.checks.find((c) => c.name === "docker permissions (fixture)")).toMatchObject({
    ok: true,
    warn: true,
  });
  expect(f.store.listRuns()).toEqual([]);
});

it("does not present the local Docker mode as a check of a pinned remote worker", async () => {
  const f = fixture();
  f.runs.setRemote({
    nodes: () => [
      {
        name: "worker",
        online: true,
        resources: f.resources,
        leases: [],
        profiles: [],
        datasets: [],
      },
    ],
    dispatch: async () => {
      throw new Error("preflight must not dispatch");
    },
    cancel: async () => {},
  });
  const report = await f.runs.check({
    image: "fixture",
    command: ["true"],
    resources: { node: "worker", cpus: 1, memGB: 1, gpus: 0 },
  });
  expect(report.ok).toBe(true);
  expect(report.checks.some((c) => c.name.startsWith("docker permissions"))).toBe(false);
  expect(f.store.listRuns()).toEqual([]);
});

it.each(["not-json", "null", "[]", JSON.stringify({ root: "/tmp", security: [1] })])(
  "does not turn an invalid Docker reply into a healthy permission report: %s",
  async (reply) => {
    info = reply;
    expect((await dockerHostInfo()).permissions).toMatchObject({
      ok: true,
      warn: true,
      detail: expect.stringContaining("not checked"),
    });
  },
);

it("retains a bounded Docker query failure as unknown", async () => {
  vi.mocked(exec).mockResolvedValueOnce({
    code: 124,
    stdout: "",
    stderr: "docker timed out after 5 s",
  });
  expect((await dockerHostInfo()).permissions).toMatchObject({
    warn: true,
    detail: expect.stringContaining("timed out"),
  });
  expect(vi.mocked(exec).mock.calls[0]?.[2]?.timeoutMs).toBe(5000);
});

it("does not confuse similarly named security options with remapping or claim a write test", async () => {
  info = JSON.stringify({
    root: "/tmp",
    security: ["name=not-userns", "name=seccomp,profile=rootless"],
  });
  const result = await dockerHostInfo();
  expect(result).toMatchObject({ root: "/tmp", permissions: { ok: true, warn: false } });
  expect(result.permissions.detail).toContain("has not been tested");
});

it("shares the Docker info query between storage and permission diagnostics", async () => {
  const f = fixture();
  await runDoctor(f.paths);
  expect(
    vi.mocked(exec).mock.calls.filter(([cmd, args]) => cmd === "docker" && args[0] === "info"),
  ).toHaveLength(1);
});

it("warns when a host-mounted Agent is missing without failing all of doctor", async () => {
  const f = fixture();
  const registry = new AgentRegistry(f.paths.agents);
  const definition = registry.list().find((agent) => agent.install.kind === "host");
  if (!definition) throw new Error("missing host Agent fixture definition");
  vi.spyOn(registry, "list").mockReturnValue([definition]);
  vi.spyOn(registry, "info").mockResolvedValue({
    definition,
    available: false,
    detail: "Synthetic host CLI missing",
    version: null,
  });
  const report = await runDoctor(f.paths, registry);
  expect(report.ok).toBe(true);
  expect(report.checks.find((check) => check.name === definition.name)).toMatchObject({
    ok: true,
    warn: true,
    detail: expect.stringContaining("fail on this node"),
  });
});

it.each([
  { gpus: null, code: 127, stderr: "spawn nvidia-smi ENOENT", optional: true },
  { gpus: ["0"], code: 127, stderr: "spawn nvidia-smi ENOENT", optional: false },
  { gpus: null, code: 9, stderr: "driver error", optional: false },
  { gpus: null, code: 127, stderr: "spawn nvidia-smi EACCES", optional: false },
])("diagnoses NVIDIA tools for $gpus with $stderr", async ({ gpus, code, stderr, optional }) => {
  const f = fixture();
  const original = vi.mocked(exec).getMockImplementation();
  if (!original) throw new Error("missing tool fixture");
  vi.mocked(exec).mockImplementation((cmd, args, opts) =>
    cmd === "nvidia-smi"
      ? Promise.resolve({ code, stderr, stdout: "" })
      : original(cmd, args, opts),
  );
  const report = await runDoctor({ ...f.paths, gpus });
  expect(report.ok).toBe(optional);
  expect(report.checks.find((c) => c.name === "nvidia-smi")).toMatchObject({
    ok: optional,
    warn: optional,
    detail: optional ? expect.stringContaining("CPU") : stderr,
  });
});
