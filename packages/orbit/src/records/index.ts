import { createHash } from "node:crypto";
import { type BigIntStats, constants } from "node:fs";
import { type FileHandle, lstat, open, opendir, readdir, realpath } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { pipeline, Readable } from "node:stream";
import { ArtifactQuery, type Artifacts, type LogChunk, type Metrics } from "../contracts/index.ts";
import { StorageUnavailable } from "../lib/errors.ts";
import { type Redactor, safeUtf8End } from "../lib/redact.ts";

export const MAX_LOG_CHUNK = 1024 * 1024;
const MAX_DIFF_BYTES = 5 * 1024 * 1024;
const MAX_ARTIFACTS = 2000;
const MAX_POINTS_PER_SERIES = 5000;
export const MAX_METRIC_LINE_BYTES = 1024 * 1024;
export const MAX_METRIC_SERIES = 1000;
export const MAX_TOTAL_METRIC_POINTS = 100_000;
const MAX_METRIC_KEY_LENGTH = 1024;

/** Stable while the same log grows, including across remote placement retries. */
export function logIdentity(source: BigIntStats): string {
  return `${source.dev}:${source.ino}:${source.birthtimeNs}`;
}

/** Inspect the actual file to be read. A missing record is normal before a Run writes it. */
export async function openRecordFile(file: string, kind: "log" | "metrics" | "diff") {
  const handle = await open(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    if (error.code === "ELOOP")
      throw Object.assign(new Error(`${kind} source cannot be a symbolic link`), {
        code: error.code,
      });
    throw error;
  });
  if (!handle) return null;
  try {
    const source = await handle.stat({ bigint: true });
    if (!source.isFile()) throw new Error(`${kind} source must be a regular file`);
    return { handle, source, size: Number(source.size) };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

/** Read a log window, allowing at least one complete character. A negative offset reads the tail. */
export async function readLog(
  file: string,
  offset: number,
  limit: number,
  terminal: boolean,
  redactor?: Redactor,
  cursor: { expectedRevision?: string; generation?: number } = {},
): Promise<LogChunk> {
  const record = await openRecordFile(file, "log");
  try {
    const source = record?.source;
    const revision = createHash("sha256")
      .update(`${cursor.generation ?? 0}:${source ? logIdentity(source) : "missing"}`)
      .digest("hex");
    const size = record?.size ?? 0;
    const reset =
      (cursor.expectedRevision !== undefined && cursor.expectedRevision !== revision) ||
      offset > size;
    if (!record || size === 0)
      return { offset: 0, next: 0, size, text: "", eof: terminal, revision, reset };
    const chunk = await readLogHandle(
      record.handle,
      size,
      reset ? 0 : offset,
      limit,
      terminal,
      redactor,
    );
    return { ...chunk, revision, reset };
  } finally {
    await record?.handle.close();
  }
}

async function readLogHandle(
  fh: FileHandle,
  size: number,
  offset: number,
  limit: number,
  terminal: boolean,
  redactor?: Redactor,
): Promise<LogChunk> {
  const len = Math.min(Math.max(1, limit), MAX_LOG_CHUNK);
  let start = offset < 0 ? Math.max(0, size + offset) : Math.min(offset, size);
  const context = Math.max(0, (redactor?.maxLength ?? 0) - 1);
  const end = Math.min(terminal ? size : Math.max(0, size - context), start + len);
  let text = "";
  if (end > start) {
    const readStart = Math.max(0, start - context);
    const buf = Buffer.alloc(Math.min(size, Math.max(start + 4, end) + context) - readStart);
    const { bytesRead } = await fh.read(buf, 0, buf.length, readStart);
    // Never split a UTF-8 sequence: trim a partial trailing character, and skip a partial leading one.
    let from = start - readStart;
    const available = Math.max(from, bytesRead - (terminal ? 0 : context));
    let to = Math.min(end - readStart, available);
    if (offset < 0 && start > 0) {
      const nl = buf.indexOf(10, from);
      if (nl >= 0 && nl < to - 1) from = nl + 1;
    }
    while (from < to && ((buf[from] ?? 0) & 0xc0) === 0x80) from++;
    // A one-byte request on a multi-byte character must not stall at the same cursor forever.
    while (to > from && (!terminal || readStart + to < size)) {
      const complete = from + safeUtf8End(buf.subarray(from, to));
      if (complete > from || to >= available || to - from >= 4) {
        to = complete;
        break;
      }
      to++;
    }
    text = redactor
      ? redactor.applyWindow(buf.subarray(0, bytesRead), from, to)
      : buf.subarray(from, to).toString("utf8");
    start = readStart + from;
    return {
      offset: start,
      next: start + (to - from),
      size,
      text,
      eof: terminal && start + (to - from) >= size,
    };
  }
  return { offset: start, next: start, size, text, eof: terminal && start >= size };
}

type MetricPoint = [number, number];
interface SampledMetric {
  points: MetricPoint[];
  stride: number;
  count: number;
  last: MetricPoint;
  min: number;
  max: number;
}

function fitMetric(series: SampledMetric, capacity: number): void {
  while (series.points.length + (series.points.at(-1) === series.last ? 0 : 1) > capacity) {
    series.points = series.points.filter((_, i) => i % 2 === 0);
    series.stride *= 2;
  }
}

/** Read the initial byte extent with bounded line buffers and online curve sampling. */
export async function readMetrics(
  file: string,
  options: { live?: boolean; signal?: AbortSignal } = {},
): Promise<Metrics> {
  options.signal?.throwIfAborted();
  const out: Metrics = { series: [], summary: {}, invalidLines: 0 };
  const record = await openRecordFile(file, "metrics");
  if (!record) return out;
  const { handle: fh, size } = record;
  try {
    const series = new Map<string, SampledMetric>();
    let capacity = MAX_POINTS_PER_SERIES;
    let line = 0;
    const invalid = (reason: NonNullable<Metrics["invalidSamples"]>[number]["reason"]) => {
      out.invalidLines++;
      out.invalidSamples ??= [];
      const samples = out.invalidSamples;
      if (samples.length < 5) samples.push({ line, reason });
      if (reason === "size") out.oversizedLines = (out.oversizedLines ?? 0) + 1;
    };
    const parse = (raw: string) => {
      if (!raw.trim()) return;
      let obj: unknown;
      try {
        obj = JSON.parse(raw);
      } catch {
        invalid("json");
        return;
      }
      if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
        invalid("object");
        return;
      }
      const rec = obj as Record<string, unknown>;
      const step = typeof rec.step === "number" ? rec.step : line;
      if (!Number.isFinite(step)) {
        invalid("step");
        return;
      }
      for (const [key, value] of Object.entries(rec)) {
        if (key === "step" || typeof value !== "number") continue;
        let current = series.get(key);
        if (
          !Number.isFinite(value) ||
          key === "__proto__" ||
          key.length > MAX_METRIC_KEY_LENGTH ||
          (!current && series.size === MAX_METRIC_SERIES)
        ) {
          out.omittedValues = (out.omittedValues ?? 0) + 1;
          continue;
        }
        const point: MetricPoint = [step, value];
        if (!current) {
          current = { points: [], stride: 1, count: 0, last: point, min: value, max: value };
          series.set(key, current);
          const nextCapacity = Math.min(
            MAX_POINTS_PER_SERIES,
            Math.floor(MAX_TOTAL_METRIC_POINTS / series.size),
          );
          if (nextCapacity < capacity) {
            capacity = nextCapacity;
            for (const item of series.values()) fitMetric(item, capacity);
          }
        }
        if (current.count % current.stride === 0) current.points.push(point);
        current.count++;
        current.last = point;
        current.min = Math.min(current.min, value);
        current.max = Math.max(current.max, value);
        fitMetric(current, capacity);
      }
    };
    const buffer = Buffer.alloc(64 * 1024);
    let parts: Buffer[] = [];
    let lineBytes = 0;
    const append = (part: Buffer) => {
      lineBytes += part.length;
      if (lineBytes > MAX_METRIC_LINE_BYTES) parts = [];
      else if (part.length) parts.push(Buffer.from(part));
    };
    const finish = () => {
      line++;
      if (lineBytes > MAX_METRIC_LINE_BYTES) invalid("size");
      else parse(Buffer.concat(parts, lineBytes).toString("utf8"));
      parts = [];
      lineBytes = 0;
    };
    for (let offset = 0; offset < size; ) {
      options.signal?.throwIfAborted();
      const { bytesRead } = await fh.read(
        buffer,
        0,
        Math.min(buffer.length, size - offset),
        offset,
      );
      options.signal?.throwIfAborted();
      if (!bytesRead) throw new Error("metrics source shortened during read; retry");
      offset += bytesRead;
      let start = 0;
      while (start < bytesRead) {
        const newline = buffer.indexOf(10, start);
        if (newline < 0 || newline >= bytesRead) {
          append(buffer.subarray(start, bytesRead));
          break;
        }
        append(buffer.subarray(start, newline));
        finish();
        start = newline + 1;
      }
    }
    if (lineBytes) {
      if (options.live) out.pendingLine = true;
      else finish();
    }
    options.signal?.throwIfAborted();
    for (const [key, value] of [...series].sort(([a], [b]) => a.localeCompare(b))) {
      if (value.points.at(-1) !== value.last) value.points.push(value.last);
      out.series.push({
        key,
        points: value.points,
        ...(value.count > value.points.length
          ? {
              totalPoints: value.count,
              min: value.min,
              max: value.max,
            }
          : {}),
      });
      out.summary[key] = value.last[1];
    }
    return out;
  } finally {
    await fh.close();
  }
}

