// Evaluation planning (design §7.1–7.2): resolve and check the configurations of a submission before
// anything is persisted: method kinds against the benchmark, Agents and their auth, frozen Policy
// bindings, lineage, revisions and exact identities, and every expectation the caller pinned.
import type { z } from "zod";
import type { AuthStore } from "../auth/index.ts";
import {
  type AgentCapabilities,
  type BenchCapabilities,
  type BenchJob,
  type BenchJobSpec,
  type BenchJobSubmission,
  type Benchmark,
  type BenchTask,
  capabilityAllows,
  isAgentMethod,
  isCliMethod,
  type Method,
  type MethodRevision,
  type ResolvedBinding,
} from "../contracts/index.ts";
import { methodIdentity } from "../harness/identity.ts";
import type { AgentRegistry } from "../harness/registry.ts";
import { inspectCandidate } from "../lib/candidate.ts";
import { contentDigest } from "../lib/content-digest.ts";
import { UserError } from "../lib/errors.ts";
import type { Store } from "../store/index.ts";
import { agentBlocker, jobRevision } from "./hub.ts";
import { connectorIssues, executionPolicySnapshot, type PolicyRegistry } from "./policies.ts";
import { bundleDigest, methodBasis, revisionOf } from "./revision.ts";
import { resolveBinding } from "./samples.ts";

export interface PlanningDeps {
  store: Store;
  agents: AgentRegistry;
  auth?: AuthStore;
  policies: PolicyRegistry;
}

type Expectations = Partial<
  Pick<
    z.output<typeof BenchJobSubmission>,
    "expectedRevisions" | "expectedIdentities" | "expectedBundleDigests" | "expectedPolicyDigests"
  >
>;

/** Pinned bundle digests name CLI methods that have bundles (checked before anything else). */
export function checkBundleExpectations(spec: BenchJobSpec, expected: Expectations): void {
  for (const name of Object.keys(expected.expectedBundleDigests ?? {})) {
    const method = spec.methods.find((item) => item.name === name);
    if (!method) throw new UserError(`${name}: expected bundle digest has no matching method`);
    if (!isCliMethod(method))
      throw new UserError(`${name}: expected bundle digest requires a CLI Agent method`);
    if (!method.bundle)
      throw new UserError(`${name}: expected bundle digest requires a method bundle`);
  }
}

/**
 * Each method against the benchmark and this node: kind, candidate protocol and source, Agent and
 * auth, and for Policy methods the frozen snapshot (written into the method) and semantic binding.
 */
