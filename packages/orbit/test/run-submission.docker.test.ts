// Opt-in real Docker through a private Orbit daemon. No model, Agent CLI or image download.
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ServerType, serve } from "@hono/node-server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OrbitClient } from "../src/client/index.ts";
import { orbitPaths } from "../src/config/paths.ts";
import { isTerminal, Run, type RunSubmissionInput } from "../src/contracts/index.ts";
import { type StartedDaemon, startDaemon } from "../src/daemon/server.ts";
import * as docker from "../src/executor/docker.ts";
import { Store } from "../src/store/index.ts";

const image = process.env.ORBIT_TEST_IMAGE ?? "python:3.12-slim";
let home: string;
let daemon: StartedDaemon;
let client: OrbitClient;
let proxy: ServerType | undefined;
const accepted = Promise.withResolvers<void>();
const release = Promise.withResolvers<void>();
const delay = () => new Promise((resolve) => setTimeout(resolve, 100));
async function until(id: string, test: (run: Run) => boolean): Promise<Run> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const run = await client.get(id);
    if (test(run)) return run;
    if (Date.now() >= deadline)
      throw new Error(`Timed out: ${run.state}, ${run.reason}, cleanup=${run.cleanup}`);
    await delay();
  }
}
const restart = async () => {
  daemon = await startDaemon(orbitPaths({ ORBIT_HOME: home }), { port: 0, tickMs: 100 });
  client = new OrbitClient({ url: daemon.url, token: daemon.token, pid: process.pid });
};

