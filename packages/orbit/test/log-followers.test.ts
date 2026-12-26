// Docker sources are explicit stream doubles. Logs use real files except for the slow/error sinks.
import { type ChildProcess, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  closeSync,
  createWriteStream,
  linkSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  type WriteStream,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import {
  type Control,
  drainLogs,
  LOG_DRAIN_TIMEOUT_MS,
  stopLogFollowers,
  trackLogs,
} from "../src/executor/control.ts";
import { appendLog, followLogs } from "../src/executor/docker.ts";
import { Redactor } from "../src/lib/redact.ts";

vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  spawn: vi.fn(),
}));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, createWriteStream: vi.fn(fs.createWriteStream) };
});

const marker = "synthetic-redaction-marker";
const roots: string[] = [];
function logFile() {
  const root = mkdtempSync(join(tmpdir(), "orbit-log-follower-"));
  roots.push(root);
  return join(root, "log");
}

function reader() {
  const events = new EventEmitter();
  const proc = Object.assign(events, {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null,
    signalCode: null,
    kill: vi.fn(() => events.emit("close", null)),
  });
  vi.mocked(spawn).mockReturnValueOnce(proc as unknown as ChildProcess);
  return proc;
}

function sink(write: (done: (error?: Error) => void) => void) {
  vi.mocked(createWriteStream).mockImplementationOnce((_path, options) => {
    const { fd } = options as { fd: number };
    return new Writable({
      highWaterMark: 1,
      write: (_chunk, _encoding, done) => write(done),
      destroy(error, done) {
        closeSync(fd);
        done(error);
      },
    }) as unknown as WriteStream;
  });
}

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it("filters independent streams and flushes the complete tail only on EOF", async () => {
  const file = logFile();
  writeFileSync(file, "build\nprevious");
  const child = reader();
  const logs = followLogs("fixture", file, new Redactor([marker]), 6);
  child.stdout.write(marker.slice(0, 10));
  child.stderr.end(`err:${marker}\n`);
  child.stdout.end(`${marker.slice(10)}:tail\n`);
  child.emit("close", 0);
  expect(await drainLogs(logs)).toBe(true);
  const text = readFileSync(file, "utf8");
  expect(text.startsWith("build\n")).toBe(true);
  // The two streams may interleave, including between the last redaction and its tail.
  expect(text.match(/\[redacted\]/g)).toHaveLength(2);
  expect(text.replaceAll("[redacted]", "").replace("err:", "").replace(":tail", "")).toBe(
    "build\n\n\n",
  );
});

it("does not flush an unconfirmed tail on shutdown or append to the next replay", async () => {
  const file = logFile();
  const child = reader();
  const control: Control = {};
  const logs = trackLogs(control, followLogs("fixture", file, new Redactor([marker])));
  child.stdout.write(`before ${marker.slice(0, -1)}`);
  await vi.waitFor(() => expect(readFileSync(file, "utf8")).toBe("before "));
  await stopLogFollowers(control);
  expect(await logs.done).toBe(false);
  expect(child.kill).toHaveBeenCalledOnce();
  expect(control.logs?.size).toBe(0);
  expect(readFileSync(file, "utf8")).toBe("before ");
  const replay = reader();
  const next = followLogs("fixture", file, new Redactor([marker]), 0);
  replay.stdout.end(`before ${marker} during`);
  replay.stderr.end();
  replay.emit("close", 0);
  expect(await next.done).toBe(true);
  expect(readFileSync(file, "utf8")).toBe("before [redacted] during");
});

it.each([false, true])(
  "backs up both source streams when the disk stalls (filtered=%s)",
  async (filtered) => {
    const child = reader();
    const gate = Promise.withResolvers<void>();
    sink((done) => void gate.promise.then(() => done()));
    const logs = followLogs("fixture", logFile(), filtered ? new Redactor([marker]) : undefined);
    // A transform can buffer a chunk before propagating the sink's backpressure.
    const chunk = Buffer.alloc(128 * 1024, 65);
    for (let i = 0; i < 3; i++) {
      child.stdout.write(chunk);
      child.stderr.write(chunk);
    }
    await vi.waitFor(() => {
      expect(child.stdout.isPaused()).toBe(true);
      expect(child.stderr.isPaused()).toBe(true);
    });
    gate.resolve();
    child.stdout.end();
    child.stderr.end();
    child.emit("close", 0);
    expect(await logs.done).toBe(true);
  },
);

it.each([false, true])(
  "reports incomplete output on disk failure (filtered=%s)",
  async (filtered) => {
    const child = reader();
    sink((done) => done(new Error("synthetic write failure")));
    const logs = followLogs("fixture", logFile(), filtered ? new Redactor([marker]) : undefined);
    child.stdout.write("x".repeat(128));
    expect(await logs.done).toBe(false);
    expect(child.kill).toHaveBeenCalledOnce();
  },
);

it.each(["symlink", "hardlink"])("does not truncate or append to a %s", async (kind) => {
  const file = logFile();
  const target = join(file, "..", "target");
  writeFileSync(target, "unrelated");
  (kind === "symlink" ? symlinkSync : linkSync)(target, file);
  expect(appendLog(file, "new")).toBe(false);
  expect(await followLogs("fixture", file, undefined, 0).done).toBe(false);
  expect(await followLogs("fixture", file, new Redactor([marker]), 0).done).toBe(false);
  expect(spawn).not.toHaveBeenCalled();
  expect(readFileSync(target, "utf8")).toBe("unrelated");
});

it("bounds drain and interruption when a reader never closes", async () => {
  vi.useFakeTimers();
  const follower = { stop: vi.fn(), done: new Promise<boolean>(() => {}) };
  const completion = drainLogs(follower);
  await vi.advanceTimersByTimeAsync(LOG_DRAIN_TIMEOUT_MS);
  expect(follower.stop).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(2_000);
  expect(await completion).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
});

it("reports an interrupted source, a failed child or a failed spawn as incomplete", async () => {
  const source = reader();
  const first = followLogs("fixture", logFile(), new Redactor([marker]));
  source.stdout.destroy(new Error("unavailable stream"));
  expect(await first.done).toBe(false);
  const child = reader();
  const second = followLogs("fixture", logFile());
  child.stdout.end();
  child.stderr.end();
  child.emit("close", 1);
  expect(await second.done).toBe(false);
  vi.mocked(spawn).mockImplementationOnce(() => {
    throw new Error("cannot launch reader");
  });
  expect(await followLogs("fixture", logFile()).done).toBe(false);
});