export function checkConfigurations(
  deps: PlanningDeps,
  input: {
    spec: BenchJobSpec;
    benchmark: Benchmark;
    capabilities: BenchCapabilities | undefined;
    tasks: BenchTask[];
    expectedPolicyDigests: Expectations["expectedPolicyDigests"];
  },
): { resolvedBindings: Record<string, ResolvedBinding>; policyWarnings: string[] } {
  const { spec, benchmark, capabilities, tasks, expectedPolicyDigests } = input;
  const names = new Set<string>();
  const policyDigests = new Map(Object.entries(expectedPolicyDigests ?? {}));
  const resolvedBindings: Record<string, ResolvedBinding> = {};
  const policyWarnings: string[] = [];
  const plannedTasks = new Set(spec.samplePlan?.items.map((sample) => sample.taskId));
  for (const m of spec.methods) {
    if (names.has(m.name)) throw new UserError(`duplicate method name: ${m.name}`);
    names.add(m.name);
    if (capabilities && !capabilityAllows(capabilities.methods, m.agent))
      throw new UserError(`${benchmark.name} does not support ${m.agent} methods`);
    if (m.candidate) {
      if (capabilities?.candidateProtocol !== "orbit.candidate/1")
        throw new UserError(`${benchmark.name} does not support the orbit.candidate/1 protocol`);
      try {
        inspectCandidate(m.candidate.source, undefined, m.candidate.digest);
      } catch (error) {
        throw new UserError(`${m.name}: ${(error as Error).message}`);
      }
    }
    checkMethod(deps, m, capabilities?.requires ?? []);
    if (m.agent === "policy") {
      if (m.effort) throw new UserError(`${m.name}: effort is a CLI Agent option`);
      const policy = deps.policies.get(m.policyRef ?? "");
      const expectedDigest = policyDigests.get(m.name);
      if (!policy)
        throw new UserError(
          `${m.name}: unknown policy ${m.policyRef}${expectedDigest ? ". Refresh policies and review again." : ""}`,
        );
      const snapshot = structuredClone(executionPolicySnapshot(policy));
      if (expectedDigest && contentDigest(snapshot) !== expectedDigest)
        throw new UserError(
          `${m.name}: registered policy ${policy.name} changed since review. Refresh policies and review again.`,
        );
      policyDigests.delete(m.name);
      const issues = connectorIssues(policy);
      if (issues.length) throw new UserError(`${m.name}: ${issues.join("; ")}`);
      if (spec.calibration?.mode === "policy" && policy.kind !== "model")
        throw new UserError(
          "policy integration checks require a real model registration, not a calibration fixture",
        );
      m.policySnapshot = snapshot;
      const endpoint = capabilities?.embodied;
      if (!endpoint) throw new UserError("the benchmark has no independent policy contract");
      // Legacy OpenPI registrations use the native runner's five-step default.
      const policyReplanSteps = policy.replanSteps ?? 5;
      if (endpoint.replanSteps !== undefined && endpoint.replanSteps !== policyReplanSteps)
        throw new UserError(
          `${m.name}: policy replanSteps ${policyReplanSteps} differs from benchmark replanSteps ${endpoint.replanSteps}`,
        );
      try {
        resolvedBindings[m.name] = resolveBinding(
          endpoint.semanticProfile,
          policy.profile,
          endpoint.observationMap,
        );
      } catch (e) {
        throw new UserError(`${m.name}: ${(e as Error).message}`);
      }
      const { recommendedScope } = policy;
      if (recommendedScope) {
        if (!recommendedScope.profiles.includes(endpoint.profile))
          policyWarnings.push(
            `${m.name}: ${policy.name} recommends ${recommendedScope.profiles.join(", ")}. This plan uses ${endpoint.profile}.`,
          );
        const supportedTypes = recommendedScope.taskTypes;
        if (supportedTypes) {
          const outside = new Set(
            tasks.flatMap((task) => {
              const type = task.tags.taskType;
              return plannedTasks.has(task.id) && type && !supportedTypes.includes(type)
                ? [type]
                : [];
            }),
          );
          if (outside.size)
            policyWarnings.push(
              `${m.name}: ${policy.name} recommends ${supportedTypes.join(", ")}. The plan also includes ${[...outside].sort().join(", ")}.`,
            );
        }
      }
    }
  }
  for (const name of policyDigests.keys())
    throw new UserError(`${name}: expected policy digest has no matching policy method`);
  return { resolvedBindings, policyWarnings };
}

/**
 * Lineage, each method's revision and exact identity on this node, and the revisions, identities and
 * bundle digests the caller pinned.
 */
export async function resolveRevisions(
  deps: PlanningDeps,
  spec: BenchJobSpec,
  expected: Expectations,
): Promise<Record<string, MethodRevision>> {
  const { expectedRevisions, expectedIdentities, expectedBundleDigests } = expected;
  checkLineage(deps, spec);
  const revisions = await methodRevisions(deps, spec.methods);
  for (const [name, expected] of Object.entries(expectedBundleDigests ?? {}))
    if (revisions[name]?.basis.bundleDigest !== expected)
      throw new UserError(
        `${name}: expected bundle digest ${expected}, got ${revisions[name]?.basis.bundleDigest ?? "none"}; the method bundle changed since capture or review`,
      );
  for (const [name, expected] of Object.entries(expectedIdentities ?? {})) {
    const identity = revisions[name]?.identity;
    if (!identity)
      throw new UserError(`${name}: expected identity has no matching evaluated configuration`);
    if (!identity.exact)
      throw new UserError(
        `${name}: the exact identity cannot be verified (${identity.inexact.join("; ")})`,
      );
    if (identity.digest !== expected)
      throw new UserError(
        `${name}: expected identity ${expected}, got ${identity.digest}; the Harness, its dependencies or its settings changed`,
      );
  }
  for (const [name, expected] of Object.entries(expectedRevisions ?? {}))
    if (revisions[name]?.revision !== expected)
      throw new UserError(
        `${name}: expected configuration revision ${expected}, got ${revisions[name]?.revision ?? "none"}; reconcile the method, bundle or CLI before submitting`,
      );
  for (const [name, lineage] of Object.entries(spec.lineage))
    if (lineage.parent && lineage.parent === revisions[name]?.revision)
      throw new UserError(
        `${name}: parent revision matches this method; change the method or remove the parent to rerun it`,
      );
  return revisions;
}

