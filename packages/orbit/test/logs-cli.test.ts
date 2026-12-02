// Explicit daemon replies; verifies CLI follow/backoff without a real execution.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createProgram } from "../src/cli/program.ts";
import { ApiError, OrbitClient, tryConnect } from "../src/client/index.ts";
import { orbitPaths } from "../src/config/paths.ts";
import type { Run } from "../src/contracts/index.ts";

vi.mock("../src/client/index.ts", async (original) => ({
  ...(await original<typeof import("../src/client/index.ts")>()),
  tryConnect: vi.fn(),
}));
it("follows an ended Run through empty mirror polls until the final bytes and EOF arrive", async () => {
  const home = mkdtempSync(join(tmpdir(), "orbit-logs-cli-"));
  vi.useFakeTimers();
  try {
    const client = new OrbitClient({ url: "http://unused", token: "fixture", pid: 0 });
    vi.mocked(tryConnect).mockResolvedValue(client);
    vi.spyOn(client, "get").mockResolvedValue({
      id: "fixture",
      state: "succeeded",
      cleanup: "done",
    } as Run);
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const logs = vi
      .spyOn(client, "logs")
      .mockResolvedValueOnce({ text: "start\n", offset: 0, next: 6, size: 6, eof: false })
      .mockResolvedValueOnce({ text: "", offset: 6, next: 6, size: 6, eof: false })
      .mockResolvedValueOnce({ text: "", offset: 6, next: 6, size: 6, eof: false })
      .mockResolvedValueOnce({ text: "finish\n", offset: 6, next: 13, size: 13, eof: true });
    let finished = false;
    const command = createProgram({ runDaemon: vi.fn() }, orbitPaths({ ORBIT_HOME: home }))
      .parseAsync(["logs", "fixture", "--follow"], { from: "user" })
      .then(() => {
        finished = true;
      });
    await vi.advanceTimersByTimeAsync(1500);
    expect(finished).toBe(false);
    expect(logs).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2000);
    await command;
    expect(finished).toBe(true);
    expect(write.mock.calls.map((call) => call[0]).join("")).toBe("start\nfinish\n");
    expect(logs).toHaveBeenCalledTimes(4);
    expect(logs.mock.calls.slice(1).every((call) => call[1] === 6)).toBe(true);
  } finally {
    vi.useRealTimers();
    vi.restoreAllMocks();
    rmSync(home, { recursive: true, force: true });
  }
});

it.each(["revision", "legacy", "conflict"])(
  "replays replaced logs after %s replies",
  async (mode) => {
    const home = mkdtempSync(join(tmpdir(), "orbit-logs-cli-"));
    vi.useFakeTimers();
    try {
      const client = new OrbitClient({ url: "http://unused", token: "fixture", pid: 0 });
      vi.mocked(tryConnect).mockResolvedValue(client);
      const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
      const warning = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      const revision = mode === "legacy" ? undefined : "a".repeat(64);
      const logs = vi.spyOn(client, "logs").mockResolvedValueOnce({
        text: "older\n",
        offset: 0,
        next: 6,
        size: 6,
        eof: false,
        revision,
      });
      if (mode === "conflict")
        logs.mockRejectedValueOnce(new ApiError(409, "Log changed during recovery"));
      if (mode === "legacy")
        logs.mockResolvedValueOnce({
          text: "",
          offset: 4,
          next: 4,
          size: 4,
          eof: true,
        });
      logs.mockResolvedValueOnce({
        text: "new\n",
        offset: 0,
        next: 4,
        size: 4,
        eof: true,
        ...(mode !== "legacy" ? { revision: "b".repeat(64), reset: true } : {}),
      });
      const command = createProgram(
        { runDaemon: vi.fn() },
        orbitPaths({ ORBIT_HOME: home }),
      ).parseAsync(["logs", "fixture", "--follow"], { from: "user" });
      await vi.advanceTimersByTimeAsync(3000);
      await command;
      expect(write.mock.calls.map((call) => call[0]).join("")).toBe("older\nnew\n");
      expect(warning).toHaveBeenCalledTimes(1);
      expect(warning).toHaveBeenCalledWith(expect.stringContaining("replaying the current log"));
      expect(logs.mock.calls[1]).toEqual(["fixture", 6, undefined, revision]);
      if (mode === "legacy") expect(logs.mock.calls[2]?.[1]).toBe(0);
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
      rmSync(home, { recursive: true, force: true });
    }
  },
);
