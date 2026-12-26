// The daemon side of the bench protocol (design §7): run a benchmark's adapter executable with a
// JSON request on stdin and validate its JSON reply. What the reply's run descriptions become is the
// engine's business (run-spec.ts).

import { spawn } from "node:child_process";
import type { z } from "zod";
import type { OrbitPaths } from "../../config/paths.ts";
import {
  ADAPTER_PROTOCOL,
  type AdapterOp,
  AdapterPlanResponse,
  type AdapterRequest,
  type AdapterRunRef,
  type AdapterSeedSubmission,
  type AdapterSolveBatch,
  AdapterSpecResponse,
  AdapterTasksResponse,
  type Benchmark,
  BUILTIN_ADAPTERS,
  type SamplePlan,
  ScoreResult,
} from "../../contracts/index.ts";

export class AdapterError extends Error {}

const OUTPUT_LIMIT = 64 * 1024 * 1024;
/** Variables an adapter process sees; secrets in the daemon environment are not passed on. */
const ADAPTER_ENV = ["PATH", "HOME", "USER", "LANG", "LC_ALL", "TZ", "TMPDIR"];
type AdapterStorage = Pick<OrbitPaths, "data" | "openedData">;

export const isBuiltin = (adapter: string) =>
  (BUILTIN_ADAPTERS as readonly string[]).includes(adapter);

/** argv of a benchmark's adapter; built-ins run through this orbit binary (`self`). */
export function adapterArgv(b: Benchmark, self: string[] | undefined): string[] {
  if (b.adapter === "scenario")
    throw new AdapterError("Scenario workflow has been retired; use an external benchmark adapter");
  if (!isBuiltin(b.adapter)) return [b.adapter];
  if (!self) throw new AdapterError("built-in adapters are not available in this daemon");
  return [...self, "__adapter", b.adapter];
}

/** Run `<argv> <op>` in the benchmark directory; resolves to the parsed JSON reply. */
export function callAdapter(
  argv: string[],
  cwd: string,
  req: AdapterRequest,
  timeoutMs: number,
  cache?: AdapterStorage,
): Promise<unknown> {
  const env: NodeJS.ProcessEnv = {
    ORBIT_ADAPTER_PROTOCOL: String(ADAPTER_PROTOCOL),
    PYTHONDONTWRITEBYTECODE: "1",
  };
  for (const k of ADAPTER_ENV) if (process.env[k] !== undefined) env[k] = process.env[k];
  if (cache?.openedData) {
    env.ORBIT_MANIFEST_DATA = cache.data;
    env.ORBIT_MANIFEST_DATA_ID = cache.openedData.data;
  }
  return new Promise((resolve, reject) => {
    const fail = (msg: string) => reject(new AdapterError(`adapter ${req.op}: ${msg}`));
    const child = spawn(argv[0] as string, [...argv.slice(1), req.op], {
      cwd,
      env,
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const out: Buffer[] = [];
    let outBytes = 0;
    let err = "";
    let settled = false;
    const kill = (signal: NodeJS.Signals) => {
      if (!child.pid) return;
      try {
        process.kill(-child.pid, signal);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ESRCH") child.kill(signal);
      }
    };
    const abort = (message: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      kill("SIGTERM");
      // Descendants can outlive the leader and keep its pipes open.
      setTimeout(() => kill("SIGKILL"), 250);
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      child.unref();
      fail(message);
    };
    const timer = setTimeout(
      () => abort(`timed out after ${Math.round(timeoutMs / 1000)} s`),
      timeoutMs,
    );
    child.stdout.on("data", (c: Buffer) => {
      outBytes += c.length;
      if (outBytes > OUTPUT_LIMIT) {
        abort("reply larger than 64 MiB");
      } else out.push(c);
    });
    child.stderr.on("data", (c: Buffer) => {
      err = (err + c.toString("utf8")).slice(-4000);
    });
    child.on("error", (e) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fail(e.message);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const detail = err.trim().split("\n").slice(-5).join("\n");
      if (code !== 0) return fail(`exit ${code}${detail ? `: ${detail}` : ""}`);
      try {
        resolve(JSON.parse(Buffer.concat(out).toString("utf8")));
      } catch {
        fail("stdout is not one JSON value");
      }
    });
    // An adapter may exit without reading its request.
    child.stdin.on("error", () => undefined);
    child.stdin.end(JSON.stringify(req));
  });
}

export const describeIssues = (e: z.ZodError) =>
  e.issues.map((i) => `${i.path.join(".") || "reply"}: ${i.message}`).join("; ");

function parse<S extends z.ZodType>(schema: S, op: AdapterOp, v: unknown): z.output<S> {
  const r = schema.safeParse(v);
  if (r.success) return r.data;
  throw new AdapterError(`adapter ${op}: invalid reply: ${describeIssues(r.error)}`);
}

export type TrialInput = NonNullable<AdapterRequest["trial"]>;

/** Typed calls of one benchmark's adapter. */
export class AdapterClient {
  private readonly argv: string[];
  private readonly b: Benchmark;
  private readonly timeoutMs: number;
  private readonly cache?: AdapterStorage;

  constructor(
    b: Benchmark,
    self: string[] | undefined,
    timeoutMs = 120_000,
    paths?: AdapterStorage,
  ) {
    this.argv = adapterArgv(b, self);
    this.b = b;
    this.timeoutMs = timeoutMs;
    if (b.adapter === "manifest") this.cache = paths;
  }

  private call(op: AdapterOp, rest: Partial<AdapterRequest> = {}): Promise<unknown> {
    const { name, path, config } = this.b;
    return callAdapter(
      this.argv,
      path,
      { protocol: ADAPTER_PROTOCOL, op, benchmark: { name, path, config }, ...rest },
      this.timeoutMs,
      this.cache,
    );
  }

  async tasks(): Promise<AdapterTasksResponse> {
    return parse(AdapterTasksResponse, "tasks", await this.call("tasks"));
  }

  async validatePlan(samplePlan: SamplePlan): Promise<void> {
    parse(AdapterPlanResponse, "validate-plan", await this.call("validate-plan", { samplePlan }));
  }

  async validateSeedSubmission(seedSubmission: AdapterSeedSubmission): Promise<void> {
    parse(
      AdapterPlanResponse,
      "validate-seed-submission",
      await this.call("validate-seed-submission", { seedSubmission }),
    );
  }

  async solve(trial: TrialInput, batch?: AdapterSolveBatch) {
    return parse(
      AdapterSpecResponse,
      "solve",
      await this.call("solve", { trial, ...(batch ? { batch } : {}) }),
    );
  }

  async verify(trial: TrialInput, solve: AdapterRunRef) {
    return parse(AdapterSpecResponse, "verify", await this.call("verify", { trial, solve }));
  }

  async score(trial: TrialInput, solve: AdapterRunRef, verify: AdapterRunRef) {
    return parse(ScoreResult, "score", await this.call("score", { trial, solve, verify }));
  }
}
