import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { tryConnect } from "../src/client/index.ts";
import { readDaemonInfo } from "../src/config/daemon-info.ts";
import { ensureHome, orbitPaths, privateStateCheck } from "../src/config/paths.ts";
import { LogChunk, Run } from "../src/contracts/index.ts";
import { type StartedDaemon, startDaemon } from "../src/daemon/server.ts";
import { httpErrorReporter } from "../src/lib/errors.ts";
import { Store } from "../src/store/index.ts";

const home = mkdtempSync(join(tmpdir(), "orbit-test-"));
const paths = orbitPaths({ ORBIT_HOME: home });
let daemon: StartedDaemon;

beforeAll(async () => {
  ensureHome(paths);
  chmodSync(paths.home, 0o775);
  mkdirSync(paths.runs);
  chmodSync(paths.runs, 0o775);
  const oldStore = new Store(paths.db);
  oldStore.close();
  chmodSync(paths.db, 0o644);
  daemon = await startDaemon(paths, { port: 0, tickMs: 200 });
  const store = new Store(paths.db);
  try {
    const at = "2026-10-16T00:00:00.000Z";
    store.putRun(
      Run.parse({
        id: "fixture",
        spec: { backend: "process", command: ["true"] },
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
      }),
    );
  } finally {
    store.close();
  }
  mkdirSync(daemon.runs.dirs("fixture").output, { recursive: true });
  writeFileSync(join(daemon.runs.dirs("fixture").output, "a b.txt"), "fixture output");
  writeFileSync(daemon.runs.dirs("fixture").log, "first line\nsecond line\n");
});
afterAll(async () => {
  await daemon.stop();
  rmSync(home, { recursive: true, force: true });
});

