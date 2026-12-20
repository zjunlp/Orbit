// Docker CLI results are an explicit test double; no container is created.

import { afterEach, expect, it, vi } from "vitest";
import { INSPECT_ATTEMPTS, inspectContainer } from "../src/executor/docker.ts";
import { exec } from "../src/lib/exec.ts";

vi.mock("../src/lib/exec.ts", () => ({ exec: vi.fn() }));
afterEach(() => vi.mocked(exec).mockReset());

const timedOut = { code: 124, stdout: "", stderr: "docker timed out after 60 s" };
const running = JSON.stringify([
  {
    Id: "c1",
    State: { Running: true, ExitCode: 0, OOMKilled: false, Pid: 7 },
    HostConfig: { DeviceRequests: null },
  },
]);

it("retries a timed-out inspect before reporting a Docker failure", async () => {
  vi.mocked(exec)
    .mockResolvedValueOnce(timedOut)
    .mockResolvedValueOnce(timedOut)
    .mockResolvedValueOnce({ code: 0, stdout: running, stderr: "" });
  await expect(inspectContainer("c1")).resolves.toMatchObject({ id: "c1", running: true, pid: 7 });

  vi.mocked(exec).mockReset().mockResolvedValue(timedOut);
  await expect(inspectContainer("c1")).rejects.toThrow("docker inspect failed: docker timed out");
  expect(exec).toHaveBeenCalledTimes(INSPECT_ATTEMPTS);
});

it("does not retry other inspect failures", async () => {
  vi.mocked(exec).mockResolvedValue({ code: 1, stdout: "", stderr: "Error: No such object: c1" });
  await expect(inspectContainer("c1")).resolves.toBeNull();
  vi.mocked(exec).mockResolvedValue({ code: 1, stdout: "", stderr: "permission denied" });
  await expect(inspectContainer("c1")).rejects.toThrow("docker inspect failed: permission denied");
  expect(exec).toHaveBeenCalledTimes(2);
});
