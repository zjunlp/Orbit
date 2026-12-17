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

export function parseIoPressure(text: string): number | undefined {
  const pct = Number(/^some[ \t]+avg10=(\d+(?:\.\d+)?)(?=\s|$)/m.exec(text)?.[1]);
  return pct <= 100 ? pct : undefined;
}

export async function readGateway(path: string, now: number) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || !stat.size || stat.size > MAX_BYTES) return;
    // Bound the read even if the writer grows the file after stat.
    const bytes = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await file.read(bytes);
    if (bytesRead !== stat.size) return;
    const { observedAtMs, ...signals } = gateway.parse(
      JSON.parse(bytes.toString("utf8", 0, bytesRead)),
    );
    const age = now - observedAtMs;
    if (age >= 0 && age <= 30_000) return signals;
  } finally {
    await file.close();
  }
}

export async function readPressure(
  now: number,
  inferenceFile?: string,
): Promise<{ ioPct?: number; waiting?: number; latencyMs?: number; stale?: boolean }> {
  const [ioPct, inference] = await Promise.all([
    readFile("/proc/pressure/io", "utf8")
      .then(parseIoPressure)
      .catch(() => undefined),
    inferenceFile === undefined
      ? undefined
      : readGateway(inferenceFile, now).catch(() => undefined),
  ]);
  return {
    ...(ioPct !== undefined && { ioPct }),
    ...(inferenceFile !== undefined &&
      (inference
        ? { waiting: inference.waiting, latencyMs: inference.latencyMs }
        : { stale: true })),
  };
}
