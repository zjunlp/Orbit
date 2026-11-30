import type { z } from "zod";
import {
  CurriculumEvidence,
  type CurriculumEvidenceInput,
  type CurriculumInput,
  CurriculumList,
  CurriculumOptions,
  CurriculumPlan,
  CurriculumView,
} from "../contracts/curriculum.ts";

type Call = <T extends z.ZodType>(
  schema: T,
  path: string,
  init?: { method?: string; body?: unknown; timeoutMs?: number },
) => Promise<z.infer<T>>;
export function curriculumClient(call: Call) {
  return {
    list: () => call(CurriculumList, "/bench/curricula").then((r) => r.plans),
    options: () => call(CurriculumOptions, "/bench/curricula/options"),
    create: (input: CurriculumInput) =>
      call(CurriculumPlan, "/bench/curricula", { method: "POST", body: input }),
    show: (id: string) => call(CurriculumView, `/bench/curricula/${encodeURIComponent(id)}`),
    evidence: (id: string, input: CurriculumEvidenceInput) =>
      call(CurriculumEvidence, `/bench/curricula/${encodeURIComponent(id)}/evidence`, {
        method: "POST",
        body: input,
      }),
  };
}