/** Keep every k-th point plus the last one; enough for review charts. */
export function downsample<T>(points: T[], max: number): T[] {
  if (points.length <= max) return points;
  const k = Math.ceil(points.length / max);
  const out = points.filter((_, i) => i % k === 0);
  const last = points.at(-1);
  if (last !== undefined && out.at(-1) !== last) out.push(last);
  return out;
}

const DIRECTORY_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const descriptorPath = (handle: FileHandle) => `/proc/self/fd/${handle.fd}`;

export async function listArtifacts(dir: string, path = ""): Promise<Artifacts> {
  ArtifactQuery.parse({ path });
  const files: Artifacts["files"] = [];
  let truncated = false;
  let visited = 0;
  const openDirectory = async (directory: string): Promise<FileHandle | null> => {
    try {
      return await open(directory, DIRECTORY_FLAGS);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw new URIError("artifact directory is unavailable or contains a symbolic link");
    }
  };
  const root = await openDirectory(dir);
  if (!root) return { files, truncated };
  let scope = root;
  let rootPath = "";
  const confined = async (handle: FileHandle) => {
    const real = await realpath(descriptorPath(handle));
    return real === rootPath || real.startsWith(rootPath + sep);
  };
  async function walk(handle: FileHandle, prefix: string, depth: number): Promise<void> {
    if (!(await confined(handle))) throw new URIError("artifact directory moved outside its root");
    const directory = descriptorPath(handle);
    const entries = await readdir(directory, { withFileTypes: true });
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (++visited > 20_000 || depth > 64) {
        truncated = true;
        return;
      }
      const p = join(directory, e.name);
      const relativePath = prefix ? `${prefix}/${e.name}` : e.name;
      if (e.isDirectory()) {
        const child = await openDirectory(p);
        if (!child) continue;
        try {
          await walk(child, relativePath, depth + 1);
        } finally {
          await child.close();
        }
        if (truncated) return;
      } else if (e.isFile()) {
        // A running job may remove or rename a file between readdir and stat.
        const st = await lstat(p).catch(() => null);
        if (st?.isFile()) {
          if (files.length >= MAX_ARTIFACTS) {
            truncated = true;
            return;
          }
          files.push({
            path: relativePath,
            bytes: st.size,
            mtime: st.mtime.toISOString(),
          });
        }
      }
    }
  }
  try {
    rootPath = await realpath(descriptorPath(root));
    for (const part of path ? path.split("/") : []) {
      const next = await openDirectory(join(descriptorPath(scope), part));
      if (!next) return { files, truncated };
      if (scope !== root) await scope.close();
      scope = next;
      if (!(await confined(scope))) throw new URIError("artifact path escapes its output root");
    }
    await walk(scope, path, 0);
    return { files, truncated };
  } finally {
    if (scope !== root) await scope.close();
    await root.close();
  }
}

