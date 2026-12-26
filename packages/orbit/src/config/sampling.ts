import { closeSync, constants, fstatSync, openSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { preparePrivateRecord, readUtf8Record, validAbsolutePath } from "../lib/safe-fs.ts";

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
  inferenceFile: z.string().refine(validAbsolutePath, "expected a valid absolute path").optional(),
});

export type SamplingConfig = z.infer<typeof schema>;
export const DEFAULT_SAMPLING = schema.parse({});

export function samplingFile(home: string, env: NodeJS.ProcessEnv = process.env): string {
  const file = env.ORBIT_SAMPLING_FILE;
  if (file === undefined) return join(home, "sampling.json");
  if (!validAbsolutePath(file)) throw new Error("ORBIT_SAMPLING_FILE must be an absolute path");
  return file;
}

/** Only the daemon initializes a missing per-home file. Explicit paths must already exist. */
export function loadSampling(
  home: string,
  initialize = false,
  env: NodeJS.ProcessEnv = process.env,
): SamplingConfig {
  const file = samplingFile(home, env);
  let saved = readSampling(file, env.ORBIT_SAMPLING_FILE !== undefined);
  if (!saved && initialize) {
    using scope = new DisposableStack();
    const claim = preparePrivateRecord(
      scope,
      file,
      `${JSON.stringify(DEFAULT_SAMPLING, null, 2)}\n`,
    );
    if (!claim()) saved = readSampling(file, true);
  }
  return saved ?? { ...DEFAULT_SAMPLING };
}

/** Check existing settings before opening a database that may need migration. */
export function readSampling(file: string, required: boolean): SamplingConfig | null {
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || required) throw error;
    return null;
  }
  let value: unknown;
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > 65536)
      throw new Error(`${file}: expected a regular file up to 64 KiB`);
    const raw = readUtf8Record(fd, file);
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
    const problems = parsed.error.issues.map((issue) => {
      if (issue.code !== "unrecognized_keys") return [...issue.path, issue.message].join(": ");
      const key = issue.keys[0];
      return key && /^[a-zA-Z][a-zA-Z0-9_]{0,31}$/.test(key)
        ? `unknown setting: ${key}`
        : "unknown sampling setting";
    });
    throw new Error(`${file}: ${problems.join(", ")}`);
  }
  return parsed.data;
}
