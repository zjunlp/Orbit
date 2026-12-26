import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { DEFAULT_SAMPLING, loadSampling } from "../src/config/sampling.ts";
import { watch } from "../src/executor/container/watch.ts";
import { UsageHistory } from "../src/executor/history.ts";
import type { ExecutionHost } from "../src/executor/host.ts";
import { startUsage } from "../src/executor/sampling.ts";
import { Redactor } from "../src/lib/redact.ts";
import { Store } from "../src/store/index.ts";

const dirs: string[] = [];
function fixture() {
  const home = mkdtempSync(join(tmpdir(), "orbit-sampling-config-"));
  dirs.push(home);
  return { home, file: join(home, "sampling.json") };
}

afterEach(() => {
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it("only initializes missing per-home settings on daemon startup", () => {
  const { home, file } = fixture();
  const example = JSON.parse(
    readFileSync(new URL("../../../examples/sampling.json", import.meta.url), "utf8"),
  );
  expect(example).toEqual({ runSec: 10, hostSec: 5, gpuSec: 5, historySec: 20 });
  expect(loadSampling(home, false, {})).toEqual(example);
  expect(existsSync(file)).toBe(false);
  expect(loadSampling(home, true, {})).toEqual(example);
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(example);
  const custom = '{"runSec":6,"historySec":0}';
  writeFileSync(file, custom);
  expect(loadSampling(home, true, {})).toEqual({ ...example, runSec: 6, historySec: 0 });
  expect(readFileSync(file, "utf8")).toBe(custom);
});

it("resolves a shared file without creating it and rejects typos, bad periods or unknown keys", () => {
  const { home, file } = fixture();
  const shared = join(home, "shared.json");
  const env = { ORBIT_SAMPLING_FILE: shared };
  expect(() => loadSampling(home, true, env)).toThrow(/ENOENT/);
  expect(() => loadSampling(home, true, { ORBIT_SAMPLING_FILE: "no" })).toThrow(/absolute/);
  for (const [raw, why] of [
    ["{", "valid JSON"],
    ['{"runSec":15}', "runSec"],
    ['{"runSec":20}', "runSec"],
    ['{"hostSec":0}', "hostSec"],
    ['{"gpuSec":1.5}', "gpuSec"],
    ['{"historySec":2147484}', "historySec"],
    ['{"runSecs":12}', "runSecs"],
    ['{"inferenceFile":"file"}', "inferenceFile"],
    ['{"inferenceFile":"/file-\\ud800"}', "inferenceFile"],
    ['{"inferenceFile":"/file-\\u0000"}', "inferenceFile"],
  ] as const) {
    writeFileSync(shared, raw);
    expect(() => loadSampling(home, true, env)).toThrow(why);
  }
  const invalid = Buffer.from('{"inferenceFile":"/private-\xff"}', "latin1");
  writeFileSync(shared, invalid);
  expect(() => loadSampling(home, true, env)).toThrow("expected valid UTF-8");
  expect(readFileSync(shared)).toEqual(invalid);
  writeFileSync(shared, JSON.stringify({ ["private\n".repeat(1000)]: true, other: 3 }));
  expect(() => loadSampling(home, true, env)).toThrow(
    new Error(`${shared}: unknown sampling setting`),
  );
  writeFileSync(
    shared,
    '{"hostSec":2,"gpuSec":9,"historySec":30,"inferenceFile":"/tmp/metrics.json"}',
  );
  expect(loadSampling(home, true, env)).toMatchObject({
    hostSec: 2,
    gpuSec: 9,
    historySec: 30,
    runSec: 10,
  });
  expect(existsSync(file)).toBe(false);
});

it("shares probes across Runs, records means and byte deltas, drains partial windows, and stops while idle", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(1000);
  const host = vi.fn(async () => ({ cpuPct: 20, readBytes: 4 }));
  const gpu = vi.fn(async () => ({ gpu0UtilPct: 40 }));
  const write = vi.fn<(id: string, message: string) => void>();
  const history = new UsageHistory(DEFAULT_SAMPLING, write, () => ({ host, gpu }));
  expect(vi.getTimerCount()).toBe(0);
  history.start("a");
  history.start("b");
  history.record("a", { atMs: 1000, memGiB: 1, readBytes: 3 });
  await vi.advanceTimersByTimeAsync(10000);
  history.record("a", { atMs: 11000, cpus: 0, memGiB: 3, readBytes: 6 });
  expect(write).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(10000);
  expect(host).toHaveBeenCalledTimes(5);
  expect(gpu).toHaveBeenCalledTimes(5);
  expect(write).toHaveBeenCalledTimes(2);
  const [a, b] = write.mock.calls.map(([, msg]) => JSON.parse(msg));
  expect(a).toMatchObject({
    fromMs: 1000,
    toMs: 21000,
    run: {
      values: { cpus: 0, memGiB: 2, readBytes: 9 },
      samples: { cpus: 1, memGiB: 2, readBytes: 2 },
    },
    host: { values: { cpuPct: 20, readBytes: 16 } },
    gpu: { values: { gpu0UtilPct: 40 } },
  });
  expect(b.run).toBeUndefined();
  history.finish("b");
  await vi.advanceTimersByTimeAsync(500);
  history.record("a", { atMs: 21500, memGiB: 4 });
  history.stop();
  expect(JSON.parse(write.mock.calls.at(-1)?.[1] ?? "")).toMatchObject({
    fromMs: 21000,
    toMs: 21500,
    run: { values: { memGiB: 4 } },
  });
  expect(vi.getTimerCount()).toBe(0);
});

it("writes one window of all Runs as one batch and keeps sampling after a failed batch", async () => {
  vi.useFakeTimers();
  const host = vi.fn(async () => ({ cpuPct: 20 }));
  const gpu = vi.fn(async () => ({}));
  const order: string[] = [];
  const write = vi.fn((id: string) => void order.push(id));
  const batch = vi.fn((writes: () => void) => {
    order.push("begin");
    writes();
    order.push("commit");
  });
  const history = new UsageHistory(DEFAULT_SAMPLING, write, () => ({ host, gpu }), batch);
  history.start("a");
  history.start("b");
  await vi.advanceTimersByTimeAsync(DEFAULT_SAMPLING.historySec * 1000);
  expect(order).toEqual(["begin", "a", "b", "commit"]);
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  batch.mockImplementationOnce(() => {
    throw new Error("database is locked");
  });
  await vi.advanceTimersByTimeAsync(DEFAULT_SAMPLING.historySec * 1000);
  expect(error).toHaveBeenCalledWith("orbit: could not record resource samples", expect.any(Error));
  await vi.advanceTimersByTimeAsync(DEFAULT_SAMPLING.historySec * 1000);
  expect(order.slice(-4)).toEqual(["begin", "a", "b", "commit"]);
  history.stop();
  expect(vi.getTimerCount()).toBe(0);
});

function sampleWrites(scope: DisposableStack) {
  vi.useFakeTimers();
  const store = new Store(join(fixture().home, "orbit.db"));
  scope.defer(() => store.close());
  const warning = vi.spyOn(console, "error").mockImplementation(() => {});
  scope.defer(() => warning.mockRestore());
  const history = new UsageHistory(
    DEFAULT_SAMPLING,
    (id, message) => store.addEvent(id, "resource_sample", message),
    () => ({ host: async () => ({}), gpu: async () => ({}) }),
    (writes) => store.tx(writes),
  );
  scope.defer(() => history.stop());
  const ids = ["first", "second", "third"];
  for (const id of ids) history.start(id);
  const record = () => {
    for (const id of ids) history.record(id, { atMs: Date.now(), memGiB: 2 });
  };
  const tick = () => {
    record();
    vi.advanceTimersByTime(DEFAULT_SAMPLING.historySec * 1000);
  };
  const rows = () =>
    store.db
      .prepare("SELECT run_id FROM events ORDER BY seq")
      .all()
      .map((r) => r.run_id);
  return { db: store.db, warning, history, record, tick, rows };
}

it("reports a full database once across windows, partial drains and shutdown", () => {
  using scope = new DisposableStack();
  const { db, warning, history, tick, record, rows } = sampleWrites(scope);
  db.exec(`CREATE TABLE overflow (payload BLOB);
    CREATE TRIGGER no_space BEFORE INSERT ON events
    BEGIN INSERT INTO overflow VALUES (zeroblob(1000000)); END;`);
  db.exec(`PRAGMA max_page_count = ${db.prepare("PRAGMA page_count").get()?.page_count}`);
  tick();
  tick();
  record();
  history.finish("first");
  history.stop();
  expect(rows()).toEqual([]);
  expect(warning).toHaveBeenCalledOnce();
  expect(warning.mock.calls[0]?.[1]).toMatchObject({ errcode: 13 });
  expect(vi.getTimerCount()).toBe(0);
  db.exec("PRAGMA max_page_count=100000; DROP TRIGGER no_space");
  history.start("first");
  tick();
  expect(rows()).toEqual(["first"]);
});

it("keeps writing other Runs when one sample repeatedly fails", () => {
  using scope = new DisposableStack();
  const { db, tick, rows, warning } = sampleWrites(scope);
  db.exec(`CREATE TRIGGER reject_sample BEFORE INSERT ON events WHEN NEW.run_id = 'second'
    BEGIN SELECT RAISE(ABORT, 'rejected sample'); END;`);
  tick();
  tick();
  expect(warning).toHaveBeenCalledOnce();
  expect(rows()).toEqual(["first", "third", "first", "third"]);
  db.exec("DROP TRIGGER reject_sample");
  tick();
  expect(rows().slice(4)).toEqual(["first", "second", "third"]);
});

it("resets a failed commit warning only after a nonempty window commits", () => {
  using scope = new DisposableStack();
  const { db, tick, rows, warning } = sampleWrites(scope);
  db.exec(`PRAGMA foreign_keys = ON;
    CREATE TABLE target (id INTEGER PRIMARY KEY);
    CREATE TABLE deferred (id INTEGER REFERENCES target(id) DEFERRABLE INITIALLY DEFERRED);
    CREATE TRIGGER check_commit AFTER INSERT ON events
    BEGIN INSERT INTO deferred VALUES (1); END;`);
  tick();
  vi.advanceTimersByTime(DEFAULT_SAMPLING.historySec * 1000);
  tick();
  expect(warning).toHaveBeenCalledOnce();
  expect(rows()).toEqual([]);
  db.exec("INSERT INTO target VALUES (1)");
  tick();
  expect(rows()).toEqual(["first", "second", "third"]);
  db.exec("DELETE FROM deferred; DELETE FROM target");
  tick();
  expect(warning).toHaveBeenCalledTimes(2);
  expect(rows()).toEqual(["first", "second", "third"]);
});

it("honors independent clocks and skips overlapping probes and empty windows", async () => {
  vi.useFakeTimers();
  const slow = Promise.withResolvers<Record<string, number>>();
  const host = vi.fn(() => slow.promise);
  const gpu = vi.fn(async () => {
    throw Error("unavailable");
  });
  const write = vi.fn();
  const history = new UsageHistory(
    { ...DEFAULT_SAMPLING, hostSec: 2, gpuSec: 4, historySec: 6 },
    write,
    () => ({ host, gpu }),
  );
  history.start("a");
  await vi.advanceTimersByTimeAsync(6500);
  expect(host).toHaveBeenCalledTimes(1);
  expect(gpu).toHaveBeenCalledTimes(2);
  expect(write).not.toHaveBeenCalled();
  slow.resolve({ cpuPct: 20 });
  await vi.advanceTimersByTimeAsync(1000);
  history.finish("a");
  expect(write).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it("releases node and Run timers if log reattachment fails before normal cleanup", async () => {
  vi.useFakeTimers();
  const { home } = fixture();
  const root = join(home, "fixture");
  writeFileSync(root, "an unrelated file where the stored Run directory was expected");
  const samplers = new Map();
  const host = vi.fn(async () => ({ memUsedGiB: 1 }));
  const ctx = {
    samplers,
    store: { getRun: () => null },
    usageHistory: new UsageHistory(DEFAULT_SAMPLING, vi.fn(), () => ({
      host,
      gpu: async () => ({}),
    })),
    cgroupDirs: new Map([["fixture", "/no-such-fixture-cgroup"]]),
    mustGet: () => ({ services: [] }),
    control: () => ({}),
    redactor: () => new Redactor([]),
    paths: { runs: home },
    dirs: () => ({ root, log: join(root, "log.txt") }),
  } as unknown as ExecutionHost;
  await expect(watch(ctx, "fixture", "fixture", true)).rejects.toThrow(/accessible directory/);
  expect(samplers.size).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
  expect(host).toHaveBeenCalledTimes(1);
});

it("uses custom Run periods without history and never starts after shutdown", async () => {
  vi.useFakeTimers();
  const targets = vi.fn(async () => ({ group: null, cgroups: [], gpus: false }));
  const ctx = {
    samplers: new Map(),
    store: { getRun: () => null },
    usageMs: 7000,
  } as unknown as ExecutionHost;
  const dispose = startUsage(ctx, "r", targets);
  await vi.advanceTimersByTimeAsync(13999);
  expect(targets).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(targets).toHaveBeenCalledTimes(3);
  dispose?.();
  startUsage({ ...ctx, stopped: true }, "r", targets);
  expect(ctx.samplers.size).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});
