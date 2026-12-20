import { realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import type {
  ScheduleCall,
  SchedulePending,
  ScheduleRun,
  ScheduleSpan,
} from "../contracts/index.ts";
import {
  SCHEDULE_TRACE_LIMITS,
  validateScheduleCall,
  validateSchedulePending,
} from "../contracts/schedule-trace.ts";
import { outputFile, readEvidence } from "../records/index.ts";

const maxBytes = 2 * 1024 * 1024;
const maxCalls = SCHEDULE_TRACE_LIMITS.callsPerRun;

function decode(text: string, execution: ScheduleSpan, running: boolean) {
  const calls: ScheduleCall[] = [];
  const ids = new Set<string>();
  const starts = new Map<string, SchedulePending>();
  let clean = text.endsWith("\n");
  let sealed = false;
  const lines = text.trimEnd().split("\n", maxCalls * 2 + 2);
  for (const line of lines) {
    if (sealed) {
      clean = false;
      break;
    }
    try {
      if (line.length > 1024) {
        clean = false;
        continue;
      }
      const value = JSON.parse(line);
      if (value?.kind === "complete") {
        sealed = true;
        clean &&= Object.keys(value).length === 2 && value.count === calls.length;
        continue;
      }
      if (value?.kind === "begin") {
        const { activity, kind: _, ...rest } = value;
        const start = validateSchedulePending({ ...rest, kind: activity });
        if (
          starts.size + ids.size >= maxCalls ||
          starts.has(start.callId) ||
          ids.has(start.callId) ||
          start.startMs < execution.startMs ||
          start.startMs >= execution.endMs
        ) {
          clean = false;
          continue;
        }
        starts.set(start.callId, start);
        continue;
      }
      const call = validateScheduleCall(value);
      const opening = starts.get(call.callId);
      if (
        (!opening && starts.size + ids.size >= maxCalls) ||
        (opening && (opening.kind !== call.kind || opening.startMs !== call.startMs)) ||
        ids.has(call.callId) ||
        call.startMs < execution.startMs ||
        call.startMs >= execution.endMs ||
        call.endMs > execution.endMs
      ) {
        clean = false;
        continue;
      }
      starts.delete(call.callId);
      ids.add(call.callId);
      calls.push(call);
    } catch {
      clean = false;
    }
  }
  calls.sort((a, b) => a.startMs - b.startMs);
  const pending = [...starts.values()].sort((a, b) => a.startMs - b.startMs);
  if (clean && sealed && !pending.length) return { calls, timing: "complete" as const };
  return {
    calls,
    timing: "partial" as const,
    ...(pending.length ? { pending } : {}),
    timingIssue: pending.length
      ? running
        ? "Open calls"
        : "Interrupted calls"
      : running
        ? "Collecting"
        : sealed
          ? "Invalid records"
          : "Incomplete capture",
  };
}

// The only source of attribution is this Run's declared Agent home. A snapshot
// may race a write, or precede Harbor copying the home back from its environment.
export async function attachAgentTiming(
  row: ScheduleRun,
  agentDir: string,
  home: string,
  execution: ScheduleSpan,
  running = false,
) {
  row.timingIssue = running ? "Awaiting evidence" : "No timing file";
  try {
    const root = await realpath(agentDir);
    const dir = resolve(root, home);
    if ((await realpath(dir)) !== dir) return;
    const file = await outputFile(agentDir, join(home, "orbit-timing.jsonl"));
    if (!file) return;
    if (file.size > maxBytes) {
      await file.body.cancel();
      row.timing = "partial";
      row.timingIssue = "File exceeds limit";
      row.calls = [];
      return;
    }
    const { data } = await readEvidence(file.body, maxBytes);
    const timing = decode(data.toString("utf8"), execution, running);
    delete row.timingIssue;
    Object.assign(row, timing);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") row.timingIssue = "Unreadable evidence";
  }
}
