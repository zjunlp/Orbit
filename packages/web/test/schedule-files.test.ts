import { gunzipSync, gzipSync } from "node:zlib";
import type { ScheduleTrace } from "@zjunlp/orbit/contracts";
import { expect, it } from "vitest";
import { readScheduleFile, scheduleBlob } from "../src/pages/schedule/files.ts";

const trace: ScheduleTrace = {
  format: "orbit.schedule",
  version: 3,
  title: "任务 · gzip",
  startMs: 0,
  endMs: 100,
  runs: [],
};
const text = JSON.stringify(trace);
const bytes = Buffer.byteLength(text);
const signal = new AbortController().signal;

it("round trips plain and gzipped snapshots with an inclusive UTF-8 byte limit", async () => {
  for (const gzip of [false, true]) {
    const blob = await scheduleBlob(trace, gzip);
    expect(blob.type).toBe(gzip ? "application/gzip" : "application/json");
    if (gzip) expect(gunzipSync(await blob.arrayBuffer()).toString()).toBe(text);
    const file = new File([blob], gzip ? "file.json.gz" : "file.json");
    expect(await readScheduleFile(file, signal, bytes)).toEqual(trace);
    await expect(readScheduleFile(file, signal, bytes - 1)).rejects.toThrow(
      /--from-ms and --to-ms/,
    );
  }
});

it("caps the expanded payload while processing multiple chunks regardless of filename", async () => {
  const compressed = gzipSync(" ".repeat(600_000) + text);
  const file = new File([compressed], "no-extension");
  expect(file.size).toBeLessThan(10_000);
  await expect(readScheduleFile(file, signal, 100_000)).rejects.toThrow(/256 MiB/);
  expect(await readScheduleFile(file, signal)).toEqual(trace);
});

it("reports truncated gzip, invalid JSON and cancellation separately", async () => {
  const file = new File([gzipSync(text).subarray(0, -4)], "trace.json.gz");
  await expect(readScheduleFile(file, signal)).rejects.toThrow(/gzip/);
  await expect(readScheduleFile(new File(["{"], "trace.json"), signal)).rejects.toThrow(
    SyntaxError,
  );
  await expect(readScheduleFile(file, AbortSignal.abort())).rejects.toMatchObject({
    name: "AbortError",
  });
});