describe.runIf(process.env.ORBIT_E2E === "1")("real recoverable run creation", () => {
  beforeAll(async () => {
    if (!(await docker.imageExists(image))) throw new Error(`Local image required: ${image}`);
    home = mkdtempSync(join(tmpdir(), "orbit-run-submission-real-"));
    await restart();
    const doctor = await client.doctor();
    expect(doctor.checks.find((check) => check.name === "docker")?.ok).toBe(true);
    const resources = await client.resources();
    expect(resources.cpu.count).toBeGreaterThanOrEqual(1);
    expect(resources.memory.availableGB).toBeGreaterThan(1);
  });

  afterAll(async () => {
    release.resolve();
    if (proxy)
      await new Promise<void>((resolve, reject) => {
        proxy?.close((error) => (error ? reject(error) : resolve()));
        if (proxy && "closeAllConnections" in proxy) proxy.closeAllConnections();
      });
    let safe = true;
    try {
      if (client)
        for (const run of await client.list({ limit: 100 })) {
          if (!isTerminal(run.state)) await client.cancel(run.id);
          const done = await until(
            run.id,
            (value) => isTerminal(value.state) && value.cleanup === "done",
          );
          if (done.lease && done.lease.state !== "released")
            throw new Error(`Lease not released: ${done.id}`);
        }
    } catch (error) {
      safe = false;
      throw error;
    } finally {
      await daemon?.stop();
      if (home && safe) rmSync(home, { recursive: true, force: true });
    }
  });

  it("recovers a dropped creation response and daemon restart without creating or executing twice", async () => {
    const requestId = randomUUID();
    const spec = {
      name: "Recover run creation",
      image,
      network: false,
      resources: { cpus: 1, memGB: 1, gpus: 0 },
      timeoutMin: 5,
      command: ["sh", "-c", 'echo once >> "$ORBIT_OUTPUT/created"; sleep 120'],
    };
    const input: RunSubmissionInput = { requestId, spec };
    // The real daemon has committed before this transport fixture drops only the caller's response.
    proxy = await new Promise<ServerType>((resolve) => {
      const listener = serve(
        {
          hostname: "127.0.0.1",
          port: 0,
          fetch: async (incoming) => {
            const response = await fetch(`${daemon.url}/api/v1/runs?folder=original`, {
              method: "POST",
              headers: {
                authorization: `Bearer ${daemon.token}`,
                "content-type": "application/json",
              },
              body: await incoming.text(),
            });
            const body = await response.text();
            accepted.resolve();
            await release.promise;
            return new Response(body, {
              status: response.status,
              headers: { "content-type": "application/json" },
            });
          },
        },
        () => resolve(listener),
      );
    });
    const address = proxy.address();
    if (!address || typeof address === "string") throw new Error("Proxy did not listen");
    const abort = new AbortController();
    const sent = fetch(`http://127.0.0.1:${address.port}`, {
      method: "POST",
      body: JSON.stringify(input),
      signal: abort.signal,
    });
    await accepted.promise;
    abort.abort();
    await expect(sent).rejects.toThrow();
    release.resolve();
    const saved = (await client.runSubmission(requestId)).run;
    if (!saved) throw new Error("Creation was not persisted by the real daemon");
    const repeats = await Promise.all([
      client.submit(input, "original"),
      client.submit(input, "original"),
    ]);
    expect(repeats.map((run) => run.id)).toEqual([saved.id, saved.id]);
    const running = await until(saved.id, (run) => run.state === "running");
    const container = running.containerId;
    if (!container) throw new Error("Run has no container");
    await expect
      .poll(() => {
        try {
          return readFileSync(join(daemon.runs.dirs(saved.id).output, "created"), "utf8");
        } catch {
          return "";
        }
      })
      .toBe("once\n");
    await client.move([saved.id], "moved/later");
    await daemon.stop();
    await restart();
    const recovered = await client.submit(input, "original");
    expect(recovered).toMatchObject({
      id: saved.id,
      containerId: container,
      folder: "moved/later",
      submission: saved.submission,
    });
    expect((await client.runSubmission(requestId)).run?.id).toBe(saved.id);
    expect(readFileSync(join(daemon.runs.dirs(saved.id).output, "created"), "utf8")).toBe("once\n");
    await expect(
      client.submit({ requestId, spec: { ...spec, command: ["false"] } }, "original"),
    ).rejects.toThrow(/different|conflict/i);
    expect(await client.list()).toHaveLength(1);
    expect(
      (await client.events(saved.id)).filter((event) => event.kind === "submitted"),
    ).toHaveLength(1);
    await client.cancel(saved.id);
    expect(
      await until(saved.id, (run) => isTerminal(run.state) && run.cleanup === "done"),
    ).toMatchObject({
      state: "cancelled",
      cleanup: "done",
      lease: { state: "released" },
    });
    expect(await docker.inspectContainer(container)).toBeNull();
    expect((await client.submit(input, "original")).id).toBe(saved.id);
    expect(await client.list()).toHaveLength(1);
  }, 90_000);

  it("waits for manual placement before leasing and executing once on the selected node", async () => {
    const input = {
      requestId: randomUUID(),
      spec: {
        name: "Manual placement check",
        manual: true,
        image,
        network: false,
        resources: { cpus: 1, memGB: 1, gpus: 0 },
        timeoutMin: 1,
        command: ["sh", "-c", 'echo placed >> "$ORBIT_OUTPUT/placed"'],
      },
    };
    const held = await client.submit(input);
    await daemon.runs.tick();
    const target = { mode: "target" as const, node: daemon.runs.nodeName };
    expect((await client.previewPlacement(held.id, target)).status).toBe("ready");
    expect(await client.get(held.id)).toMatchObject({
      placement: { mode: "manual" },
      state: "queued",
      lease: null,
      containerId: null,
    });
    await client.place(held.id, target);
    const done = await until(held.id, (r) => isTerminal(r.state) && r.cleanup === "done");
    expect(done).toMatchObject({
      state: "succeeded",
      lease: { state: "released", node: target.node },
      placement: target,
    });
    expect((await client.submit(input)).id).toBe(held.id);
    expect((await client.events(held.id)).filter((e) => e.kind === "leased")).toHaveLength(1);
    expect(readFileSync(join(daemon.runs.dirs(held.id).output, "placed"), "utf8")).toBe("placed\n");
  }, 60_000);

  it("retires live and queued Warm runs on upgrade while preserving ordinary execution", async () => {
    const spec = {
      image,
      command: ["sh", "-c", "sleep 120"],
      resources: { cpus: 1, memGB: 1, gpus: 0 },
    };
    const legacy = await client.submit(spec);
    const ordinary = await client.submit(spec);
    const live = await until(legacy.id, (r) => r.state === "running");
    await until(ordinary.id, (r) => r.state === "running");
    await daemon.stop();
    const store = new Store(orbitPaths({ ORBIT_HOME: home }).db);
    const warm = { startupMs: 1, readyAt: live.startedAt, closing: false, steps: [] };
    const saved = store.getRun(live.id);
    if (!saved) throw new Error("missing private test Run");
    const oldSpec = {
      ...saved.spec,
      timeoutMin: 10,
      warm: { idleTimeoutMin: 10, initialStepTimeoutMin: 10, maxSteps: 64 },
    };
    const queued = Run.parse({
      ...saved,
      id: `queued-${randomUUID()}`,
      spec: oldSpec,
      warm,
      state: "queued",
      containerId: null,
      lease: null,
      startedAt: null,
    });
    store.putRun({ ...saved, spec: oldSpec, warm });
    store.putRun(queued);
    const version = Number(store.db.prepare("PRAGMA user_version").get()?.user_version);
    store.db.exec(`PRAGMA user_version = ${version - 1}`);
    store.close();
    await restart();
    const ended = await until(live.id, (r) => isTerminal(r.state) && r.cleanup === "done");
    expect(ended).toMatchObject({
      state: "cancelled",
      lease: { state: "released" },
      warm,
      spec: { warm: oldSpec.warm },
    });
    expect(await docker.inspectContainer(live.containerId as string)).toBeNull();
    const neverStarted = await until(queued.id, (r) => isTerminal(r.state) && r.cleanup === "done");
    expect(neverStarted).toMatchObject({
      state: "cancelled",
      containerId: null,
      lease: null,
      warm,
    });
    expect((await client.get(ordinary.id)).state).toBe("running");
    await client.cancel(ordinary.id);
    await until(ordinary.id, (r) => isTerminal(r.state) && r.cleanup === "done");
  }, 90_000);
});
