import {
  appendFileSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import fs, { type FileHandle } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it, vi } from "vitest";
import { Metrics } from "../src/contracts/index.ts";
import {
  MAX_METRIC_LINE_BYTES,
  MAX_METRIC_SERIES,
  MAX_TOTAL_METRIC_POINTS,
  readMetrics,
} from "../src/records/index.ts";

const dir = mkdtempSync(join(tmpdir(), "orbit-metrics-read-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const file = (name: string, text: string) => {
  const path = join(dir, name);
  writeFileSync(path, text);
  return path;
};

it("keeps absent files distinct from unavailable or non-regular sources", async () => {
  expect(await readMetrics(join(dir, "missing"))).toEqual({
    series: [],
    summary: {},
    invalidLines: 0,
  });
  const path = file("not-directory", "{}");
  await expect(readMetrics(join(path, "child"))).rejects.toMatchObject({ code: "ENOTDIR" });
  await expect(readMetrics(dir)).rejects.toThrow("regular file");
  symlinkSync(path, join(dir, "link"));
  await expect(readMetrics(join(dir, "link"))).rejects.toMatchObject({ code: "ELOOP" });
});

it("reports bounded line diagnostics without copying raw data, and uses physical line numbers", async () => {
  const path = file(
    "invalid",
    '\nsecret-invalid-line\n[]\n{"step":1e999,"loss":1}\nnull\n{\nno\n{"loss":0.25}\n',
  );
  const result = Metrics.parse(await readMetrics(path));
  expect(result).toMatchObject({
    invalidLines: 6,
    summary: { loss: 0.25 },
    series: [{ key: "loss", points: [[8, 0.25]] }],
  });
  expect(result.invalidSamples).toEqual([
    { line: 2, reason: "json" },
    { line: 3, reason: "object" },
    { line: 4, reason: "step" },
    { line: 5, reason: "object" },
    { line: 6, reason: "json" },
  ]);
  expect(JSON.stringify(result)).not.toContain("secret-invalid-line");
});

it("withholds collecting tails until newline, but accepts a sealed last JSON object", async () => {
  const path = file("partial", '{"step":1,"loss":1}\n{"step":2,"loss":');
  expect(await readMetrics(path, { live: true })).toMatchObject({
    summary: { loss: 1 },
    invalidLines: 0,
    pendingLine: true,
  });
  appendFileSync(path, "0.5}");
  expect(await readMetrics(path, { live: true })).toMatchObject({
    summary: { loss: 1 },
    pendingLine: true,
  });
  expect(await readMetrics(path)).toMatchObject({ summary: { loss: 0.5 }, invalidLines: 0 });
  appendFileSync(path, "\n");
  const result = await readMetrics(path, { live: true });
  expect(result).toMatchObject({ summary: { loss: 0.5 }, invalidLines: 0 });
  expect(result.pendingLine).toBeUndefined();
  expect(await readMetrics(file("sealed-invalid", "{"))).toMatchObject({
    invalidLines: 1,
    invalidSamples: [{ line: 1, reason: "json" }],
  });
});

it("recovers after oversized lines and preserves split UTF-8 and CRLF records", async () => {
  const leading = " ".repeat(65536 - 3);
  const path = file(
    "oversized",
    `${leading}{"中文":2}\r\n${"x".repeat(MAX_METRIC_LINE_BYTES + 1)}\n{"中文":3}\r\n`,
  );
  expect(Metrics.parse(await readMetrics(path))).toMatchObject({
    invalidLines: 1,
    oversizedLines: 1,
    invalidSamples: [{ line: 2, reason: "size" }],
    summary: { 中文: 3 },
    series: [
      {
        key: "中文",
        points: [
          [1, 2],
          [3, 3],
        ],
      },
    ],
  });
  const tail = file("oversized-tail", "x".repeat(MAX_METRIC_LINE_BYTES + 1));
  expect(await readMetrics(tail, { live: true })).toMatchObject({
    invalidLines: 0,
    pendingLine: true,
  });
  expect(await readMetrics(tail)).toMatchObject({ invalidLines: 1, oversizedLines: 1 });
});

it("bounds curve memory while retaining the first/latest point, exact extrema and full count", async () => {
  const count = 12001;
  const path = file(
    "sampled",
    Array.from({ length: count }, (_, step) =>
      JSON.stringify({
        step,
        loss: step === 1 ? -9876 : step === 3 ? 9876 : step / count,
      }),
    ).join("\n"),
  );
  const result = Metrics.parse(await readMetrics(path));
  const series = result.series[0];
  expect(series?.points.length).toBeLessThanOrEqual(5000);
  expect(series).toMatchObject({ totalPoints: count, min: -9876, max: 9876 });
  expect(series?.points[0]).toEqual([0, 0]);
  expect(series?.points.at(-1)).toEqual([count - 1, (count - 1) / count]);
  expect(series?.points.some(([step]) => step === 1 || step === 3)).toBe(false);
  expect(result.summary.loss).toBe((count - 1) / count);
});

it.each([4999, 5000, 5001])(
  "keeps all small-file points and enforces the 5000 point limit (%i)",
  async (count) => {
    const path = file(
      `boundary-${count}`,
      Array.from({ length: count }, (_, step) => JSON.stringify({ step, value: step })).join("\n"),
    );
    const series = (await readMetrics(path)).series[0];
    expect(series?.points.length).toBeLessThanOrEqual(5000);
    expect(series?.points.at(-1)).toEqual([count - 1, count - 1]);
    if (count <= 5000) {
      expect(series?.points.length).toBe(count);
      expect(series?.totalPoints).toBeUndefined();
    } else expect(series?.totalPoints).toBe(count);
  },
);

it("bounds aggregate points when many metric names appear after existing curves fill", async () => {
  const before = Array.from({ length: 5100 }, (_, step) => JSON.stringify({ step, first: step }));
  const after = Array.from({ length: 2001 }, (_, step) =>
    JSON.stringify({
      step,
      ...Object.fromEntries(Array.from({ length: 100 }, (_, key) => [`metric-${key}`, step + key])),
    }),
  );
  const result = Metrics.parse(
    await readMetrics(file("many-curves", [...before, ...after].join("\n"))),
  );
  expect(result.series.reduce((sum, s) => sum + s.points.length, 0)).toBeLessThanOrEqual(
    MAX_TOTAL_METRIC_POINTS,
  );
  expect(result.series).toHaveLength(101);
  expect(result.series.find((s) => s.key === "first")).toMatchObject({
    totalPoints: 5100,
    min: 0,
    max: 5099,
  });
  expect(result.series.find((s) => s.key === "metric-99")).toMatchObject({
    totalPoints: 2001,
    min: 99,
    max: 2099,
  });
  expect(result.summary).toMatchObject({ first: 5099, "metric-99": 2099 });
});

it("reports unsupported numeric values without losing updates to accepted keys", async () => {
  const keys = Object.fromEntries(
    Array.from({ length: MAX_METRIC_SERIES + 1 }, (_, i) => [`key-${i}`, i]),
  );
  const path = file(
    "limited",
    JSON.stringify(keys) +
      '\n{"key-0":4,"extra":5,"__proto__":7,"overflow":1e999}\n' +
      JSON.stringify({ ["x".repeat(1025)]: 1 }),
  );
  const result = Metrics.parse(await readMetrics(path));
  expect(result.series).toHaveLength(MAX_METRIC_SERIES);
  expect(result.omittedValues).toBe(5);
  expect(result.invalidLines).toBe(0);
  expect(result.summary["key-0"]).toBe(4);
  expect(Object.hasOwn(result.summary, "__proto__")).toBe(false);
  expect(result.series.some((s) => s.key === "__proto__")).toBe(false);
});

async function instrument(path: string, run: (handle: FileHandle) => Promise<void>) {
  const handle = await fs.open(path, "r");
  const open = vi.spyOn(fs, "open").mockResolvedValue(handle);
  syncBuiltinESMExports();
  try {
    await run(handle);
    expect(handle.fd).toBe(-1);
  } finally {
    open.mockRestore();
    syncBuiltinESMExports();
    await handle.close();
  }
}

it("reads only the initial file extent even when the producer appends during the read", async () => {
  const path = file("growing", '{"value":1}\n');
  await instrument(path, async (handle) => {
    const original = handle.read.bind(handle);
    vi.spyOn(handle, "read").mockImplementationOnce((...args: Parameters<typeof original>) => {
      appendFileSync(path, '{"value":2}\n');
      return original(...args);
    });
    expect((await readMetrics(path)).summary).toEqual({ value: 1 });
  });
  expect((await readMetrics(path)).summary).toEqual({ value: 2 });
});

it("reports truncation during a read instead of returning a misleading partial success", async () => {
  const path = file("shrinking", '{"value":1}\n');
  await instrument(path, async (handle) => {
    const original = handle.read.bind(handle);
    vi.spyOn(handle, "read").mockImplementationOnce((...args: Parameters<typeof original>) => {
      truncateSync(path, 0);
      return original(...args);
    });
    await expect(readMetrics(path)).rejects.toThrow("shortened");
  });
});

it("stops cancelled consumers and always closes the descriptor", async () => {
  const path = file("aborted", '{"value":1}\n');
  const controller = new AbortController();
  await instrument(path, async (handle) => {
    const original = handle.read.bind(handle);
    vi.spyOn(handle, "read").mockImplementationOnce(
      async (...args: Parameters<typeof original>) => {
        const result = await original(...args);
        controller.abort(new Error("fixture cancellation"));
        return result;
      },
    );
    await expect(readMetrics(path, { signal: controller.signal })).rejects.toThrow(
      "fixture cancellation",
    );
  });
  await expect(readMetrics(path, { signal: controller.signal })).rejects.toThrow(
    "fixture cancellation",
  );
});

it("continues decoding legacy metrics without additive diagnostics or sampling metadata", () => {
  const legacy = {
    series: [{ key: "loss", points: [[1, 0.5]] }],
    summary: { loss: 0.5 },
    invalidLines: 0,
  };
  expect(Metrics.parse(legacy)).toEqual(legacy);
});
