import { z } from "zod";
import { SCHEDULE_TRACE_LIMITS as limits, validateScheduleTrace } from "./schedule-trace.ts";

export type {
  ScheduleCall,
  SchedulePending,
  ScheduleRun,
  ScheduleSeries,
  ScheduleSpan,
  ScheduleWait,
} from "./schedule-trace.ts";

const label = z
  .string()
  .min(1)
  .max(limits.text)
  .regex(/^[^\p{Cc}]*$/u)
  .refine((s) => !!s.trim());
const capacity = z.int().min(1).max(limits.capacity);

export const ScheduleTraceRequest = z
  .strictObject({
    jobIds: z
      .array(label)
      .min(1)
      .max(limits.jobs)
      .refine((ids) => new Set(ids).size === ids.length, "duplicate job ID"),
    title: label.optional(),
    capacity: capacity.optional(),
    maxStarting: capacity.optional(),
    fromMs: z.int().min(0).max(8_640_000_000_000_000).optional(),
    toMs: z.int().positive().max(8_640_000_000_000_000).optional(),
  })
  .refine(
    (r) => r.fromMs === undefined || r.toMs === undefined || r.fromMs < r.toMs,
    "empty time window",
  );
export type ScheduleTraceRequest = z.infer<typeof ScheduleTraceRequest>;

export const ScheduleTrace = z.unknown().transform((value, ctx) => {
  try {
    return validateScheduleTrace(value);
  } catch (error) {
    ctx.addIssue({
      code: "custom",
      message: error instanceof Error ? error.message : "Invalid schedule trace",
    });
    return z.NEVER;
  }
});
export type ScheduleTrace = z.infer<typeof ScheduleTrace>;
