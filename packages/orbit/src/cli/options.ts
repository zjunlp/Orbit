import { accessSync, constants } from "node:fs";
import { open } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import { stageFile } from "../lib/safe-fs.ts";

type InputLabels = Readonly<Record<string, string>>;

function bounded(text: string, limit: number) {
  const chars = [...text.slice(0, limit * 2)];
  const value = chars.length > limit ? `${chars.slice(0, limit - 1).join("")}…` : text;
  return value.replace(/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/gu, "?");
}

function mismatchedBranch(issue: z.core.$ZodIssue) {
  return (
    (issue.code === "invalid_type" && issue.expected === "never") ||
    (issue.code === "invalid_value" && issue.values.length === 1)
  );
}

function inputIssue(issue: z.core.$ZodIssue, labels: InputLabels) {
  const path = [...issue.path];
  // Prefer the matching branch, e.g. planned samples instead of a forbidden samplePlan.
  while (issue.code === "invalid_union") {
    const branch = issue.errors.find((issues) => !issues.some(mismatchedBranch));
    const child = branch?.[0] ?? issue.errors[0]?.[0];
    if (!child) break;
    path.push(...child.path);
    if (!branch && child.code === "invalid_value") break;
    issue = child;
  }
  if (issue.code === "invalid_key") {
    path.pop();
    issue = issue.issues[0] ?? issue;
  }
  const key = z.core.toDotPath(
    path.map((part) => (typeof part === "string" ? bounded(part, 96) : part)),
  );
  const field = Object.hasOwn(labels, key) ? labels[key] : key;
  let message = issue.message;
  if (issue.code === "unrecognized_keys") message = "unknown field";
  if (issue.code === "invalid_type" && issue.expected === "never")
    message = "field not allowed in this combination";
  if (issue.code === "too_small" && issue.origin === "number")
    message = `must be ${issue.inclusive ? "at least" : "greater than"} ${issue.minimum}`;
  if (issue.code === "too_big" && issue.origin === "number")
    message = `must be ${issue.inclusive ? "at most" : "less than"} ${issue.maximum}`;
  const last = path.at(-1);
  if (typeof last === "string" && message.startsWith(`${last}: `))
    message = message.slice(last.length + 2);
  return [field && bounded(field, 128), bounded(message, 192)].filter(Boolean).join(": ");
}

/** Keep diagnostics compact without dumping raw JSON, unknown keys or every malformed item. */
export function parseInput<T extends z.ZodType>(
  schema: T,
  value: unknown,
  label: string,
  labels: InputLabels = {},
): z.output<T> {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const issue = result.error.issues[0];
  throw new Error(`${label}: ${issue ? inputIssue(issue, labels) : "invalid input"}`);
}

/** Validate before autostart. Keep the original request body for idempotent retries. */
export function checkInput<T extends z.ZodType>(
  schema: T,
  value: unknown,
  label: string,
  labels?: InputLabels,
): asserts value is z.input<T> {
  parseInput(schema, value, label, labels);
}

export function collect(value: string, previous: string[]): string[] {
  if (!previous.length) return [value]; // Keep Commander's empty default for the next parse.
  previous.push(value);
  return previous;
}

/** Keep local file lookups intact (including symlink/..). The daemon needs absolute paths. */
export function resolveCliPath(value: string, mode: "absolute" | "input" = "absolute"): string {
  if (value !== "~" && !value.startsWith("~/")) return mode === "input" ? value : resolve(value);
  const home = process.env.HOME ?? homedir();
  if (!isAbsolute(home)) throw new Error("Cannot expand ~. Set an absolute HOME or data path.");
  return mode === "input" ? home + value.slice(1) : join(home, value.slice(1));
}

export function optionPath(option: string, value: string): string {
  if (!value) throw new Error(`${option} requires a path`);
  return resolveCliPath(value);
}

export function outputFile(value: string): string {
  if (!value || value.endsWith("/")) throw new Error("--output requires a file path");
  return resolveCliPath(value, "input");
}

/** A terminal interrupt skips finally. Clean up first and keep the original signal status. */
function cleanUpOnExit(scope: DisposableStack) {
  const opened = Promise.withResolvers<void>();
  const dispose = () => scope.dispose();
  process.once("exit", dispose);
  scope.defer(() => process.off("exit", dispose));
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    if (process.listenerCount(signal)) continue;
    const stop = async () => {
      // open() can create the file before the caller has its descriptor to track.
      await opened.promise;
      try {
        dispose();
      } finally {
        process.kill(process.pid, signal);
      }
    };
    process.on(signal, stop);
    scope.defer(() => process.off(signal, stop));
  }
  return opened.resolve;
}

/** Check the destination before connecting. Only expose completed, closed output files. */
export function prepareOutputFile(
  scope: DisposableStack,
  file: string | undefined,
  mode: "new" | "replace",
) {
  if (file === undefined) return;
  accessSync(dirname(file), constants.W_OK | constants.X_OK);
  const stage = stageFile(scope, file);
  const current = stage.original;
  if (current) {
    if (mode === "new") throw new Error(`${file} already exists. Choose a new --output file.`);
    if (!current.isFile() || current.nlink !== 1n)
      throw new Error(`${file}: choose a regular file without links for --output`);
    accessSync(file, constants.W_OK);
  }
  return async (data: string | AsyncIterable<Uint8Array>) => {
    const opened = cleanUpOnExit(scope);
    try {
      await using handle = await open(stage.tmp, "wx", 0o600);
      using _writing = stage.track(handle.fd);
      opened();
      await handle.writeFile(data);
      if (mode === "replace") {
        const permissions = current ? Number(current.mode & 0o777n) : 0o644 & ~process.umask();
        await handle.chmod(permissions);
      }
      await handle.sync();
    } finally {
      opened(); // Release a pending interrupt even if opening the file failed.
    }
    stage.publish(current ? "replace" : "create");
  };
}

export function numericOption(kind: "number" | "integer" | "float" = "number", flag?: string) {
  return (v: string): number => {
    const invalid = (message: string) =>
      new Error(flag ? `${flag}: ${message}` : `${message}, got ${JSON.stringify(v)}`);
    const parts = /^[+-]?(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(v.trim());
    const n = Number(v);
    if (!parts || !(parts[1] || parts[2]) || !Number.isFinite(n))
      throw invalid("expected a finite decimal number");
    const [, whole = "", fraction = "", exponent = "0"] = parts;
    const digits = whole + fraction;
    if (n === 0 && /[1-9]/.test(digits))
      throw new Error(flag ? `${flag}: number too small` : `number too small: ${v}`);
    if (kind === "integer") {
      // Number() can round a fractional input to a safe integer before the schema sees it.
      const places = fraction.length - Number(exponent);
      if (!Number.isSafeInteger(n) || (places > 0 && /[1-9]/.test(digits.slice(-places))))
        throw invalid("expected a safe integer");
    }
    return n;
  };
}

export const num = numericOption();
export const integer = numericOption("integer");

export function agentSelector(ref: string) {
  const [name = "", version, extra] = ref.split("@");
  if (version === "" || extra !== undefined)
    throw new Error("Use a single release after @, for example codex@1.2.3");
  return { name, version };
}

export function kv(list: string[], what: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const item of list) {
    const i = item.indexOf("=");
    if (i <= 0) throw new Error(`${what} must be KEY=VALUE`);
    out[item.slice(0, i)] = item.slice(i + 1);
  }
  return out;
}
