// Explicit daemon replies; verifies CLI follow/backoff without a real execution.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { printSamples } from "../src/cli/logs.ts";
import { createProgram } from "../src/cli/program.ts";
import { ApiError, OrbitClient, tryConnect } from "../src/client/index.ts";
import { orbitPaths } from "../src/config/paths.ts";
import type { Run } from "../src/contracts/index.ts";

vi.mock("../src/client/index.ts", async (original) => ({
  ...(await original<typeof import("../src/client/index.ts")>()),
  tryConnect: vi.fn(),
}));

it("prints a fixed sample snapshot as a single JSON array, including on older daemons", async () => {
  const home = mkdtempSync(join(tmpdir(), "orbit-samples-cli-"));
  try {
    const client = new OrbitClient({ url: "http://unused", token: "fixture", pid: 0 });
    vi.mocked(tryConnect).mockResolvedValue(client);
    const sample = (seq: number) => ({
      seq,
      runId: "fixture",
      kind: "resource_sample",
      message: JSON.stringify({ seq, gpus: [{ label: "GPU\n0 · 中文 🧪" }] }),
      at: "2026-12-01T00:00:00Z",
    });
    const write = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    const pages = vi
      .spyOn(client, "eventPage")
      .mockResolvedValueOnce({ events: [sample(7)], next: 7, through: 99 })
      .mockResolvedValueOnce({ events: [sample(96)], next: null, through: 99 });
    const run = () =>
      createProgram({ runDaemon: vi.fn() }, orbitPaths({ ORBIT_HOME: home })).parseAsync(
        ["samples", "fixture"],
        { from: "user" },
      );
    await run();
    const output = () => write.mock.calls.map((call) => call[0]).join("");
    const expected = [7, 96].map((seq) => JSON.parse(sample(seq).message));
    expect(output()).toBe(`${JSON.stringify(expected, null, 2)}\n`);
    expect(pages.mock.calls[1]).toEqual([
      "fixture",
      {
        view: "samples",
        limit: 1000,
        after: 7,
        through: 99,
      },
    ]);
    write.mockClear();
    pages.mockResolvedValueOnce({
      events: [sample(7), { ...sample(10), kind: "note", message: "ignore this" }, sample(96)],
    });
    await run();
    expect(output()).toBe(`${JSON.stringify(expected, null, 2)}\n`);
    write.mockClear();
    pages
      .mockResolvedValueOnce({ events: [sample(7)], next: 7, through: 99 })
      .mockResolvedValueOnce({ events: [sample(7), sample(96), sample(100)] });
    write.mockImplementationOnce(() => {
      queueMicrotask(() => process.stdout.emit("drain"));
      return false;
    });
    await run();
    expect(output()).toBe(`${JSON.stringify(expected, null, 2)}\n`);
    write.mockClear();
    pages.mockResolvedValueOnce({ events: [], next: null, through: 0 });
    await run();
    expect(output()).toBe("[]\n");
  } finally {
    vi.restoreAllMocks();
    rmSync(home, { recursive: true, force: true });
  }
});

it("does not emit partial sample JSON after a failed page or repeated cursor", async () => {
  const client = new OrbitClient({ url: "http://unused", token: "fixture", pid: 0 });
  const write = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  const first = {
    events: [{ seq: 7, runId: "run", at: "", message: "{}", kind: "resource_sample" }],
    through: 12,
    next: 7,
  };
  try {
    const pages = vi
      .spyOn(client, "eventPage")
      .mockResolvedValueOnce(first)
      .mockRejectedValueOnce(new Error("offline"));
    await expect(printSamples(client, "run")).rejects.toThrow("offline");
    pages.mockResolvedValue(first);
    await expect(printSamples(client, "run")).rejects.toThrow("cursor");
    const last = { seq: 11, runId: "run", at: "", message: "{}", kind: "resource_sample" };
    for (const reply of [
      { events: [], next: 9, through: 12 },
      { events: [last], next: 8, through: 12 },
      { events: [last], next: null, through: 11 },
      { events: [last], next: null, through: 13 },
      { events: [{ ...last, seq: 13 }], next: null, through: 12 },
      { events: [last, { ...last, seq: 10 }], next: null, through: 12 },
      { events: [{ ...last, runId: "other" }], next: null, through: 12 },
    ]) {
      pages.mockResolvedValueOnce(first).mockResolvedValueOnce(reply);
      await expect(printSamples(client, "run")).rejects.toThrow("cursor");
    }
    pages
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce({ events: [{ ...last, message: "{" }], next: null, through: 12 });
    await expect(printSamples(client, "run")).rejects.toThrow(SyntaxError);
    expect(write).not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
  }
});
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