/** Resolve a user-supplied relative path inside `dir`, or null if it escapes. */
export function safeJoin(dir: string, rel: string): string | null {
  const root = resolve(dir);
  const p = resolve(root, rel);
  return p === root || p.startsWith(root + sep) ? p : null;
}

async function openOutputFile(
  dir: string,
  rel: string,
): Promise<{ handle: FileHandle; size: number } | null> {
  const file = safeJoin(dir, rel);
  if (!file) return null;
  const root = await realpath(dir).catch(() => null);
  if (!root) return null;
  const fh = await open(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch(() => null);
  if (!fh) return null;
  let verified = false;
  try {
    const [st, real] = await Promise.all([fh.stat(), realpath(`/proc/self/fd/${fh.fd}`)]);
    if (!st.isFile() || !real.startsWith(root + sep)) return null;
    verified = true;
    return { handle: fh, size: st.size };
  } finally {
    if (!verified) await fh.close();
  }
}

/** Bound both local output streams and worker responses even when the reported size changes. */
export async function readEvidence(body: ReadableStream<Uint8Array>, limit = 16 * 1024 * 1024) {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      bytes += part.value.byteLength;
      if (bytes > limit) throw new RangeError("evidence file exceeds read limit");
      chunks.push(part.value);
    }
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
  const data = Buffer.concat(chunks);
  const digest = `sha256:${createHash("sha256").update(data).digest("hex")}`;
  return { data, digest, bytes };
}

