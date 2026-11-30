import type { Hono } from "hono";
import {
  calibrateScenario,
  createScenario,
  previewScenario,
  scenarioCalibration,
} from "../../bench/scenarios.ts";
import type { AppDeps } from "../app.ts";

export function registerScenarioRoutes(api: Hono, deps: AppDeps): void {
  api.post("/bench/scenarios/preview", async (c) => c.json(previewScenario(await c.req.json())));
  api.post("/bench/scenarios", async (c) =>
    c.json(await createScenario(deps.paths, await c.req.json()), 201),
  );
  api.post("/bench/scenarios/:name/calibrate", async (c) =>
    c.json(await calibrateScenario(deps.bench, c.req.param("name"), await c.req.json()), 201),
  );
  api.get("/bench/scenarios/calibrations/:job", (c) =>
    c.json(scenarioCalibration(deps.bench.job(c.req.param("job")))),
  );
}
