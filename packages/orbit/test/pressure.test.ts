import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { ioSignals, parseIoPressure, readPressure } from "../src/resources/pressure.ts";

const now = 100_000;
const snapshot = { observedAtMs: now, waiting: 0, latencyMs: 3.5 };
const roots: string[] = [];

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "orbit-pressure-"));
  roots.push(root);
  return join(root, "gateway");
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it("uses only Linux I/O PSI some avg10 and preserves unknown readings", () => {
  expect(parseIoPressure("full avg10=1.00\nsome avg10=2.40 avg60=1.00\n")).toBe(2.4);
  expect(parseIoPressure("some avg10=0.00")).toBe(0);
  for (const text of ["", "full avg10=5", "some avg10=-1", "some avg10=101", "some avg10=1%"])
    expect(parseIoPressure(text)).toBeUndefined();
});

it("distinguishes an absent gateway from a stale one and exports only fresh signals", async () => {
  const path = fixture();
  const { ioPct, ...disabled } = await readPressure(now);
  expect(disabled).toEqual({});
  if (ioPct !== undefined) expect(ioPct).toBeGreaterThanOrEqual(0);
  expect(await readPressure(now, path)).toMatchObject({ stale: true });
  writeFileSync(path, JSON.stringify({ ...snapshot, extra: "internal" }));
  for (const t of [now, now + 30_000]) {
    const { ioPct: _io, ...signals } = await readPressure(t, path);
    expect(signals).toEqual({ waiting: 0, latencyMs: 3.5 });
  }
  for (const t of [now - 1, now + 30_001]) {
    const { ioPct: _io, ...signals } = await readPressure(t, path);
    expect(signals).toEqual({ stale: true });
  }
});

it("treats partial, malformed and oversized snapshots as stale", async () => {
  const path = fixture();
  for (const text of [
    "",
    "{",
    "{}",
    JSON.stringify({ ...snapshot, observedAtMs: String(now) }),
    JSON.stringify({ ...snapshot, waiting: -1 }),
    JSON.stringify({ ...snapshot, waiting: 1.5 }),
    JSON.stringify({ ...snapshot, latencyMs: 0 }),
    JSON.stringify({ ...snapshot, latencyMs: "3" }),
    JSON.stringify(snapshot) + " ".repeat(64 * 1024),
  ]) {
    writeFileSync(path, text);
    const { ioPct: _io, ...signals } = await readPressure(now, path);
    expect(signals).toEqual({ stale: true });
  }
});

it("rejects symlinks and named pipes without waiting for a writer", async () => {
  const path = fixture();
  writeFileSync(path, JSON.stringify(snapshot));
  symlinkSync(path, `${path}.link`);
  execFileSync("mkfifo", [`${path}.fifo`]);
  for (const other of [`${path}.link`, `${path}.fifo`])
    expect(await readPressure(now, other)).toMatchObject({ stale: true });
});

it("v2 keeps queue pressure when the latency series is absent, invalid or older", async () => {
  const path = fixture();
  for (const latency of [
    {},
    { latencyMs: -1 },
    { latencyMs: 15, latencyAtMs: now - 30_001 },
    { latencyMs: 15, latencyAtMs: now + 1 },
  ]) {
    writeFileSync(path, JSON.stringify({ observedAtMs: now, waiting: 3, ...latency }));
    const signals = await readPressure(now, path, 2);
    expect(signals).toMatchObject({ waiting: 3, queueAgeMs: 0, latencyStale: true });
    expect(signals.latencyMs).toBeUndefined();
    expect(signals.stale).toBeUndefined();
  }
  writeFileSync(
    path,
    JSON.stringify({ ...snapshot, observedAtMs: now - 40_000, latencyAtMs: now }),
  );
  const stale = await readPressure(now, path, 2);
  expect(stale).toMatchObject({ stale: true, latencyMs: 3.5 });
  expect(stale.waiting).toBeUndefined();
});

