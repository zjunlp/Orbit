// The adapter side of the bench protocol (design §7). An adapter lists tasks, describes the solve and
// verify runs of a trial and reads the score; it never submits or watches runs. Built-in adapters
// implement `AdapterHandlers` and run as `orbit __adapter <name> <op>`, exactly like an external one.
import {
  AdapterOp,
  AdapterRequest,
  type AdapterRunSpec,
  type AdapterSeedSubmission,
  type AdapterTasksResponseInput,
  type BenchTask,
  type MetricSpecInput,
  type ORBIT_OWNED_SPEC_FIELDS,
  type RunSpecInput,
  type SamplePlan,
  type ScoreResult,
} from "../contracts/index.ts";

type AdapterAfterPhase = Omit<NonNullable<RunSpecInput["after"]>, "passEnv">;

/** A run as an adapter describes it (see `contracts.AdapterRunSpec`). */
export type RunDescription = Omit<
  RunSpecInput,
  (typeof ORBIT_OWNED_SPEC_FIELDS)[number] | "command" | "after"
> &
  Pick<AdapterRunSpec, "command" | "agentTask"> & { after?: AdapterAfterPhase };
export interface SpecReply {
  spec: RunDescription;
  issues?: string[];
}

export type TrialRequest = AdapterRequest & { trial: NonNullable<AdapterRequest["trial"]> };
export type VerifyRequest = TrialRequest & { solve: NonNullable<AdapterRequest["solve"]> };
export type ScoreRequest = VerifyRequest & { verify: NonNullable<AdapterRequest["verify"]> };
export type ScoreReply = Pick<ScoreResult, "score"> & Partial<ScoreResult>;

export interface AdapterHandlers {
  /** Metrics besides `score` (or a relabelled `score`), declared with the tasks. */
  metrics?: MetricSpecInput[];
  /** What the `tasks` reply declares besides the tasks, when it depends on the registration. */
  info?(req: AdapterRequest, tasks: BenchTask[]): Omit<AdapterTasksResponseInput, "tasks">;
  tasks(req: AdapterRequest): BenchTask[];
  validatePlan?(req: AdapterRequest & { samplePlan: SamplePlan }): void | Promise<void>;
  validateSeedSubmission?(
    req: AdapterRequest & { seedSubmission: AdapterSeedSubmission },
  ): void | Promise<void>;
  solve(req: TrialRequest): SpecReply;
  verify(req: VerifyRequest): SpecReply;
  score(req: ScoreRequest): ScoreReply | Promise<ScoreReply>;
}

/** Dispatch one request; throws when it lacks what the op needs. */
export function handle(h: AdapterHandlers, req: AdapterRequest): unknown {
  const need = (k: "trial" | "solve" | "verify") => {
    if (!req[k]) throw new Error(`${req.op} request without ${k}`);
  };
  if (req.op === "tasks") {
    const tasks = h.tasks(req);
    return { tasks, metrics: h.metrics ?? [], ...h.info?.(req, tasks) };
  }
  if (req.op === "validate-plan") {
    if (!h.validatePlan || !req.samplePlan)
      throw new Error("validate-plan requires adapter support and a samplePlan");
    return Promise.resolve(h.validatePlan({ ...req, samplePlan: req.samplePlan })).then(() => ({
      ok: true,
    }));
  }
  if (req.op === "validate-seed-submission") {
    if (!h.validateSeedSubmission || !req.seedSubmission)
      throw new Error("validate-seed-submission requires adapter support and a seedSubmission");
    return Promise.resolve(
      h.validateSeedSubmission({ ...req, seedSubmission: req.seedSubmission }),
    ).then(() => ({ ok: true }));
  }
  need("trial");
  if (req.op === "solve") return h.solve(req as TrialRequest);
  need("solve");
  if (req.op === "verify") return h.verify(req as VerifyRequest);
  need("verify");
  return h.score(req as ScoreRequest);
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

/** Entry point of `orbit __adapter <name> <op>`: request on stdin, response on stdout. */
export async function adapterMain(name: string, op: string): Promise<void> {
  try {
    const handlers = await builtin(name);
    const req = AdapterRequest.parse(JSON.parse(await readStdin()));
    if (req.op !== AdapterOp.parse(op))
      throw new Error(`op ${op} does not match request ${req.op}`);
    process.stdout.write(`${JSON.stringify(await handle(handlers, req))}\n`);
  } catch (e) {
    process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
    process.exitCode = 1;
  }
}

async function builtin(name: string): Promise<AdapterHandlers> {
  if (name === "harbor") return (await import("./harbor.ts")).harborAdapter;
  if (name === "asi") return (await import("./asi.ts")).asiAdapter;
  if (name === "manifest") return (await import("./manifest.ts")).manifestAdapter;
  if (name === "scenario") return (await import("./scenario-adapter.ts")).scenarioAdapter;
  throw new Error(`unknown built-in adapter: ${name}`);
}
