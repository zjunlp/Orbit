// In-memory store and HTTP handlers, with an explicit run-service facade; no daemon or executor.
import { EventEmitter } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import { OrbitClient } from "../src/client/index.ts";
import { Run, RunFilter as RunFilterSchema } from "../src/contracts/index.ts";
import { type AppDeps, createApp } from "../src/daemon/app.ts";
import type { RunService } from "../src/runs/service.ts";
import { type RunFilter, Store } from "../src/store/index.ts";

const stores: Store[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  for (const store of stores.splice(0)) store.close();
});
function fixture(count: number) {
  const store = new Store(":memory:");
  stores.push(store);
  const at = "2026-10-16T00:00:00.000Z";
  const make = (id: string) =>
    Run.parse({
      id,
      spec: { backend: "process", command: ["true"], group: "fixture" },
      folder: "parent/child",
      state: "succeeded",
      reason: null,
      exitCode: 0,
      node: "fixture",
      image: null,
      containerId: null,
      lease: null,
      code: null,
      cleanup: "done",
      note: "",
      createdAt: at,
      startedAt: at,
      endedAt: at,
    });
  store.tx(() => {
    for (let i = 0; i < count; i++) store.putRun(make(`run-${String(i).padStart(4, "0")}`));
  });
  const runs = Object.assign(new EventEmitter(), {
    storeList: (filter: RunFilter) => store.listRuns(filter),
  }) as unknown as RunService;
  const token = "fixture-token";
  const app = createApp({ runs, token, webDir: null, startedAt: at } as AppDeps);
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => app.request(url, init));
  const client = new OrbitClient({ url: "http://orbit.test", token, pid: 0 });
  const makeWarm = (id: string) => {
    const run = make(id);
    return Run.parse({
      ...run,
      spec: { ...run.spec, backend: "docker", image: "fixture", timeoutMin: 10, warm: {} },
      state: "running",
      cleanup: "pending",
      createdAt: "2026-10-15T00:00:00.000Z",
      endedAt: null,
    });
  };
  return { store, app, client, token, make, makeWarm };
}

it("loads more than 1000 runs without omissions when creation times tie and the cursor row is deleted", async () => {
  const { client, store, make } = fixture(1125);
  const first = await client.listPage({ limit: 1000 });
  expect(first.runs).toHaveLength(1000);
  const cursor = first.next;
  if (!cursor) throw new Error("missing cursor");
  store.deleteRuns([cursor.id]);
  store.putRun({ ...make("new"), createdAt: "2026-10-17T00:00:00.000Z" });
  const second = await client.listPage({ limit: 1000, before: cursor });
  expect(second.runs).toHaveLength(125);
  expect(second.next).toBeNull();
  const ids = [...first.runs, ...second.runs].map((r) => r.id);
  expect(new Set(ids).size).toBe(1125);
  expect(ids).not.toContain("new");
  expect(await client.list({ limit: 1000, before: cursor })).toEqual(second.runs);
});

it("combines cursors with state, folder and group filters and ends at an empty page", async () => {
  const { client } = fixture(4);
  const query = { limit: 2, states: ["succeeded" as const], group: "fixture", folder: "parent" };
  const first = await client.listPage(query);
  const second = await client.listPage({ ...query, before: first.next ?? undefined });
  const last = await client.listPage({ ...query, before: second.next ?? undefined });
  expect([...first.runs, ...second.runs].map((r) => r.id)).toEqual([
    "run-0003",
    "run-0002",
    "run-0001",
    "run-0000",
  ]);
  expect(last).toEqual({ runs: [], next: null });
  expect(await client.list({ ...query, folder: "other", before: first.next ?? undefined })).toEqual(
    [],
  );
});

it.each(["bad-json", "null", "{}", '{"createdAt":"","id":"x"}', '{"createdAt":"a","id":1}'])(
  "rejects malformed cursor %s",
  async (before) => {
    const { app, token } = fixture(0);
    const res = await app.request(`/api/v1/runs?before=${encodeURIComponent(before)}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(400);
  },
);

it("finds an older active warm environment behind more than 300 ordinary benchmark runs", async () => {
  const { store, client, makeWarm } = fixture(350);
  const warm = makeWarm("old-active-environment");
  store.putRun(warm);
  expect((await client.list({ limit: 300 })).some((run) => run.id === warm.id)).toBe(false);
  expect(
    (await client.list({ warm: true, states: ["running"], limit: 300 })).map((run) => run.id),
  ).toEqual([warm.id]);
  expect(await client.list({ warm: false, limit: 400 })).toHaveLength(350);
  expect(await client.list({ limit: 400 })).toHaveLength(351);
});

it.each([true, false])(
  "paginates warm=%s before limiting, with no omissions or duplicate tied timestamps",
  async (warm) => {
    const { store, client, makeWarm } = fixture(23);
    for (let i = 0; i < 9; i++) store.putRun(makeWarm(`warm-${i}`));
    const query = {
      warm,
      limit: 4,
      group: "fixture",
      folder: "parent",
      states: [warm ? ("running" as const) : ("succeeded" as const)],
    };
    const rows: Run[] = [];
    let page = await client.listPage(query);
    for (let i = 0; ; i++) {
      if (i > 10) throw new Error("pagination did not finish");
      rows.push(...page.runs);
      if (!page.next) break;
      page = await client.listPage({ ...query, before: page.next });
    }
    const expected = warm
      ? Array.from({ length: 9 }, (_, i) => `warm-${8 - i}`)
      : Array.from({ length: 23 }, (_, i) => `run-${String(22 - i).padStart(4, "0")}`);
    expect(rows.map((run) => run.id)).toEqual(expected);
    expect(new Set(rows.map((run) => run.id)).size).toBe(expected.length);
    expect(rows.every((run) => Boolean(run.spec.warm) === warm)).toBe(true);
    expect(await client.list({ ...query, folder: "other" })).toEqual([]);
  },
);

it.each(["", "1", "0", "yes", "FALSE", "null"])(
  "rejects invalid warm query %s instead of silently broadening the list",
  async (warm) => {
    const { app, token } = fixture(1);
    const response = await app.request(`/api/v1/runs?warm=${warm}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(response.status).toBe(400);
  },
);

it("shares a boolean warm filter contract with false distinct from omission", () => {
  expect(RunFilterSchema.parse({ warm: false })).toEqual({ warm: false });
  expect(RunFilterSchema.parse({})).toEqual({});
  expect(RunFilterSchema.safeParse({ warm: "false" }).success).toBe(false);
});
