// Real Commander parsing with explicit daemon and configuration-write doubles.
import { Command } from "commander";
import { afterEach, expect, it, vi } from "vitest";
import { registerBench } from "../src/cli/bench.ts";
import { registerConfig } from "../src/cli/config.ts";
import * as daemon from "../src/cli/daemon.ts";
import { integer, num } from "../src/cli/options.ts";
import { createProgram } from "../src/cli/program.ts";
import { OrbitClient } from "../src/client/index.ts";
import { type OrbitConfig, type OrbitPaths, updateConfig } from "../src/config/paths.ts";

vi.mock("../src/config/paths.ts", async (original) => ({
  ...(await original<typeof import("../src/config/paths.ts")>()),
  updateConfig: vi.fn(),
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(updateConfig).mockReset();
});

it("preserves decimal precision, scientific notation and explicit zeros", () => {
  expect([" .25 ", "+1.", "-1.25e-2", "3E+2"].map(num)).toEqual([0.25, 1, -0.0125, 300]);
  expect(["0", "+03", "2.0", "1.5e1", "120e-1", "1e2"].map(integer)).toEqual([
    0, 3, 2, 15, 12, 100,
  ]);
  for (const raw of ["", " ", ".", "NaN", "Infinity", "1e", "1e400", "2e-999", "0x10", "1,5", "1m"])
    expect(() => num(raw), raw).toThrow();
  for (const raw of ["1.5", "1e-2", "2.00000000000000001", "9007199254740992"])
    expect(() => integer(raw), raw).toThrow(/integer/);
});

it.each([
  ["ps --limit -1", "--limit"],
  ["resources --sample 0", "--sample"],
  ["resources --sample 2147484", "--sample"],
  ["ledger --sample 1 --count 0", "--count"],
  ["resources --count 1", "--count requires --sample"],
])("rejects %s before connecting", async (args, message) => {
  const connect = vi.spyOn(daemon, "connect").mockRejectedValue(new Error("unexpected connection"));
  const cli = createProgram({ runDaemon: vi.fn() });
  await expect(cli.parseAsync(args.split(" "), { from: "user" })).rejects.toThrow(message);
  expect(connect).not.toHaveBeenCalled();
});

function bench() {
  const api = new OrbitClient({ url: "http://unused", token: "fixture", pid: 0 });
  const connect = vi.fn(async () => api);
  const submit = vi.spyOn(api, "benchSubmit").mockRejectedValue(new Error("fixture submission"));
  const calibrate = vi
    .spyOn(api, "benchCalibrate")
    .mockRejectedValue(new Error("fixture calibration"));
  const jobs = vi.spyOn(api, "benchJobsPage").mockResolvedValue({ jobs: [], next: null });
  const parse = (...args: string[]) => {
    const cli = new Command().exitOverride();
    registerBench(cli, connect, vi.fn());
    return cli.parseAsync(["bench", ...args, "--json"], { from: "user" });
  };
  return { connect, submit, calibrate, jobs, parse };
}

it.each([
  "run demo -m empty --seeds 3x",
  "run demo -m empty --batch-size 2.5",
  "run demo -m empty --timeout 1h",
  "run demo -m empty --checkpoint 12GiB",
  "calibrate demo --sample 2.5",
  "calibrate demo --seeds 2e-1",
  "calibrate demo --wait bad",
  "calibrate demo --wait -1",
  "calibrate demo --timeout 0",
  "calibrate demo --timeout invalid",
  "jobs --limit 1x",
  "jobs --limit 0x10",
])("rejects %s before connecting", async (command) => {
  const { connect, parse } = bench();
  await expect(parse(...command.split(" "))).rejects.toThrow(/integer|number|--wait|--timeout/);
  expect(connect).not.toHaveBeenCalled();
});

it("passes the entire value to each request and keeps the zero-page option", async () => {
  const { submit, calibrate, jobs, parse } = bench();
  await expect(
    parse("run", "demo", "-m", "empty", "--seeds=1e1", "--timeout=.5", "--checkpoint=2.5e-1"),
  ).rejects.toThrow("fixture submission");
  expect(submit.mock.calls[0]?.[0]).toMatchObject({
    seeds: 10,
    timeoutMin: 0.5,
    checkpoint: { maxSizeGB: 0.25 },
  });
  await expect(
    parse("calibrate", "demo", "--sample=1e1", "--timeout=2.5", "--wait=0"),
  ).rejects.toThrow("fixture calibration");
  expect(calibrate.mock.calls[0]?.[0]).toMatchObject({ sample: 10, timeoutMin: 2.5 });
  await parse("jobs", "--limit=0");
  expect(jobs.mock.calls[0]?.[0]).toMatchObject({ limit: 0 });
});

it("only changes Docker concurrency for positive integer values or unlimited", async () => {
  const config: OrbitConfig = { maxConcurrentDockerRuns: 3 };
  vi.mocked(updateConfig).mockImplementation((_paths, change) => change(config));
  vi.spyOn(console, "log").mockImplementation(() => {});
  const set = (value: string) => {
    const cli = new Command();
    registerConfig(cli, () => ({ home: "." }) as OrbitPaths);
    return cli.parseAsync(["config", "max-docker-runs", value], { from: "user" });
  };
  for (const raw of ["", "0", "2.5", "2x", "0x10", "1.00000000000000001"])
    await expect(set(raw), raw).rejects.toThrow();
  expect(updateConfig).not.toHaveBeenCalled();
  await set("1e1");
  expect(config.maxConcurrentDockerRuns).toBe(10);
  await set("unlimited");
  expect(config.maxConcurrentDockerRuns).toBeUndefined();
});
