// What an adapter's run description becomes: Orbit fills in what it owns — the Agent CLI command,
// auth and bundle of Agent methods, a candidate's staged inputs, benchmark env and the verifier's
// pass-through secrets — and checks the result is a valid RunSpec.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  AdapterRunSpec,
  type AgentDefinition,
  type Benchmark,
  CandidateRequest,
  isCliMethod,
  type Method,
  type RunSpecInput,
  RunSubmissionSpec,
} from "../contracts/index.ts";
import { agentCommand } from "../harness/index.ts";
import { agentToolsBundle } from "../harness/mcp.ts";
import { inspectBundle } from "../lib/bundle.ts";
import { inspectCandidate } from "../lib/candidate.ts";
import { contentDigest } from "../lib/content-digest.ts";
import { AdapterError, describeIssues } from "./library/adapter-client.ts";

/** The RunSpec of an adapter's run description, with what Orbit owns filled in. */
export function toRunSpec(
  s: AdapterRunSpec,
  method: Method,
  b: Benchmark,
  phase: "solve" | "verify",
  agentDef: () => AgentDefinition,
  options: {
    staging?: string;
    expectedBundleDigest?: string | null;
    identity?: { task: string; seed?: number; sampleRef?: string };
    prompt?: { originalDigest: string; selected?: string };
    onStaged?: (directory: string) => void;
  } = {},
): RunSpecInput {
  const { staging, expectedBundleDigest, identity, prompt, onStaged } = options;
  const checked = AdapterRunSpec.safeParse(s);
  if (!checked.success)
    throw new AdapterError(`invalid ${phase} run: ${describeIssues(checked.error)}`);
  const { agentTask, command, ...rest } = checked.data;
  if (agentTask && (phase === "verify" || (!isCliMethod(method) && !method.candidate)))
    throw new AdapterError(
      phase === "verify"
        ? "verify runs cannot ask for an Agent"
        : `the adapter asked for an Agent, but method ${method.name} is ${method.agent}`,
    );
  if (phase === "verify" && rest.after !== undefined)
    throw new AdapterError("verify runs cannot define an after phase");
  const spec = {
    ...rest,
    command: agentTask
      ? [
          ...(agentTask.wrapper ?? []),
          ...(method.candidate?.command ??
            agentCommand(
              agentDef(),
              method,
              agentTask.instruction,
              Boolean(agentTask.tools?.length),
            )),
        ]
      : command,
    env: { ...b.env, ...((rest.env as Record<string, string> | undefined) ?? {}) },
    snapshot: false,
  } as RunSpecInput;
  if (phase === "solve" && isCliMethod(method)) {
    // Offline adapters can provide a separate model transport; otherwise CLI agents use the network.
    spec.auth = method.auth;
    if (agentTask && (method.model !== undefined || method.effort !== undefined))
      spec.agentOptions = { model: method.model, effort: method.effort };
    if (method.agentVersion)
      spec.agentOptions = { ...spec.agentOptions, version: method.agentVersion };
    spec.agentBundle = agentToolsBundle(
      agentDef(),
      method.bundle,
      agentTask?.tools,
      staging,
      expectedBundleDigest ?? undefined,
    );
    if (spec.agentBundle && spec.agentBundle !== method.bundle) onStaged?.(spec.agentBundle);
    if (spec.agentBundle && expectedBundleDigest)
      spec.agentBundleDigest =
        spec.agentBundle === method.bundle
          ? expectedBundleDigest
          : inspectBundle(spec.agentBundle).digest;
    spec.network = (s.network as boolean | undefined) ?? true;
  }
  if (agentTask && isCliMethod(method) && spec.root && spec.backend !== "process") {
    const uid = process.getuid?.();
    const gid = process.getgid?.();
    if (uid === undefined || gid === undefined)
      throw new AdapterError("root Agent runs require Unix file ownership support");
    // Root CLIs write private transcripts; return them before an adapter hook stops the container.
    // The hook deadline also covers Docker inspection and dispatch under disk contention.
    spec.hooks = [
      { command: `chown -hR ${uid}:${gid} /orbit/agent`, timeoutSec: 300 },
      ...(spec.hooks ?? []),
    ];
  }
  if (phase === "solve" && method.agent === "external") {
    spec.passEnv = method.candidate?.passEnv ?? method.passEnv ?? [];
  }
  if (phase === "solve" && method.candidate) {
    if (!agentTask?.input || !staging || !identity)
      throw new AdapterError("candidate solve requires agentTask.input, staging and task identity");
    if (spec.backend === "process" || spec.after || agentTask.tools?.length)
      throw new AdapterError(
        "candidate solves need Docker and separate verification; Agent tools are unsupported",
      );
    const candidate = method.candidate;
    const env = spec.env ?? {};
    for (const [name, value] of Object.entries(candidate.env ?? {})) {
      if (env[name] !== undefined && env[name] !== value)
        throw new AdapterError(`candidate environment conflicts with benchmark variable ${name}`);
    }
    const input = agentTask.input;
    if (candidate.inputKind && candidate.inputKind !== input.kind)
      throw new AdapterError("adapter returned a different candidate input kind");
    if (prompt) {
      const question =
        input.kind === "text" && input.questions.length === 1 ? input.questions[0] : null;
      if (!question || contentDigest(question.prompt) !== prompt.originalDigest)
        throw new AdapterError("adapter prompt differs from the pinned public question");
      if (prompt.selected !== undefined) question.prompt = prompt.selected;
    }
    const request = CandidateRequest.parse({
      schema: "orbit.candidate/1",
      task_id: identity.task,
      seed: identity.seed ?? null,
      ...(identity.sampleRef ? { sample_ref: identity.sampleRef } : {}),
      instruction: agentTask.instruction,
      input: agentTask.input,
      workdir: spec.workdir === "image" ? "." : (spec.workdir ?? "/orbit"),
    });
    mkdirSync(staging, { recursive: true, mode: 0o700 });
    const snapshot = mkdtempSync(join(staging, "candidate-"));
    try {
      const source = join(snapshot, "code");
      inspectCandidate(candidate.source, source, candidate.digest);
      const task = join(snapshot, "task.json");
      writeFileSync(task, JSON.stringify(request), { mode: 0o600, flag: "wx" });
      const mounts = [
        { source, target: "/orbit-candidate", mode: "ro" as const },
        { source: task, target: "/orbit-candidate-task.json", mode: "ro" as const },
        ...(candidate.mounts ?? []),
      ];
      if (
        (spec.mounts ?? []).some((mount) =>
          mounts.some(
            (added) =>
              mount.target === added.target ||
              mount.target.startsWith(`${added.target}/`) ||
              added.target.startsWith(`${mount.target}/`),
          ),
        )
      )
        throw new AdapterError("benchmark mounts overlap reserved candidate paths");
      spec.mounts = [...(spec.mounts ?? []), ...mounts];
      if (candidate.feedback) spec.feedbackFile = candidate.feedback;
      spec.env = { ...env, ...candidate.env, ORBIT_CANDIDATE_TASK: "/orbit-candidate-task.json" };
    } catch (error) {
      rmSync(snapshot, { force: true, recursive: true });
      throw error;
    }
    onStaged?.(snapshot);
  }
  if (
    phase === "solve" &&
    spec.after &&
    typeof spec.after === "object" &&
    !Array.isArray(spec.after)
  ) {
    // A verifier in the solve container (after the Agent) gets the grader secrets for its phase only.
    spec.after = { ...spec.after, passEnv: b.passEnv };
  }
  if (phase === "verify") {
    // Grader secrets go to the verifier, never to the Agent under test.
    spec.passEnv = b.passEnv;
    spec.priority = 1;
  }
  // Explicit pass-through variables must not be shadowed by adapter template defaults.
  const withoutPassed = (env: Record<string, string> | undefined, names: string[] = []) =>
    Object.fromEntries(Object.entries(env ?? {}).filter(([name]) => !names.includes(name)));
  spec.env = withoutPassed(spec.env, spec.passEnv);
  if (spec.after)
    spec.after = { ...spec.after, env: withoutPassed(spec.after.env, spec.after.passEnv) };
  const r = RunSubmissionSpec.safeParse(spec);
  if (!r.success) throw new AdapterError(`invalid ${phase} run: ${describeIssues(r.error)}`);
  return spec;
}