export async function captureFeedback(dir: string, path: string, limit?: number) {
  const file = await outputFile(dir, path);
  if (!file) return null;
  const { digest, bytes } = await readEvidence(file.body, limit);
  return { path, digest, bytes };
}

/** Open and verify the same descriptor that serves the response; never reopen a checked path. */
export async function outputFile(
  dir: string,
  rel: string,
  signal?: AbortSignal,
): Promise<{ body: ReadableStream<Uint8Array>; size: number } | null> {
  const file = await openOutputFile(dir, rel);
  return file ? streamFile(file, signal) : null;
}

/** A growing log is downloaded up to the size observed on this descriptor. */
export async function logFile(file: string, signal?: AbortSignal, redactor?: Redactor) {
  const record = await openRecordFile(file, "log");
  return record ? streamFile(record, signal, redactor) : null;
}

async function streamFile(
  file: { handle: FileHandle; size: number },
  signal?: AbortSignal,
  redactor?: Redactor,
) {
  const { handle: fh, size } = file;
  let streaming = false;
  try {
    // A stream created with an already aborted signal is destroyed before anything listens for
    // its error, which would take the process down.
    if (signal?.aborted) return null;
    const stream =
      size === 0
        ? Readable.from([])
        : fh.createReadStream({ start: 0, end: size - 1, autoClose: true, signal });
    // The pipeline propagates read errors and downstream cancellation to both streams.
    const output = redactor
      ? pipeline(stream, redactor.stream({ final: false }), () => {})
      : stream;
    const body = Readable.toWeb(output, {
      strategy: { size: (chunk: Buffer) => chunk.length },
    }) as ReadableStream<Uint8Array>;
    streaming = size > 0;
    return { body, size };
  } finally {
    if (!streaming) await fh.close();
  }
}

