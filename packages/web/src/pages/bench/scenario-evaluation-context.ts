import type { BenchTaskList } from "@zjunlp/orbit/contracts";

export interface ScenarioEvaluationContext {
  benchmark: string;
  digest: string;
}

export function scenarioEvaluationHref(
  context: ScenarioEvaluationContext,
  href = "/bench/new",
): string {
  const query = new URLSearchParams(href.split("?")[1]);
  query.set("benchmark", context.benchmark);
  query.set("scenarioDigest", context.digest);
  return `/bench/new?${query}`;
}

export function scenarioEvaluationQuery(query: URLSearchParams): {
  context?: ScenarioEvaluationContext;
  error?: string;
  ordinaryHref: string;
} {
  const ordinary = new URLSearchParams(query);
  ordinary.delete("scenarioDigest");
  const ordinaryHref = `/bench/new${ordinary.size ? `?${ordinary}` : ""}`;
  if (!query.has("scenarioDigest")) return { ordinaryHref };
  const benchmark = query.get("benchmark") ?? "";
  const digest = query.get("scenarioDigest") ?? "";
  if (
    query.getAll("benchmark").length !== 1 ||
    query.getAll("scenarioDigest").length !== 1 ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(benchmark) ||
    !/^[a-f0-9]{64}$/.test(digest)
  )
    return {
      ordinaryHref,
      error:
        "This scenario evaluation link is incomplete or invalid. Open it again from the selected scenario version.",
    };
  return { context: { benchmark, digest }, ordinaryHref };
}

export function scenarioEvaluationIdentity(context?: ScenarioEvaluationContext): string {
  return context ? JSON.stringify([context.benchmark, context.digest]) : "";
}

export function scenarioEvaluationIssue(
  context: ScenarioEvaluationContext | undefined,
  benchmark: string,
  info: BenchTaskList | undefined,
): string | null {
  if (!context) return null;
  if (
    benchmark !== context.benchmark ||
    (info?.registration && info.registration.name !== context.benchmark)
  )
    return "This setup must use the registered environment named in the scenario link.";
  if (!info) return "Load this scenario's current registration before continuing.";
  if (
    info.registration?.adapter !== "scenario" ||
    info.registration.config.digest !== context.digest
  )
    return "This registration cannot be verified as the selected scenario version. Recheck it or explicitly open ordinary setup.";
  if (info.capabilities?.conditions.scenarioDigest !== context.digest)
    return "The registered scenario does not match the selected version. Restore that version or explicitly open ordinary setup to choose another environment.";
  if (!/^sha256:[a-f0-9]{64}$/.test(info.benchmarkDigest ?? ""))
    return "The environment review digest is unavailable. Recheck the scenario version before continuing.";
  return null;
}