it("v2 accepts only bounded rolling coverage and retains the safe file reader", async () => {
  const path = fixture();
  const rolling = { windowMs: 60_000, queueCoverageMs: 55_000, queuePeak: 2, requests: 24 };
  const group = { latencySamples: 18, latencyGroup: "small-1" };
  writeFileSync(path, JSON.stringify({ ...snapshot, ...rolling, ...group }));
  expect(await readPressure(now, path, 2)).toMatchObject({
    ...rolling,
    ...group,
    waiting: 0,
    latencyMs: 3.5,
  });
  expect((await readPressure(now, path)).queueCoverageMs).toBeUndefined();
  writeFileSync(path, JSON.stringify({ ...snapshot, ...rolling, queueCoverageMs: 61_000 }));
  expect((await readPressure(now, path, 2)).queueCoverageMs).toBeUndefined();
  symlinkSync(path, `${path}.link`);
  expect(await readPressure(now, `${path}.link`, 2)).toMatchObject({
    stale: true,
    latencyStale: true,
  });
  writeFileSync(path, JSON.stringify(snapshot) + " ".repeat(65_536));
  expect(await readPressure(now, path, 2)).toMatchObject({ stale: true, latencyStale: true });
});

it("v3 preserves fresh queue readings without requiring grouped latency", async () => {
  const path = fixture();
  writeFileSync(path, JSON.stringify(snapshot));
  expect(await readPressure(now + 500, path, 3)).toMatchObject({
    waiting: 0,
    latencyMs: 3.5,
    queueAgeMs: 500,
  });
  writeFileSync(path, JSON.stringify({ observedAtMs: now, waiting: 3 }));
  expect(await readPressure(now + 500, path, 3)).toMatchObject({ waiting: 3, latencyStale: true });
  expect(await readPressure(now + 30_001, path, 3)).toMatchObject({ stale: true });
});

it("v4 reads independent PSI fields and leaves unavailable samples unknown", async () => {
  const text = "some avg10=22.00 avg60=16.50 avg300=12.34 total=9\nfull avg10=2.25 avg60=1.00\n";
  expect(ioSignals(text)).toEqual({ ioPct: 22 });
  expect(ioSignals(text, true)).toEqual({ ioPct: 22, ioAvg60Pct: 16.5, ioFullPct: 2.25 });
  expect(ioSignals("some avg10=22 avg60=102\nfull avg10=-2 avg60=5", true)).toEqual({ ioPct: 22 });
  expect(ioSignals("some avg10=bogus\nfull avg10=20 avg60=30", true)).toEqual({ ioFullPct: 20 });
  const path = fixture();
  writeFileSync(path, JSON.stringify(snapshot));
  expect(await readPressure(now, path, 4)).toMatchObject({
    waiting: 0,
    latencyAtMs: now,
    latencyMs: 3.5,
  });
});

const shared = {
  ...snapshot,
  waiting: 3,
  windowMs: 60_000,
  queueCoverageMs: 52_000,
  queuePeak: 4,
  requests: 12,
};
const attributed = { localWaiting: 1, queuedMs: 26_000, localQueuedMs: 3_000, localRequests: 5 };

it("v5 reads fresh scoped counters only on opt-in and keeps zero distinct from unknown", async () => {
  const path = fixture();
  writeFileSync(path, JSON.stringify({ ...shared, ...attributed }));
  const fresh = await readPressure(now + 30_000, path, 5);
  expect(fresh).toMatchObject({
    ...attributed,
    queueAtMs: now,
    queueAgeMs: 30_000,
    waiting: 3,
    queuePeak: 4,
    requests: 12,
    latencyAtMs: now,
  });
  for (const version of [undefined, 2, 3, 4] as const) {
    const legacy = await readPressure(now, path, version);
    expect(legacy.waiting).toBe(3);
    for (const key of Object.keys(attributed)) expect(legacy).not.toHaveProperty(key);
  }
  writeFileSync(path, JSON.stringify({ ...shared, running: 9 }));
  const unknown = await readPressure(now, path, 5);
  for (const key of Object.keys(attributed)) expect(unknown).not.toHaveProperty(key);
  const zero = { localWaiting: 0, queuedMs: 0, localQueuedMs: 0, localRequests: 0 };
  writeFileSync(
    path,
    JSON.stringify({ ...shared, waiting: 0, queuePeak: 0, requests: 0, ...zero }),
  );
  expect(await readPressure(now, path, 5)).toMatchObject(zero);
});