/** Each method's content revision on this node at submission (design §7.2). */
async function methodRevisions(
  deps: PlanningDeps,
  methods: Method[],
): Promise<Record<string, MethodRevision>> {
  const out: Record<string, MethodRevision> = {};
  for (const m of methods) {
    if (!isAgentMethod(m)) continue;
    let cliVersion: string | null = null;
    const def = isCliMethod(m) ? deps.agents.get(m.agent) : null;
    if (def) cliVersion = (await deps.agents.info(def)).version ?? null;
    let digest: string | null = null;
    if (m.bundle)
      try {
        digest = bundleDigest(m.bundle);
      } catch (e) {
        throw new UserError(`${m.name}: method bundle: ${(e as Error).message}`);
      }
    const profile = m.auth ? deps.auth?.get(m.auth)?.profile : null;
    const authKind = profile?.kind ?? null;
    const model = m.model ?? profile?.model;
    // A policy is identified by its frozen snapshot; CLI Agents by version, model and auth.
    const approximate =
      m.agent === "policy"
        ? !m.policySnapshot
        : m.agent === "external" || !cliVersion || cliVersion === "unknown" || !model;
    out[m.name] = {
      ...revisionOf(
        methodBasis({ ...m, model }, { authKind, cliVersion, bundleDigest: digest }),
        approximate,
      ),
      identity: methodIdentity({
        method: m,
        definition: def,
        cli: def ? await deps.agents.host(def) : null,
        authKind,
        bundleDigest: digest,
        model: model ?? null,
      }),
    };
  }
  return out;
}

/** Lineage names methods of the job, a known parent revision and existing trials. */
function checkLineage(deps: PlanningDeps, spec: BenchJobSpec): void {
  const names = new Set(spec.methods.map((m) => m.name));
  let history: BenchJob[] | undefined;
  const known = (rev: string) => {
    history ??= deps.store.listJobs(-1);
    return history.some((j) =>
      j.spec.methods.some((m) => jobRevision(j, m.name)?.revision === rev),
    );
  };
  for (const [name, l] of Object.entries(spec.lineage)) {
    if (!names.has(name)) throw new UserError(`lineage names no method of this job: ${name}`);
    if (l.parent && !known(l.parent))
      throw new UserError(`${name}: parent revision ${l.parent} is not in any job`);
    for (const t of l.informedBy)
      if (!deps.store.getTrial(t)) throw new UserError(`${name}: trial not found: ${t}`);
  }
}

/** A method this node can run: a known Agent with matching capabilities and auth profile. */
export function checkMethod(
  deps: PlanningDeps,
  m: Method,
  requires: readonly (keyof AgentCapabilities)[] = [],
): void {
  if (m.agent === "external") return;
  if (!isCliMethod(m)) {
    if (m.auth || m.bundle || m.model)
      throw new UserError(`${m.name}: ${m.agent} takes no auth, model or bundle`);
    return;
  }
  const def = deps.agents.get(m.agent);
  if (!def) throw new UserError(`${m.name}: unknown Agent ${m.agent}; see \`orbit agent ls\``);
  // The same check the compatibility matrix shows (bench/hub.ts).
  const why = agentBlocker(def, undefined, requires);
  if (why) throw new UserError(`${m.name}: ${why}`);
  const entry = m.auth ? deps.auth?.get(m.auth) : null;
  if (!entry) throw new UserError(`${m.name}: auth profile not found: ${m.auth}`);
  if (!def.auth.kinds.includes(entry.profile.kind))
    throw new UserError(
      `${m.name}: ${m.agent} does not support ${entry.profile.kind} auth profiles`,
    );
  if (entry.profile.harness !== m.agent)
    throw new UserError(
      `${m.name}: auth profile ${m.auth} is for ${entry.profile.harness}, not ${m.agent}`,
    );
}
