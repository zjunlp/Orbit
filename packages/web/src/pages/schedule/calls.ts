import type { ScheduleRun, ScheduleSpan } from "@zjunlp/orbit/contracts";

export type CallKind = "model" | "tool" | "backoff";

export function isCall(span: ScheduleSpan): span is ScheduleSpan & { kind: CallKind } {
  return span.kind === "model" || span.kind === "tool" || span.kind === "backoff";
}

export function elapsedMs(span: ScheduleSpan) {
  return span.durationMs ?? span.endMs - span.startMs;
}

export function measureCalls(run: ScheduleRun) {
  const model = { count: 0, ms: 0 };
  const tool = { count: 0, ms: 0 };
  const gateway = { count: 0, ms: 0 };
  const backoff = { count: 0, ms: 0 };
  let retries = 0,
    unsuccessful = 0;
  for (const span of run.calls ?? run.spans) {
    if (!isCall(span)) continue;
    const row = span.kind === "model" ? model : span.kind === "tool" ? tool : backoff;
    row.count++;
    row.ms += elapsedMs(span);
    if (span.kind === "model" && span.gatewayMs !== undefined) {
      gateway.count++;
      gateway.ms += span.gatewayMs;
    }
    if (span.kind === "model" && (span.attempt ?? 1) > 1) retries++;
    if (span.outcome && span.outcome !== "ok") unsuccessful++;
  }
  return { model, tool, gateway, backoff, retries, unsuccessful };
}

export function recordedStages(run: ScheduleRun, projected: ScheduleSpan[]): ScheduleSpan[] {
  if (!run.calls) return projected;
  const base = projected.filter((s) => !isCall(s));
  return base.concat(run.calls).sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
}

export function callNotes(span: ScheduleSpan) {
  return [
    span.endpoint,
    span.attempt && span.attempt > 1 ? `Attempt ${span.attempt}` : undefined,
    span.outcome && span.outcome !== "ok" ? span.outcome : undefined,
    span.gatewayMs !== undefined ? `Gateway ${+span.gatewayMs.toFixed(3)} ms` : undefined,
    span.inputTokens !== undefined ? `${span.inputTokens} in` : undefined,
    span.outputTokens !== undefined ? `${span.outputTokens} out` : undefined,
    span.waiting !== undefined ? `${span.waiting} waiting` : undefined,
    span.running !== undefined ? `${span.running} running` : undefined,
    span.kvCachePct !== undefined ? `KV ${+span.kvCachePct.toFixed(1)}%` : undefined,
    span.gpuPct !== undefined ? `GPU ${+span.gpuPct.toFixed(1)}%` : undefined,
    span.ttftMs !== undefined ? `TTFT ${+span.ttftMs.toFixed(2)} ms` : undefined,
    span.tpotMs !== undefined ? `TPOT ${+span.tpotMs.toFixed(2)} ms` : undefined,
  ]
    .filter(Boolean)
    .join(" · ");
}
