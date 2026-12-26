// A benchmark's resources file (design §7): per-task solve resources that override what the adapter
// asks for, written by people (or their Agent) from evidence. `orbit bench usage` (../usage.ts)
// checks them against measured use and only suggests changes.
import {
  type BigIntStats,
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
  statSync,
} from "node:fs";
import { BenchResources, type ResourceOverride, type RunSpecInput } from "../../contracts/index.ts";
import { UserError } from "../../lib/errors.ts";

function readResources(file: string) {
  let fd: number | undefined;
  let stat: BigIntStats;
  let text: string;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
    stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile()) throw new Error("expected a regular JSON file");
    text = readFileSync(fd, "utf8");
  } catch (e) {
    throw new UserError(`resources file ${file}: ${(e as Error).message}`);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    // SyntaxError may include an excerpt of a file selected by mistake.
    throw new UserError(`resources file ${file}: invalid JSON. Use a version 1 resources object.`);
  }
  const r = BenchResources.safeParse(raw);
  if (!r.success)
    throw new UserError(
      `resources file ${file}: ${r.error.issues.map((i) => `${i.path.join(".") || "file"}: ${i.message}`).join("; ")}`,
    );
  return { data: r.data, stat };
}

export function loadResources(file: string): BenchResources {
  return readResources(file).data;
}

/** Reject bad local settings before discovery. The adapter may run long enough for edits. */
export function checkResources(file: string): () => BenchResources {
  const { data, stat } = readResources(file);
  return () => {
    try {
      const now = statSync(file, { bigint: true });
      if (
        now.dev === stat.dev &&
        now.ino === stat.ino &&
        now.ctimeNs === stat.ctimeNs &&
        now.mtimeNs === stat.mtimeNs &&
        now.size === stat.size
      )
        return data;
    } catch {}
    return loadResources(file);
  };
}

const FIELDS = ["cpus", "memGB", "gpus", "gpuMemGB", "gpuReservationGB", "timeoutMin"] as const;

/** The overrides for one task: its entry over `default`, without the human-only fields. */
export function taskOverride(r: BenchResources, task: string): ResourceOverride {
  const out: ResourceOverride = {};
  for (const src of [r.default, r.tasks[task] ?? {}])
    for (const k of FIELDS) if (src[k] !== undefined) out[k] = src[k];
  return out;
}

/** Overrides for the given tasks; task ids in the file that the benchmark does not list are errors. */
export function resolveResources(
  r: BenchResources,
  tasks: string[],
  known: string[],
): Record<string, ResourceOverride> {
  const knownTasks = new Set(known);
  const unknown = Object.keys(r.tasks).filter((t) => !knownTasks.has(t));
  if (unknown.length)
    throw new UserError(`resources file names unknown tasks: ${unknown.join(", ")}`);
  return Object.fromEntries(tasks.map((t) => [t, taskOverride(r, t)]));
}

/** Apply overrides to a solve run; `--timeout` given at submit stays in charge of the timeout. */
export function applyOverride(
  spec: RunSpecInput,
  o: ResourceOverride | undefined,
  timeoutMin?: number,
): RunSpecInput {
  const { timeoutMin: taskTimeout, ...res } = o ?? {};
  return {
    ...spec,
    resources: { ...spec.resources, ...res },
    timeoutMin: timeoutMin ?? taskTimeout ?? spec.timeoutMin,
  };
}
