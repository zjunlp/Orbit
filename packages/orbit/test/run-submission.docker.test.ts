// Opt-in real Docker through a private Orbit daemon. No model, Agent CLI or image download.
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ServerType, serve } from "@hono/node-server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OrbitClient } from "../src/client/index.ts";
import { orbitPaths } from "../src/config/paths.ts";
import { isTerminal, type Run, type RunSubmissionInput } from "../src/contracts/index.ts";
import { type StartedDaemon, startDaemon } from "../src/daemon/server.ts";
import * as docker from "../src/executor/docker.ts";

const image = process.env.ORBIT_WARM_IMAGE ?? "python:3.12-slim";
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
    const run = await client.warm(id);
    if (test(run)) return run;
    if (Date.now() >= deadline)
      throw new Error(
        `Timed out: ${run.state}, ${run.reason}, cleanup=${run.cleanup}, step=${run.warm?.steps[0]?.state}`,
      );
    await delay();
  }
}
const restart = async () => {
  daemon = await startDaemon(orbitPaths({ ORBIT_HOME: home }), { port: 0, tickMs: 100 });
  client = new OrbitClient({ url: daemon.url, token: daemon.token, pid: process.pid });
};

describe.runIf(process.env.ORBIT_E2E === "1")("real recoverable warm creation", () => {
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
    const input: RunSubmissionInput = {
      requestId,
      spec: {
        name: "Recover warm creation",
        image,
        network: false,
        resources: { cpus: 1, memGB: 1, gpus: 0 },
        timeoutMin: 5,
        warm: { idleTimeoutMin: 2 },
        command: [
          "sh",
          "-c",
          'echo once >> /workspace/creations; cp /workspace/creations "$ORBIT_OUTPUT/created"',
        ],
      },
    };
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
    const first = await until(saved.id, (run) => run.warm?.steps[0]?.state === "succeeded");
    expect(first.warm?.steps).toHaveLength(1);
    expect(first.warm?.startupMs).toBeGreaterThan(0);
    const container = first.containerId;
    if (!container) throw new Error("Warm Run has no container");
    expect(readFileSync(join(daemon.runs.dirs(saved.id).workspace, "creations"), "utf8")).toBe(
      "once\n",
    );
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
    expect((await client.warm(saved.id)).warm?.steps).toHaveLength(1);
    expect(readFileSync(join(daemon.runs.dirs(saved.id).workspace, "creations"), "utf8")).toBe(
      "once\n",
    );
    await expect(
      client.submit({ ...input, spec: { ...input.spec, command: ["false"] } }, "original"),
    ).rejects.toThrow(/different|conflict/i);
    expect(await client.list()).toHaveLength(1);
    expect(
      (await client.events(saved.id)).filter((event) => event.kind === "submitted"),
    ).toHaveLength(1);
    await client.closeWarm(saved.id);
    expect(
      await until(saved.id, (run) => isTerminal(run.state) && run.cleanup === "done"),
    ).toMatchObject({
      state: "succeeded",
      cleanup: "done",
      lease: { state: "released" },
    });
    expect(await docker.inspectContainer(container)).toBeNull();
    expect((await client.submit(input, "original")).id).toBe(saved.id);
    expect(await client.list()).toHaveLength(1);
  }, 90_000);
});
