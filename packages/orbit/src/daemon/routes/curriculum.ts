import type { Hono } from "hono";
import {
  createCurriculum,
  curriculumOptions,
  curriculumView,
  recordCurriculumEvidence,
} from "../../bench/curriculum.ts";
import type { AppDeps } from "../app.ts";

export function registerCurriculumRoutes(api: Hono, deps: AppDeps): void {
  api.get("/bench/curricula/options", (c) => c.json(curriculumOptions(deps.store)));
  api.get("/bench/curricula", (c) => c.json({ plans: deps.store.listCurricula() }));
  api.post("/bench/curricula", async (c) =>
    c.json(createCurriculum(deps.store, await c.req.json()), 201),
  );
  api.get("/bench/curricula/:id", (c) => c.json(curriculumView(deps.store, c.req.param("id"))));
  api.get("/bench/curricula/:id/next", (c) =>
    c.json({ next: curriculumView(deps.store, c.req.param("id")).next }),
  );
  api.post("/bench/curricula/:id/evidence", async (c) =>
    c.json(
      recordCurriculumEvidence(deps.store, deps.paths, c.req.param("id"), await c.req.json()),
      201,
    ),
  );
}