/** Read a bounded log window through the verified output descriptor. */
export async function readOutputLog(
  dir: string,
  rel: string,
  offset: number,
  limit: number,
  terminal: boolean,
  redactor?: Redactor,
  signal?: AbortSignal,
): Promise<LogChunk | null> {
  const file = await openOutputFile(dir, rel);
  if (!file) return null;
  try {
    if (signal?.aborted) return null;
    return await readLogHandle(file.handle, file.size, offset, limit, terminal, redactor);
  } finally {
    await file.handle.close();
  }
}

/** The URL-encoded rest of `path` after `marker`; a malformed escape is a user error. */
export function decodePath(path: string, marker: string): string {
  const i = path.indexOf(marker);
  const raw = i < 0 ? "" : path.slice(i + marker.length);
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new URIError(`malformed path: ${raw}`);
  }
}

export async function readDiff(file: string): Promise<{ patch: string; truncated: boolean }> {
  const record = await openRecordFile(file, "diff");
  if (!record) return { patch: "", truncated: false };
  const { handle, size } = record;
  try {
    const buf = Buffer.alloc(Math.min(size, MAX_DIFF_BYTES));
    let offset = 0;
    while (offset < buf.length) {
      const { bytesRead } = await handle.read(buf, offset, buf.length - offset, offset);
      if (!bytesRead) throw new Error("diff source shortened during read. Retry the request.");
      offset += bytesRead;
    }
    const limited = size > buf.length;
    const patch = buf.toString("utf8", 0, limited ? safeUtf8End(buf) : buf.length);
    return { patch, truncated: limited || /(?:^|\n)# orbit: diff incomplete:/.test(patch) };
  } finally {
    await handle.close();
  }
}

const SIZE_BATCH = 32;

/** Logical bytes, counting links themselves. Only an initially absent root returns null. */
export async function dirBytes(dir: string): Promise<number | null> {
  let total = 0;
  async function walk(path: string | Buffer, expected: BigIntStats): Promise<void> {
    const check = (st: BigIntStats) => {
      if (expected.dev !== st.dev || expected.ino !== st.ino || expected.ctimeNs !== st.ctimeNs)
        throw new Error("directory changed during measurement");
    };
    const handle = await open(path, DIRECTORY_FLAGS);
    try {
      check(await handle.stat({ bigint: true }));
      const root = descriptorPath(handle);
      const batch: Buffer[] = [];
      const measureBatch = async () => {
        // Drain every lookup before the parent descriptor can close and be reused.
        const entries = await Promise.allSettled(
          batch.map(async (child) => ({ child, stat: await lstat(child, { bigint: true }) })),
        );
        batch.length = 0;
        for (const entry of entries) {
          if (entry.status === "rejected") throw entry.reason;
          const { child, stat } = entry.value;
          if (stat.isDirectory()) await walk(child, stat);
          else total += Number(stat.size);
        }
      };
      // Round-trip arbitrary filename bytes, including names that are not UTF-8.
      for await (const entry of await opendir(root, {
        encoding: "latin1",
        bufferSize: SIZE_BATCH,
      })) {
        batch.push(Buffer.from(`${root}/${entry.name}`, "latin1"));
        if (batch.length === SIZE_BATCH) await measureBatch();
      }
      if (batch.length) await measureBatch();
      check(await lstat(path, { bigint: true }));
    } finally {
      await handle.close();
    }
  }
  try {
    const top = await lstat(dir, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!top) return null;
    if (!top.isDirectory()) return Number(top.size);
    await walk(dir, top);
    return total;
  } catch (cause) {
    throw new StorageUnavailable(
      "Could not measure files. Check storage and permissions and retry.",
      {
        cause,
      },
    );
  }
}
