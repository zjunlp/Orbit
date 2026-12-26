// Real loopback API and state files. Host tools and resources are explicit fixtures.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { expect, it, vi } from "vitest";
import { tryConnect } from "../src/client/index.ts";
import { orbitPaths } from "../src/config/paths.ts";
import { API_PREFIX, NodeResources } from "../src/contracts/index.ts";
import { startDaemon } from "../src/daemon/server.ts";

vi.mock("../src/lib/exec.ts", async (original) => ({
  ...(await original<typeof import("../src/lib/exec.ts")>()),
  exec: async () => ({ code: 0, stdout: "fixture", stderr: "" }),
  which: () => null,
}));

it("reports every broken registry, keeps diagnostics usable and recovers after repair", async () => {
  const home = mkdtempSync(join(tmpdir(), "orbit-registry-daemon-"));
  const paths = orbitPaths({ ORBIT_HOME: home, ORBIT_NODE: "fixture" });
  const entries = [
    [paths.agents, "agents"],
    [paths.auth, "profiles"],
    [paths.notify, "targets"],
    [paths.nodes, "nodes"],
    [paths.datasets, "datasets"],
    [paths.benchmarks, "benchmarks"],
    [join(home, "policies.json"), "policies"],
  ] as const;
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const damaged = '{"profiles":[fixtureABC]}';
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  try {
    for (const [file] of entries) writeFileSync(file, damaged, { mode: 0o600 });
    const resources = NodeResources.parse({
      node: "fixture",
      probedAt: new Date().toISOString(),
      gpus: [],
      gpuError: null,
      cpu: { count: 4, busy: 0, load1: 0 },
      memory: { totalGB: 16, availableGB: 12 },
      disk: { path: home, totalGB: 100, freeGB: 90 },
    });
    daemon = await startDaemon(paths, { port: 0, probe: async () => resources, heartbeatMs: 10 });
    const client = await tryConnect(paths);
    if (!client) throw new Error("daemon unavailable");
    const report = await client.doctor();
    expect(report.ok).toBe(false);
    for (const [file] of entries) {
      expect(report.checks).toContainEqual({
        name: basename(file),
        ok: false,
        warn: false,
        detail: expect.stringContaining(file),
      });
      expect(readFileSync(file, "utf8")).toBe(damaged);
    }
    expect(report.checks.some((c) => c.name === "orbit data")).toBe(true);
    expect(JSON.stringify(report)).not.toContain("fixtureABC");
    expect(daemon.cluster.nodes()).toEqual([]);
    const response = await fetch(`${daemon.url}${API_PREFIX}/auth`, {
      headers: { Authorization: `Bearer ${daemon.token}` },
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: `${paths.auth}: invalid profiles registry. Repair or restore the file and retry`,
    });
    expect(JSON.stringify(error.mock.calls)).not.toContain("fixtureABC");
    expect(error.mock.calls.filter(([line]) => String(line).includes(paths.nodes))).toHaveLength(1);
    for (const [file, key] of entries) writeFileSync(file, JSON.stringify({ [key]: [] }));
    const after = await client.doctor();
    expect(after.checks.filter((check) => check.name.endsWith(".json"))).toEqual([]);
    expect(daemon.cluster.nodeStatus()).toEqual([]);
  } finally {
    await daemon?.stop();
    error.mockRestore();
    rmSync(home, { recursive: true, force: true });
  }
});
