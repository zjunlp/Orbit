import type { Hono } from "hono";
import {
  calibrateScenario,
  createScenario,
  inspectScenario,
  latestScenarioCalibration,
  previewScenario,
  registeredScenarioDraft,
  scenarioCalibration,
} from "../../bench/scenarios.ts";
import { BenchSubmissionConflict } from "../../bench/service.ts";
import type { AppDeps } from "../app.ts";

export function registerScenarioRoutes(api: Hono, deps: AppDeps): void {
  api.post("/bench/scenarios/preview", async (c) => c.json(previewScenario(await c.req.json())));
  api.post("/bench/scenarios", async (c) =>
    c.json(await createScenario(deps.paths, await c.req.json()), 201),
  );
  api.post("/bench/scenarios/inspect", async (c) => {
    c.header("Cache-Control", "no-store");
    return c.json(inspectScenario(deps.paths, await c.req.json()));
  });
  api.get("/bench/scenarios/:name/draft", (c) => {
    c.header("Cache-Control", "no-store");
    return c.json(registeredScenarioDraft(deps.bench, c.req.param("name")));
  });
  api.post("/bench/scenarios/:name/calibrate", async (c) => {
    c.header("Cache-Control", "no-store");
    try {
      return c.json(
        await calibrateScenario(deps.bench, c.req.param("name"), await c.req.json()),
        201,
      );
    } catch (error) {
      if (error instanceof BenchSubmissionConflict) return c.json({ error: error.message }, 409);
      throw error;
    }
  });
  api.get("/bench/scenarios/:name/calibration", (c) => {
    c.header("Cache-Control", "no-store");
    return c.json(
      latestScenarioCalibration(deps.bench, c.req.param("name"), (id) => deps.runs.get(id)),
    );
  });
  api.get("/bench/scenarios/calibrations/:job", (c) => {
    c.header("Cache-Control", "no-store");
    return c.json(
      scenarioCalibration(deps.bench.job(c.req.param("job")), (id) => deps.runs.get(id)),
    );
  });
}
