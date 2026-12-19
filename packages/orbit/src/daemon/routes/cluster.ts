import type { Hono } from "hono";
import {
  type Dataset,
  DatasetInput,
  NodeAddInput,
  type NodeStatus,
} from "../../contracts/index.ts";
import { NotFoundError, UserError } from "../../lib/errors.ts";
import { tokenMatches } from "../../lib/tokens.ts";
import type { AppDeps } from "../app.ts";

export function registerClusterRoutes(api: Hono, deps: AppDeps): void {
  const { cluster, datasets } = deps;
  api.get("/cluster/nodes", (c) =>
    c.json<{ nodes: NodeStatus[] }>({ nodes: cluster.nodeStatus() }),
  );
  api.post("/cluster/nodes", async (c) => {
    const input = NodeAddInput.parse(await c.req.json());
    return c.json(await cluster.addNode(input.host, input.observeOnly), 201);
  });
  api.delete("/cluster/nodes/:name", (c) => {
    if (!cluster.removeNode(c.req.param("name"))) throw new NotFoundError("node not found");
    return c.json({ ok: true });
  });
  api.post("/cluster/session", (c) => {
    if (!tokenMatches(c.req.header("authorization"), deps.token))
      return c.json({ error: "bearer token required" }, 401);
    c.header("cache-control", "no-store");
    return c.json({ token: cluster.workerToken(), port: Number(new URL(c.req.url).port) });
  });

  api.get("/datasets", (c) => c.json<{ datasets: Dataset[] }>({ datasets: datasets.list() }));
  api.post("/datasets", async (c) => {
    const input = DatasetInput.parse(await c.req.json());
    try {
      return c.json(datasets.put(input), 201);
    } catch (e) {
      throw new UserError((e as Error).message);
    }
  });
  api.delete("/datasets/:name", (c) => {
    if (!datasets.remove(c.req.param("name"))) throw new NotFoundError("dataset not found");
    return c.json({ ok: true });
  });
}
