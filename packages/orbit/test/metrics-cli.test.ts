// Explicit client facade; command formatting is separate from real HTTP coverage in daemon.test.ts.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createProgram } from "../src/cli/program.ts";
import { OrbitClient, tryConnect } from "../src/client/index.ts";
import { orbitPaths } from "../src/config/paths.ts";
import { type Metrics, Run } from "../src/contracts/index.ts";

vi.mock("../src/client/index.ts", async (original) => ({
  ...(await original<typeof import("../src/client/index.ts")>()),
  tryConnect: vi.fn(),
}));

it("shows parse, pending and sampling diagnostics without changing the JSON summary shape", async () => {
  const home = mkdtempSync(join(tmpdir(), "orbit-metrics-cli-"));
  const run = Run.parse({
    id: "metric-fixture",
    spec: { backend: "process", command: ["true"] },
    state: "succeeded",
    cleanup: "done",
    reason: null,
    exitCode: 0,
    node: "fixture",
    image: null,
    containerId: null,
    lease: null,
    code: null,
    note: "",
    createdAt: "2026-12-02T00:00:00Z",
    startedAt: null,
    endedAt: "2026-12-02T00:00:00Z",
  });
  const metrics: Metrics = {
    series: [
      {
        key: "loss",
        points: [
          [1, 1],
          [12000, 0.25],
        ],
        totalPoints: 12000,
        min: -9,
        max: 10,
      },
    ],
    summary: { loss: 0.25 },
    invalidLines: 2,
    invalidSamples: [
      { line: 12, reason: "json" },
      { line: 13, reason: "size" },
    ],
    oversizedLines: 1,
    pendingLine: true,
    omittedValues: 3,
  };
  try {
    const client = new OrbitClient({ url: "http://unused", token: "fixture", pid: 0 });
    vi.mocked(tryConnect).mockResolvedValue(client);
    vi.spyOn(client, "get").mockResolvedValue(run);
    vi.spyOn(client, "metrics").mockResolvedValue(metrics);
    const output = vi.spyOn(console, "log").mockImplementation(() => {});
    const command = (args: string[]) =>
      createProgram({ runDaemon: vi.fn() }, orbitPaths({ ORBIT_HOME: home })).parseAsync(args, {
        from: "user",
      });
    await command(["show", run.id]);
    const text = String(output.mock.calls.at(-1)?.[0]);
    expect(text).toContain("loss=0.25");
    expect(text).toContain("skipped 2 invalid line(s)");
    expect(text).toContain("line 12: invalid JSON");
    expect(text).toContain("line 13: line exceeds 1 MiB");
    expect(text).toContain("omitted 3 numeric value(s)");
    expect(text).toContain("waiting for the last line to finish");
    expect(text).toContain("loss: 2/12000 points; min -9, max 10");
    await command(["show", run.id, "--json"]);
    const result = JSON.parse(String(output.mock.calls.at(-1)?.[0]));
    expect(result.metrics).toEqual({ loss: 0.25 });
    expect(result.metricsRead).toMatchObject({
      invalidLines: 2,
      pendingLine: true,
      omittedValues: 3,
      sampledSeries: [{ key: "loss", shown: 2, total: 12000, min: -9, max: 10 }],
    });
    expect(result.metricsRead.series).toBeUndefined();
  } finally {
    vi.restoreAllMocks();
    rmSync(home, { recursive: true, force: true });
  }
});