it("v5 separates fresh point ownership from rolling coverage and independent latency age", async () => {
  const path = fixture();
  writeFileSync(path, JSON.stringify({ observedAtMs: now, waiting: 3, ...attributed }));
  const point = await readPressure(now, path, 5);
  expect(point).toMatchObject({ waiting: 3, localWaiting: 1, latencyStale: true });
  for (const key of ["queuedMs", "localQueuedMs", "localRequests"])
    expect(point).not.toHaveProperty(key);
  for (const observedAtMs of [now - 30_001, now + 1]) {
    writeFileSync(
      path,
      JSON.stringify({ ...shared, ...attributed, observedAtMs, latencyAtMs: now }),
    );
    const stale = await readPressure(now, path, 5);
    expect(stale).toMatchObject({ stale: true, latencyMs: 3.5, latencyAtMs: now });
    for (const key of ["waiting", "queuePeak", "requests", ...Object.keys(attributed)])
      expect(stale).not.toHaveProperty(key);
  }
});

it("v5 ignores inconsistent local counts without erasing valid shared pressure", async () => {
  const path = fixture();
  for (const value of [-1, 0.25, "1", null, Number.MAX_SAFE_INTEGER + 1, 26_001]) {
    writeFileSync(
      path,
      JSON.stringify({
        ...shared,
        queuedMs: 26_000,
        localWaiting: value,
        localRequests: value,
        localQueuedMs: value,
      }),
    );
    const signals = await readPressure(now, path, 5);
    expect(signals).toMatchObject({ waiting: 3, queuePeak: 4, requests: 12, queuedMs: 26_000 });
    for (const key of ["localWaiting", "localRequests", "localQueuedMs"])
      expect(signals).not.toHaveProperty(key);
  }
  writeFileSync(
    path,
    JSON.stringify({
      ...shared,
      ...attributed,
      localWaiting: 3,
      queuedMs: 52_000,
      localQueuedMs: 52_000,
      localRequests: 12,
    }),
  );
  expect(await readPressure(now, path, 5)).toMatchObject({
    localWaiting: 3,
    queuedMs: 52_000,
    localQueuedMs: 52_000,
    localRequests: 12,
  });
});

it("v5 requires bounded positive coverage and a compatible peak to report queue duration", async () => {
  const path = fixture();
  for (const invalid of [
    { queueCoverageMs: 60_001 },
    { queueCoverageMs: 0, queuedMs: 0, localQueuedMs: 0 },
    { queueCoverageMs: undefined },
    { queuePeak: 0 },
    { queuePeak: undefined },
    { queuePeak: -1 },
    { queuedMs: -1 },
    { queuedMs: 52_001 },
    { queuedMs: undefined },
  ]) {
    writeFileSync(path, JSON.stringify({ ...shared, ...attributed, ...invalid }));
    const signals = await readPressure(now, path, 5);
    expect(signals).toMatchObject({ waiting: 3, localWaiting: 1 });
    expect(signals.queuedMs).toBeUndefined();
    expect(signals.localQueuedMs).toBeUndefined();
  }
  writeFileSync(path, JSON.stringify({ ...shared, ...attributed, requests: undefined }));
  const partial = await readPressure(now, path, 5);
  expect(partial).toMatchObject({ localQueuedMs: 3_000, queuedMs: 26_000, queuePeak: 4 });
  expect(partial.localRequests).toBeUndefined();
});
