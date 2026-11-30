import type {
  BenchJob,
  ScenarioCalibration,
  ScenarioCalibrationRequest,
  ScenarioCreated,
  ScenarioCreateRequest,
  ScenarioPreview,
  ScenarioPreviewRequest,
} from "@zjunlp/orbit/contracts";
import { req } from "./api.ts";

export const scenariosApi = {
  preview: (body: ScenarioPreviewRequest) =>
    req<ScenarioPreview>("/bench/scenarios/preview", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  create: (body: ScenarioCreateRequest) =>
    req<ScenarioCreated>("/bench/scenarios", { method: "POST", body: JSON.stringify(body) }),
  calibrate: (name: string, body: ScenarioCalibrationRequest) =>
    req<BenchJob>(`/bench/scenarios/${encodeURIComponent(name)}/calibrate`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  calibration: (job: string, signal?: AbortSignal) =>
    req<ScenarioCalibration>(`/bench/scenarios/calibrations/${encodeURIComponent(job)}`, {
      signal,
    }),
};
