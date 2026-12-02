import type {
  CurriculumEvidence,
  CurriculumEvidenceInput,
  CurriculumInput,
  CurriculumOptions,
  CurriculumPlan,
  CurriculumView,
} from "@zjunlp/orbit/contracts";
import { req } from "./api.ts";

export const curriculumApi = {
  list: () => req<{ plans: CurriculumPlan[] }>("/bench/curricula").then((r) => r.plans),
  options: () => req<CurriculumOptions>("/bench/curricula/options"),
  create: (input: CurriculumInput) =>
    req<CurriculumPlan>("/bench/curricula", { method: "POST", body: JSON.stringify(input) }),
  show: (id: string, signal?: AbortSignal) =>
    req<CurriculumView>(`/bench/curricula/${encodeURIComponent(id)}`, { signal }),
  evidence: (id: string, input: CurriculumEvidenceInput) =>
    req<CurriculumEvidence>(`/bench/curricula/${encodeURIComponent(id)}/evidence`, {
      method: "POST",
      body: JSON.stringify(input),
    }),
};
