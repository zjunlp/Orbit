// Interpreter metadata and upstream parsing here are explicit doubles, not native execution.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { harnessgradChecks } from "../src/cli/harnessgrad-check.ts";
import * as processes from "../src/lib/exec.ts";

vi.mock("../src/lib/exec.ts", () => ({ exec: vi.fn() }));
const project = mkdtempSync(join(tmpdir(), "orbit-harnessgrad-check-"));
mkdirSync(join(project, "harnessgrad"));
writeFileSync(join(project, "driver.py"), "");
writeFileSync(join(project, "harnessgrad/cli.py"), "");
const spec = { project, command: ["unused"], resources: { cpus: 4, memGB: 8 } };
const interpreter = join(dirname(process.execPath), "python3");
const metadata = { executable: interpreter, version: [3, 12, 9], prefixes: ["/usr"] };
const output = (value: unknown) => ({ code: 0, stdout: JSON.stringify(value), stderr: "" });
afterAll(() => rmSync(project, { recursive: true, force: true }));
afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
});

it("rejects the wrong project before invoking Python", async () => {
  const result = await harnessgradChecks({ ...spec, project: dirname(project) }, [], "runner");
  expect(result.checks).toMatchObject([{ ok: false, name: "HarnessGrad" }]);
  expect(processes.exec).not.toHaveBeenCalled();
});

it("rejects an old Python and never invokes upstream code", async () => {
  vi.mocked(processes.exec).mockResolvedValueOnce(output({ ...metadata, version: [3, 10, 12] }));
  const result = await harnessgradChecks(spec, [], "runner", interpreter);
  expect(result.checks.at(-1)).toMatchObject({
    ok: false,
    detail: expect.stringContaining("--python"),
  });
  expect(processes.exec).toHaveBeenCalledTimes(1);
});

it("pins the selected interpreter and passes the allocated resources to native argument checks", async () => {
  vi.mocked(processes.exec)
    .mockResolvedValueOnce(output(metadata))
    .mockResolvedValueOnce(output({ jobs: 2 }));
  const args = ["--preset", "quickstart", "--set", "jobs=2"];
  const result = await harnessgradChecks(spec, args, "runner", interpreter);
  expect(result.checks.every((check) => check.ok)).toBe(true);
  expect(result.python).toBe(interpreter);
  expect(processes.exec).toHaveBeenLastCalledWith(
    interpreter,
    expect.arrayContaining(["runner", ...args]),
    expect.objectContaining({
      cwd: project,
      env: expect.objectContaining({ ORBIT_RUN_CPUS: "4", ORBIT_RUN_MEM_GB: "8" }),
    }),
  );
});

it("honors the active environment and does not silently replace an incompatible venv", async () => {
  vi.stubEnv("VIRTUAL_ENV", "/selected-venv");
  vi.mocked(processes.exec).mockResolvedValueOnce(output({ ...metadata, version: [3, 11, 1] }));
  const result = await harnessgradChecks(spec, [], "runner");
  expect(processes.exec).toHaveBeenCalledWith(
    "/selected-venv/bin/python",
    expect.any(Array),
    expect.any(Object),
  );
  expect(result.checks.at(-1)?.ok).toBe(false);
  expect(processes.exec).toHaveBeenCalledTimes(1);
});

it("falls back to python3 only when python3.12 is unavailable", async () => {
  vi.stubEnv("VIRTUAL_ENV", "");
  vi.mocked(processes.exec)
    .mockResolvedValueOnce({ code: 127, stdout: "", stderr: "not installed" })
    .mockResolvedValueOnce(output(metadata))
    .mockResolvedValueOnce(output({ jobs: 1 }));
  expect((await harnessgradChecks(spec, [], "runner")).checks.every((check) => check.ok)).toBe(
    true,
  );
  expect(
    vi
      .mocked(processes.exec)
      .mock.calls.slice(0, 2)
      .map(([command]) => command),
  ).toEqual(["python3.12", "python3"]);
});

it("surfaces native config errors and help without submitting a Run", async () => {
  vi.mocked(processes.exec)
    .mockResolvedValueOnce(output(metadata))
    .mockResolvedValueOnce({ code: 2, stdout: "", stderr: "unknown config key: jobz" });
  expect((await harnessgradChecks(spec, [], "runner", interpreter)).checks.at(-1)).toMatchObject({
    ok: false,
    detail: "unknown config key: jobz",
  });
  vi.mocked(processes.exec)
    .mockResolvedValueOnce(output(metadata))
    .mockResolvedValueOnce({ code: 0, stdout: "native help", stderr: "" });
  expect((await harnessgradChecks(spec, ["--help"], "runner", interpreter)).help).toBe(
    "native help",
  );
});
