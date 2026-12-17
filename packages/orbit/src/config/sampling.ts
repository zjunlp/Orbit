import { closeSync, constants, fstatSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { z } from "zod";

const seconds = z
  .int()
  .positive()
  .max(Math.floor(2_147_483_647 / 1000));
export const CPU_SAMPLE_MAX_MS = 15_000;
const schema = z.strictObject({
  runSec: seconds.lt(CPU_SAMPLE_MAX_MS / 1000).default(10),
  hostSec: seconds.default(5),
  gpuSec: seconds.default(5),
  historySec: z.union([z.literal(0), seconds]).default(20),
  inferenceFile: z.string().refine(isAbsolute, "expected an absolute path").optional(),
});

export type SamplingConfig = z.infer<typeof schema>;
export const DEFAULT_SAMPLING = schema.parse({});

export function samplingFile(home: string, env: NodeJS.ProcessEnv = process.env): string {
  const file = env.ORBIT_SAMPLING_FILE;
  if (file === undefined) return join(home, "sampling.json");
  if (!isAbsolute(file)) throw new Error("ORBIT_SAMPLING_FILE must be an absolute path");
  return file;
}

/** Only the daemon initializes a missing per-home file. Explicit paths must already exist. */
export function loadSampling(
  home: string,
  initialize = false,
  env: NodeJS.ProcessEnv = process.env,
): SamplingConfig {
  const file = samplingFile(home, env);
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || env.ORBIT_SAMPLING_FILE !== undefined)
      throw error;
    if (initialize)
      writeFileSync(file, `${JSON.stringify(DEFAULT_SAMPLING, null, 2)}\n`, {
        flag: "wx",
        mode: 0o600,
      });
    return { ...DEFAULT_SAMPLING };
  }
  let value: unknown;
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > 65536)
      throw new Error(`${file}: expected a regular file up to 64 KiB`);
    const raw = readFileSync(fd, "utf8");
    try {
      value = JSON.parse(raw);
    } catch {
      throw new Error(`${file} is not valid JSON`);
    }
  } finally {
    closeSync(fd);
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => [...i.path, i.message].join(": "));
    throw new Error(`${file}: ${problems.join(", ")}`);
  }
  return parsed.data;
}