describe("daemon", () => {
  it("returns every polling failure but logs the repeated stack only once", async () => {
    const fail = vi.spyOn(daemon.runs, "recordDirs").mockImplementation(() => {
      throw new Error("fixture metrics unavailable");
    });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const metrics = () =>
      fetch(`${daemon.url}/api/v1/runs/fixture/metrics`, {
        headers: { authorization: `Bearer ${daemon.token}` },
      });
    try {
      for (let i = 0; i < 5; i++) {
        const res = await metrics();
        expect(res.status).toBe(500);
        expect(await res.json()).toEqual({ error: "fixture metrics unavailable" });
      }
      expect(
        log.mock.calls.filter(([label]) => String(label).startsWith("orbit HTTP")),
      ).toHaveLength(1);
    } finally {
      fail.mockRestore();
      log.mockRestore();
    }
    expect((await metrics()).status).toBe(200);
  });

  it("bounds distinct diagnostics per server and reports the omitted count", () => {
    const clock = vi.spyOn(performance, "now").mockReturnValue(1000);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const report = httpErrorReporter("fixture");
      const independent = httpErrorReporter("worker");
      for (let i = 0; i < 70; i++) report(new Error(`read ${i}`));
      expect(log).toHaveBeenCalledTimes(64);
      independent(new Error("read 0"));
      expect(log).toHaveBeenCalledTimes(65);
      clock.mockReturnValue(61_000);
      const failure = new Error("read 0");
      report(failure);
      expect(log).toHaveBeenLastCalledWith("fixture (6 earlier errors omitted):", failure);
      report(new Error("read 0"));
      expect(log).toHaveBeenCalledTimes(66);
      report(new Error("different failure"));
      expect(log).toHaveBeenLastCalledWith(
        "fixture (1 earlier errors omitted):",
        expect.any(Error),
      );
    } finally {
      log.mockRestore();
      clock.mockRestore();
    }
  });

  it("publishes its endpoint with a private token file", () => {
    expect(readDaemonInfo(paths)?.url).toBe(daemon.url);
    expect(statSync(paths.daemonFile).mode & 0o777).toBe(0o600);
    expect(privateStateCheck(paths).warn).toBe(false);
  });

  it("serves health and resources to an authorized client", async () => {
    const client = await tryConnect(paths);
    expect(client).not.toBeNull();
    expect((await client?.health())?.pid).toBe(process.pid);
    const r = await client?.resources();
    expect(r?.cpu.count).toBeGreaterThan(0);
    expect(r?.memory.totalGB).toBeGreaterThan(0);
  });

  it("rejects requests without the token", async () => {
    const res = await fetch(`${daemon.url}/api/v1/health`);
    expect(res.status).toBe(401);
  });

  it.each(["%", "%GG", "%E2%9C"])("returns 400 for malformed file escape %s", async (path) => {
    const res = await fetch(`${daemon.url}/api/v1/runs/fixture/files/${path}`, {
      headers: { authorization: `Bearer ${daemon.token}` },
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: expect.stringContaining("invalid path") });
  });

  it("still serves valid escaped filenames", async () => {
    const res = await fetch(`${daemon.url}/api/v1/runs/fixture/files/a%20b.txt`, {
      headers: { authorization: `Bearer ${daemon.token}` },
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("fixture output");
  });

  it("reads artifacts through the public client and reports a missing file", async () => {
    const client = await tryConnect(paths);
    expect(client).not.toBeNull();
    expect(await (await client?.file("fixture", "a b.txt"))?.text()).toBe("fixture output");
    await expect(client?.file("fixture", "missing")).rejects.toMatchObject({ status: 404 });
  });

  it("pages a Run by position, follows its sparse cursor and keeps older snapshots readable", async () => {
    const client = await tryConnect(paths);
    if (!client) throw new Error("Expected a local daemon");
    const store = new Store(paths.db);
    try {
      const id = "fixture";
      const after = (await client.events(id)).at(-1)?.seq ?? 0;
      const events = store.tx(() =>
        ["queued", "resource_sample", "note", "running", "resource_sample", "succeeded"].map(
          (kind, index) => {
            store.addEvent("other", "note", "another Run");
            return store.addEvent(id, kind, JSON.stringify({ index }));
          },
        ),
      );
      const through = events.at(-1)?.seq;
      expect(await client.events(id, after)).toEqual(events);
      const first = await client.eventPage(id, { after, limit: 2, view: "review" });
      expect(first).toEqual({
        events: events.slice(0, 2),
        next: events[1]?.seq,
        through,
        review: { total: 6, samples: 2, stepCount: 3, steps: [events[3], events[5]] },
      });
      const added = store.addEvent(id, "resource_sample", "{}");
      expect(await client.eventPage(id, { after, offset: 4, through, limit: 3 })).toEqual({
        events: events.slice(4),
        next: null,
        through,
      });
      expect(await client.eventPage(id, { after, through, limit: 2, view: "samples" })).toEqual({
        events: [events[1], events[4]],
        next: null,
        through,
      });
      expect(await client.eventPage(id, { after: through, limit: 50, view: "review" })).toEqual({
        events: [added],
        next: null,
        through: added.seq,
        review: { total: 1, samples: 1, stepCount: 0, steps: [] },
      });
      expect(await client.eventPage(id, { after: added.seq, limit: 50, view: "review" })).toEqual({
        events: [],
        next: null,
        through: added.seq,
        review: { total: 0, samples: 0, stepCount: 0, steps: [] },
      });
    } finally {
      store.close();
    }
  });

  it("rejects malformed event pages without silently loading the whole history", async () => {
    for (const query of [
      "limit=",
      "limit=0",
      "limit=1001",
      "limit=1&offset=-1",
      "limit=1&after=9&through=8",
      "offset=4",
      "view=review",
      "limit=1&view=unknown",
    ]) {
      const res = await fetch(`${daemon.url}/api/v1/runs/fixture/events?${query}`, {
        headers: { authorization: `Bearer ${daemon.token}` },
      });
      expect(res.status, query).toBe(400);
      await res.body?.cancel();
    }
  });

  it("sends attachment metadata only for successful log and artifact downloads", async () => {
    const download = (path: string, method = "GET") =>
      fetch(`${daemon.url}/api/v1/runs/fixture/${path}?download=1`, {
        method,
        headers: { authorization: `Bearer ${daemon.token}` },
      });
    const log = "one\n来自评测的日志\n";
    writeFileSync(daemon.runs.dirs("fixture").log, log);
    for (const [path, text] of [
      ["files/a%20b.txt", "fixture output"],
      ["log.txt", log],
    ] as const) {
      for (const method of ["HEAD", "GET"]) {
        const response = await download(path, method);
        expect(response.status).toBe(200);
        expect(response.headers.get("content-disposition")).toMatch(/^attachment/);
        expect(response.headers.get("content-length")).toBe(String(Buffer.byteLength(text)));
        expect(await response.text()).toBe(method === "HEAD" ? "" : text);
      }
    }
    const missing = await download("files/missing.txt");
    expect(missing.status).toBe(404);
    expect(missing.headers.has("content-disposition")).toBe(false);
    expect(missing.headers.get("content-type")).toContain("application/json");
    expect(await missing.json()).toMatchObject({ error: "not found" });
  });

  it.each(["-1", "1.5", "1e21", "9007199254740992", "NaN", "Infinity", "abc"])(
    "rejects non-safe or negative integer query numbers: %s",
    async (number) => {
      for (const route of [
        "/runs?limit=",
        "/bench/jobs?limit=",
        "/runs/fixture/events?after=",
        "/runs/fixture/logs?limit=",
        "/runs/fixture/wait?timeout=",
      ]) {
        const res = await fetch(`${daemon.url}/api/v1${route}${number}`, {
          headers: { authorization: `Bearer ${daemon.token}` },
        });
        expect(res.status, route).toBe(400);
        expect(await res.json()).toMatchObject({
          error: expect.stringContaining("non-negative safe integer"),
        });
      }
    },
  );

  it.each(["1.5", "1e21", "9007199254740992", "-9007199254740992", "NaN", "Infinity", "abc"])(
    "rejects non-safe integer log offsets: %s",
    async (number) => {
      const res = await fetch(`${daemon.url}/api/v1/runs/fixture/logs?offset=${number}`, {
        headers: { authorization: `Bearer ${daemon.token}` },
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({
        error: expect.stringContaining("safe integer"),
      });
    },
  );

  it.each([
    { state: "running", cleanup: "done", recordSync: undefined, live: true },
    { state: "succeeded", cleanup: "pending", recordSync: undefined, live: true },
    { state: "succeeded", cleanup: "done", recordSync: "pending", live: true },
    { state: "succeeded", cleanup: "done", recordSync: "complete", live: false },
  ] as const)(
    "reads metric tails according to collection state: %j",
    async ({ live, ...state }) => {
      const client = await tryConnect(paths);
      if (!client) throw new Error("fixture daemon not reachable");
      const original = daemon.runs.get.bind(daemon.runs);
      // Explicit Run-state fixture; HTTP, typed client and metric-file reads remain real.
      const get = vi.spyOn(daemon.runs, "get").mockImplementation((id) => {
        const run = original(id);
        return run && id === "fixture" ? { ...run, ...state } : run;
      });
      try {
        writeFileSync(daemon.runs.dirs("fixture").metrics, '{"loss":1}\ninvalid\n{"loss":0.5}');
        const result = await client.metrics("fixture");
        expect(result).toMatchObject({
          invalidLines: 1,
          invalidSamples: [{ line: 2, reason: "json" }],
          summary: { loss: live ? 1 : 0.5 },
        });
        expect(result.pendingLine).toBe(live ? true : undefined);
      } finally {
        get.mockRestore();
      }
    },
  );

  it("decodes metric sampling statistics and honors typed-client cancellation", async () => {
    const client = await tryConnect(paths);
    if (!client) throw new Error("fixture daemon not reachable");
    writeFileSync(
      daemon.runs.dirs("fixture").metrics,
      Array.from({ length: 5100 }, (_, step) => JSON.stringify({ step, loss: step })).join("\n"),
    );
    const result = await client.metrics("fixture");
    expect(result.series[0]).toMatchObject({ totalPoints: 5100, min: 0, max: 5099 });
    expect(result.series[0]?.points.length).toBeLessThanOrEqual(5000);
    expect(result.summary.loss).toBe(5099);
    await expect(
      client.metrics("fixture", AbortSignal.abort(new Error("fixture cancellation"))),
    ).rejects.toThrow("fixture cancellation");
  });

  it("reads the log tail from a negative offset", async () => {
    writeFileSync(daemon.runs.dirs("fixture").log, "first\nsecond\nthird\n");
    const get = async (offset: string) => {
      const res = await fetch(
        `${daemon.url}/api/v1/runs/fixture/logs?offset=${offset}&limit=4096`,
        {
          headers: { authorization: `Bearer ${daemon.token}` },
        },
      );
      expect(res.status).toBe(200);
      return LogChunk.parse(await res.json());
    };
    const tail = await get("-6");
    expect(tail.text).toBe("third\n");
    expect(tail.next).toBe(19);
    const whole = await get("-4096");
    expect(whole.text).toBe("first\nsecond\nthird\n");
    const head = await get("0");
    expect(head.text).toBe("first\nsecond\nthird\n");
  });

  it("replays an in-place recovered log that has already grown beyond its old cursor", async () => {
    const client = await tryConnect(paths);
    if (!client) throw new Error("fixture daemon not reachable");
    const file = daemon.runs.dirs("fixture").log;
    writeFileSync(file, "old output\n");
    const first = await client.logs("fixture", 0);
    const store = new Store(paths.db);
    try {
      store.addEvent("fixture", "recovered", "Synthetic recovery of retained output");
      writeFileSync(file, "recovered output from the beginning\n");
    } finally {
      store.close();
    }
    const recovered = await client.logs("fixture", first.next, undefined, first.revision);
    expect(recovered).toMatchObject({
      offset: 0,
      text: "recovered output from the beginning\n",
      reset: true,
      eof: true,
    });
    expect(recovered.revision).not.toBe(first.revision);
  });

  it("retries a log read when recovery changes its generation during the read", async () => {
    const client = await tryConnect(paths);
    if (!client) throw new Error("fixture daemon not reachable");
    const first = await client.logs("fixture", 0);
    const generation = vi.spyOn(daemon.runs, "logGeneration");
    generation.mockReturnValue(102).mockReturnValueOnce(101);
    try {
      const chunk = await client.logs("fixture", first.next, undefined, first.revision);
      expect(generation).toHaveBeenCalledTimes(4);
      expect(chunk).toMatchObject({ offset: 0, text: first.text, reset: true });
    } finally {
      generation.mockRestore();
    }
  });

  it("returns a retryable conflict instead of mixing continuously recovering log sources", async () => {
    const client = await tryConnect(paths);
    if (!client) throw new Error("fixture daemon not reachable");
    let value = 100;
    const generation = vi.spyOn(daemon.runs, "logGeneration").mockImplementation(() => ++value);
    try {
      await expect(client.logs("fixture", 0)).rejects.toMatchObject({ status: 409 });
      expect(generation).toHaveBeenCalledTimes(6);
    } finally {
      generation.mockRestore();
    }
  });

  it.each(["bad", "a".repeat(63), "A".repeat(64)])(
    "rejects invalid log revision %s",
    async (revision) => {
      const res = await fetch(`${daemon.url}/api/v1/runs/fixture/logs?revision=${revision}`, {
        headers: { authorization: `Bearer ${daemon.token}` },
      });
      expect(res.status).toBe(400);
    },
  );

  it.each(["", "0", "1", "1e3", "9007199254740991"])(
    "accepts safe integer limits and the empty default: %s",
    async (limit) => {
      const res = await fetch(`${daemon.url}/api/v1/runs?limit=${limit}`, {
        headers: { authorization: `Bearer ${daemon.token}` },
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        runs: [expect.objectContaining({ id: "fixture" })],
      });
    },
  );

  it("logs the browser in with a cookie and only redirects to local paths", async () => {
    const token = readDaemonInfo(paths)?.token ?? "";
    const login = (next: string) =>
      fetch(`${daemon.url}/login?token=${token}&next=${encodeURIComponent(next)}`, {
        redirect: "manual",
      });
    const ok = await login("/runs/x?tab=logs");
    expect(ok.headers.get("location")).toBe("/runs/x?tab=logs");
    const cookie = ok.headers.get("set-cookie")?.split(";")[0] ?? "";
    expect(cookie).toContain("orbit_token=");
    expect((await fetch(`${daemon.url}/api/v1/health`, { headers: { cookie } })).status).toBe(200);
    expect((await login("//evil.example")).headers.get("location")).toBe("/");
    expect((await login("https://evil.example")).headers.get("location")).toBe("/");
    expect((await login("/.//evil.example")).headers.get("location")).toBe("/");
    expect((await login(`${daemon.url}//evil.example`)).headers.get("location")).toBe("/");
  });

  it("refuses cross-site writes that rely on the cookie", async () => {
    const token = readDaemonInfo(paths)?.token ?? "";
    const cookie = `orbit_token=${token}`;
    const post = (headers: Record<string, string>) =>
      fetch(`${daemon.url}/api/v1/runs/none/cancel`, { method: "POST", headers });
    expect((await post({ cookie, origin: "https://evil.example" })).status).toBe(403);
    expect((await post({ cookie, "sec-fetch-site": "cross-site" })).status).toBe(403);
    // Same-origin browser requests and bearer clients reach the route (404: no such run).
    expect((await post({ cookie, origin: daemon.url })).status).toBe(404);
    expect((await post({ authorization: `Bearer ${token}` })).status).toBe(404);
  });

  it("redeems browser login codes over HTTP with the same session cookie", async () => {
    const client = await tryConnect(paths);
    if (!client) throw new Error("fixture daemon not reachable");
    const { code } = await client.loginCode();
    const redeem = () => fetch(`${daemon.url}/login?code=${code}`, { redirect: "manual" });
    const response = await redeem();
    expect(response.status).toBe(302);
    const cookie = response.headers.get("set-cookie")?.split(";")[0] ?? "";
    expect((await fetch(`${daemon.url}/api/v1/health`, { headers: { cookie } })).status).toBe(200);
    expect((await redeem()).status).toBe(401);
  });
});
