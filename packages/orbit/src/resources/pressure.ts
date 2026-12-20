import { constants } from "node:fs";
import { open, readFile } from "node:fs/promises";
import { z } from "zod";

const MAX_BYTES = 64 * 1024;
const gateway = z.object({
  observedAtMs: z.number().nonnegative(),
  waiting: z.int().nonnegative(),
  latencyMs: z.number().positive(),
  running: z.int().nonnegative().optional().catch(undefined),
  kvCachePct: z.number().min(0).max(100).optional().catch(undefined),
});

const gatewayV2 = gateway.extend({
  latencyMs: z.number().positive().optional().catch(undefined),
  latencyAtMs: z.number().nonnegative().optional().catch(-1),
  latencySamples: z.int().nonnegative().optional().catch(undefined),
  latencyGroup: z
    .string()
    .regex(/^[a-zA-Z0-9._-]{1,64}$/)
    .optional()
    .catch(undefined),
  windowMs: z.int().positive().optional().catch(undefined),
  queueCoverageMs: z.int().nonnegative().optional().catch(undefined),
  queuePeak: z.int().nonnegative().optional().catch(undefined),
  requests: z.int().nonnegative().optional().catch(undefined),
});

export function parseIoPressure(text: string): number | undefined {
  const pct = Number(/^some[ \t]+avg10=(\d+(?:\.\d+)?)(?=\s|$)/m.exec(text)?.[1]);
  return pct <= 100 ? pct : undefined;
}

export function ioSignals(text: string, extended = false) {
  const ioPct = parseIoPressure(text);
  const signals: Pick<Pressure, "ioPct" | "ioAvg60Pct" | "ioFullPct"> = {};
  if (ioPct !== undefined) signals.ioPct = ioPct;
  if (extended) {
    const avg60 = Number(/^some[ \t]+[^\n]*?\bavg60=(\d+(?:\.\d+)?)(?=\s|$)/m.exec(text)?.[1]);
    const full = Number(/^full[ \t]+avg10=(\d+(?:\.\d+)?)(?=\s|$)/m.exec(text)?.[1]);
    if (avg60 <= 100) signals.ioAvg60Pct = avg60;
    if (full <= 100) signals.ioFullPct = full;
  }
  return signals;
}

async function readSnapshot(path: string): Promise<unknown> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || !stat.size || stat.size > MAX_BYTES) return;
    // Bound the read even if the writer grows the file after stat.
    const bytes = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await file.read(bytes);
    if (bytesRead !== stat.size) return;
    return JSON.parse(bytes.toString("utf8", 0, bytesRead));
  } finally {
    await file.close();
  }
}

export async function readGateway(path: string, now: number) {
  const snapshot = await readSnapshot(path);
  if (!snapshot) return;
  const { observedAtMs, ...signals } = gateway.parse(snapshot);
  const age = now - observedAtMs;
  if (age >= 0 && age <= 30_000) return signals;
}

type Pressure = Partial<
  Pick<
    z.infer<typeof gatewayV2>,
    | "waiting"
    | "latencyMs"
    | "latencyAtMs"
    | "latencySamples"
    | "latencyGroup"
    | "windowMs"
    | "queueCoverageMs"
    | "queuePeak"
    | "requests"
  >
> & {
  ioPct?: number;
  ioAvg60Pct?: number;
  ioFullPct?: number;
  stale?: boolean;
  latencyStale?: boolean;
  queueAgeMs?: number;
};

async function readSignals(path: string, now: number, version?: 2 | 3 | 4): Promise<Pressure> {
  if (!version) {
    const legacy = await readGateway(path, now);
    return legacy ? { waiting: legacy.waiting, latencyMs: legacy.latencyMs } : { stale: true };
  }
  const {
    observedAtMs,
    waiting,
    latencyMs,
    latencyAtMs,
    latencySamples,
    latencyGroup,
    windowMs,
    queueCoverageMs,
    queuePeak,
    requests,
  } = gatewayV2.parse(await readSnapshot(path));
  const age = now - observedAtMs;
  const delay = now - (latencyAtMs ?? observedAtMs);
  const out: Pressure = {};
  if (age >= 0 && age <= 30_000) {
    Object.assign(out, { waiting, queueAgeMs: age });
    if (windowMs && queueCoverageMs !== undefined && queueCoverageMs <= windowMs) {
      Object.assign(out, { windowMs, queueCoverageMs, queuePeak, requests });
    }
  } else out.stale = true;
  if (latencyMs && delay >= 0 && delay <= 30_000 && latencyAtMs !== -1) {
    Object.assign(out, { latencyMs, latencySamples, latencyGroup });
    if (version === 3 || version === 4) out.latencyAtMs = latencyAtMs ?? observedAtMs;
  } else out.latencyStale = true;
  return out;
}

export async function readPressure(
  now: number,
  inferenceFile?: string,
  version?: 2 | 3 | 4,
): Promise<Pressure> {
  const [io, inference] = await Promise.all([
    readFile("/proc/pressure/io", "utf8")
      .then((text) => ioSignals(text, version === 4))
      .catch(() => undefined),
    inferenceFile === undefined
      ? undefined
      : readSignals(inferenceFile, now, version).catch(() => ({
          stale: true,
          ...(version && { latencyStale: true }),
        })),
  ]);
  return {
    ...io,
    ...inference,
  };
}
