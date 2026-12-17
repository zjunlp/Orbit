// Opt-in CPU check. The native gate holds one Docker slot until every competitor is queued.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { OrbitClient } from "../src/client/index.ts";
import { orbitPaths, writeConfig } from "../src/config/paths.ts";
import { isTerminal, type Run, SchedulingDecision } from "../src/contracts/index.ts";
import { startDaemon } from "../src/daemon/server.ts";
import { imageExists, inspectContainer } from "../src/executor/docker.ts";

const image = "alpine:latest";
const workloads = [
  { chain: "terminal", rounds: 1, solveMs: 5000 },
  {
    chain: "conditional",
    rounds: 0,
    solveMs: 10000,
    next: { gapMs: 40000, workMs: 1000, probability: 0.1 },
  },
  {
    chain: "certain",
    rounds: 2,
    solveMs: 1000,
    next: { gapMs: 30000, workMs: 1000, probability: 1 },
  },
  { chain: "urgent", rounds: 0, solveMs: 1000 },
];
const fifo = ["urgent", "terminal", "conditional", "certain"];
const lpt = ["urgent", "conditional", "terminal", "certain"];
const caas = ["urgent", "certain", "terminal", "conditional"];
const feedback = ["urgent", "conditional", "certain", "terminal"];
const lookahead = ["urgent", "certain", "conditional", "terminal"];

async function finished(client: OrbitClient, id: string): Promise<Run> {
  await expect
    .poll(async () => (await client.get(id)).cleanup, {
      timeout: 90_000,
      interval: 100,
    })
    .toBe("done");
  return client.get(id);
}

async function liveDaemon(policy?: string, adaptive = false) {
  const home = mkdtempSync(join(tmpdir(), "orbit-feedback-real-"));
  const paths = orbitPaths({ ORBIT_HOME: home });
  const ready = join(home, "ready");
  writeConfig(paths.config, {
    maxConcurrentDockerRuns: adaptive || policy === "static-split" ? 2 : 1,
  });
  if (adaptive) {
    vi.stubEnv("ORBIT_ADAPTIVE_CONCURRENCY", "1");
    vi.stubEnv("ORBIT_ADAPTIVE_WINDOW_SEC", "1");
    vi.stubEnv("ORBIT_ADAPTIVE_INFERENCE_FILE", join(home, "signal.json"));
  }
  vi.stubEnv("ORBIT_SCHEDULING_POLICY", policy);
  vi.stubEnv("ORBIT_STATIC_CHAINS", "a,b");
  vi.stubEnv("ORBIT_QUEUE_GRACE_SEC", "300");
  vi.stubEnv("ORBIT_CAAS_BAND_SEC", "inf");
  vi.stubEnv("ORBIT_MAX_STARTING", "4");
  const daemon = await startDaemon(paths, {
    port: 0,
    tickMs: 3000,
    self: [process.execPath, fileURLToPath(new URL("../src/bin.ts", import.meta.url))],
  });
  const client = new OrbitClient({ url: daemon.url, token: daemon.token, pid: process.pid });
  async function close() {
    let cleaned = false;
    try {
      writeFileSync(ready, "release");
      for (const run of await client.list()) {
        if (!isTerminal(run.state)) await client.cancel(run.id);
        await finished(client, run.id);
      }
      cleaned = true;
    } finally {
      await daemon.stop();
      vi.unstubAllEnvs();
      if (cleaned) rmSync(home, { recursive: true, force: true });
    }
  }
  return { client, ready, close, home };
}

describe.runIf(process.env.ORBIT_FEEDBACK_E2E === "1")("live feedback scheduling", () => {
  it("drains active leases before admitting Docker after an adaptive decrease", async () => {
    expect(await imageExists(image), "cache alpine:latest before running this check").toBe(true);
    const { client, ready, close, home } = await liveDaemon("caas-adapted", true);
    const resources = { gpus: 0, cpus: 1, memGB: 0.25 };
    try {
      const holders = [];
      for (let i = 0; i < 2; i++) {
        const gate = await client.submit({
          backend: "process",
          composeProjects: "sequential",
          command: ["sh", "-c", 'while [ ! -f "$1" ]; do sleep 0.1; done', "gate", ready],
          resources,
          timeoutMin: 2,
        });
        await expect
          .poll(async () => (await client.get(gate.id)).state, { timeout: 20000 })
          .toBe("running");
        holders.push(gate);
      }
      // Synthetic gateway pressure, real daemon, process leases and Docker cleanup.
      writeFileSync(
        join(home, "signal.json"),
        JSON.stringify({ observedAtMs: Date.now(), waiting: 2, latencyMs: 120 }),
      );
      const next = await client.submit({
        image,
        network: false,
        command: ["true"],
        resources,
        timeoutMin: 1,
        workload: {
          chain: "a",
          batch: "0",
          progress: { rounds: 0, sumMs: 0, releasedAtMs: Date.now() },
        },
      });
      await expect
        .poll(async () => (await client.resources()).admission, { timeout: 20000 })
        .toMatchObject({
          maxConcurrentDockerRuns: 1,
          activeDockerRuns: 2,
          adaptive: { ceiling: 2, limit: 1, last: { waiting: 2 } },
        });
      expect((await client.get(next.id)).state).toBe("queued");
      writeFileSync(ready, "release");
      const done = await finished(client, next.id);
      expect(done).toMatchObject({
        state: "succeeded",
        cleanup: "done",
        lease: { state: "released" },
      });
      expect(done.containerId).toBeTruthy();
      if (done.containerId) expect(await inspectContainer(done.containerId)).toBeNull();
      for (const holder of holders) {
        const result = await finished(client, holder.id);
        expect(result.state).toBe("succeeded");
        expect(Date.parse(String(done.lease?.createdAt))).toBeGreaterThanOrEqual(
          Date.parse(String(result.lease?.releasedAt)),
        );
      }
      const events = await client.events(next.id);
      expect(events.some((e) => e.kind === "concurrency" && JSON.parse(e.message).from === 2)).toBe(
        true,
      );
      const event = events.find((e) => e.kind === "scheduling");
      expect(SchedulingDecision.parse(JSON.parse(event?.message ?? "{}"))).toMatchObject({
        policy: "caas-adapted",
        adaptive: { limit: 1, ceiling: 2 },
        slots: 1,
      });
      expect((await client.ledger()).leases).toEqual([]);
    } finally {
      await close();
    }
  }, 120_000);

  it("holds a static-split slot until native cleanup while another chain starts", async () => {
    const { client, ready, close } = await liveDaemon("static-split");
    const submit = (chain: string, batch: string, wait: boolean) =>
      client.submit({
        backend: "process",
        composeProjects: "sequential",
        command: wait
          ? ["sh", "-c", 'while [ ! -f "$1" ]; do sleep 0.1; done', "gate", ready]
          : ["true"],
        resources: { gpus: 0, cpus: 1, memGB: 0.25 },
        timeoutMin: 2,
        workload: { chain, batch },
      });
    const running = (id: string) =>
      expect.poll(async () => (await client.get(id)).state, { timeout: 30_000 }).toBe("running");
    try {
      const first = await submit("a", "r1", true);
      await running(first.id);
      const queued = await submit("a", "r2", false);
      const peer = await submit("b", "r1", true);
      await running(peer.id);
      expect((await client.resources()).admission?.staticSplit).toMatchObject({
        dockerPerChain: 1,
        chains: [
          { chain: "a", docker: 1, cpus: 1, memGB: 0.25 },
          { chain: "b", docker: 1, cpus: 1, memGB: 0.25 },
        ],
      });
      expect(await client.get(queued.id)).toMatchObject({ state: "queued", lease: null });
      writeFileSync(ready, "release");
      const [holder, next, other] = await Promise.all(
        [first, queued, peer].map((r) => finished(client, r.id)),
      );
      for (const run of [holder, next, other])
        expect(run).toMatchObject({
          state: "succeeded",
          cleanup: "done",
          lease: { state: "released" },
        });
      expect(Date.parse(String(next?.lease?.createdAt))).toBeGreaterThanOrEqual(
        Date.parse(String(holder?.lease?.releasedAt)),
      );
      expect((await client.ledger()).leases).toEqual([]);
    } finally {
      await close();
    }
  }, 150_000);

  it("updates queued work and learns a successor from released leases", async () => {
    const { client, ready, close } = await liveDaemon("feedback-first");
    const releasedAtMs = Date.now() - 2000;
    const submit = (rounds: 0 | 1 | 2, phase: "solve" | "verify", hold = false) =>
      client.submit({
        backend: "process",
        composeProjects: "sequential",
        command: hold
          ? ["sh", "-c", 'while [ ! -f "$1" ]; do sleep 0.1; done', "gate", ready]
          : ["true"],
        resources: { gpus: 0, cpus: 1, memGB: 0.25 },
        timeoutMin: 2,
        tags: { phase },
        workload: {
          chain: "a",
          batch: `r${rounds}`,
          progress: { rounds, sumMs: ([0, 120, 380] as const)[rounds], releasedAtMs },
          online: {
            stage: "step",
            ...(rounds && {
              previous: `r${rounds - 1}`,
              continued: true,
              gapMs: rounds === 1 ? 120 : 260,
            }),
          },
        },
      });
    const measured = async ({ id }: Run) => {
      const run = await finished(client, id);
      expect(run.state).toBe("succeeded");
      if (!run.lease?.releasedAt) throw new Error("missing released lease");
      const ms = Date.parse(run.lease.releasedAt) - Date.parse(run.lease.createdAt);
      expect(ms).toBeGreaterThan(0);
      const events = (await client.events(id)).filter((event) => event.kind === "scheduling");
      expect(events).toHaveLength(1);
      const decision = SchedulingDecision.parse(JSON.parse(events[0]?.message ?? "{}"));
      expect(decision).toMatchObject({ id, policy: "feedback-first" });
      return { ms, forecast: decision.forecast };
    };
    try {
      const first = await submit(0, "solve", true);
      await expect
        .poll(async () => (await client.get(first.id)).state, { timeout: 30_000 })
        .toBe("running");
      const queued = await submit(0, "solve");
      await expect
        .poll(async () => (await client.get(queued.id)).reason, { timeout: 30_000 })
        .toContain("Docker concurrency");
      writeFileSync(ready, "release");
      const cold = await measured(first);
      expect(cold.forecast).toEqual({
        solveSamples: 0,
        verifySamples: 0,
        opportunities: 0,
        continuations: 0,
        workSamples: 0,
      });
      const sibling = await measured(queued);
      expect(sibling.forecast).toMatchObject({ solveSamples: 1, solveMs: cold.ms });
      expect((await client.get(queued.id)).spec.workload?.solveMs).toBeUndefined();

      const solve = await measured(await submit(1, "solve"));
      expect(solve.forecast).toMatchObject({
        solveSamples: 2,
        opportunities: 1,
        continuations: 1,
        workSamples: 0,
      });
      const verify = await measured(await submit(1, "verify"));
      expect(verify.forecast).toMatchObject({
        solveSamples: 3,
        verifySamples: 0,
        opportunities: 1,
        continuations: 1,
        workSamples: 0,
      });
      expect(verify.forecast?.next).toBeUndefined();
      expect(verify.forecast?.gapMs).toBe(120);

      const successor = await measured(await submit(2, "solve"));
      expect(successor.forecast).toEqual({
        solveSamples: 3,
        solveMs: [cold.ms, sibling.ms, solve.ms].sort((a, b) => a - b)[1],
        verifySamples: 1,
        verifyMs: verify.ms,
        opportunities: 2,
        continuations: 2,
        workSamples: 1,
        gapMs: 190,
        probability: 1,
        next: { gapMs: 190, workMs: solve.ms + verify.ms, probability: 1 },
      });
      expect((await client.ledger()).leases).toEqual([]);
    } finally {
      await close();
    }
  }, 150_000);

  it.each([
    { native: false, policy: undefined, order: fifo },
    { native: false, policy: "feedback-first", order: feedback },
    { native: true, policy: "fifo", order: fifo },
    { native: true, policy: "online-lpt", order: lpt },
    { native: true, policy: "caas-adapted", order: caas },
    { native: true, policy: "lookahead", order: lookahead },
    { native: false, policy: "lookahead", order: lookahead },
  ])(
    "respects explicit priority and cleanup under $policy (native=$native)",
    async ({ native, policy, order }) => {
      if (!native)
        expect(await imageExists(image), "cache alpine:latest before running this check").toBe(
          true,
        );
      const { client, ready, close } = await liveDaemon(policy);
      try {
        const resources = { gpus: 0, cpus: 1, memGB: 0.25 };
        const gate = await client.submit({
          backend: "process",
          composeProjects: "sequential",
          command: ["sh", "-c", 'while [ ! -f "$1" ]; do sleep 0.1; done', "gate", ready],
          resources,
          timeoutMin: 1,
        });
        await expect
          .poll(async () => (await client.get(gate.id)).state, { timeout: 15_000 })
          .toBe("running");
        const queued: Run[] = [];
        const releasedAtMs = Date.now() - 2000;
        for (const { rounds, ...hint } of workloads) {
          const workload =
            policy === "caas-adapted"
              ? {
                  chain: hint.chain,
                  batch: "round-1",
                  progress: { rounds, sumMs: 1000 * rounds, releasedAtMs },
                }
              : { ...hint, batch: "round-1" };
          const run = await client.submit({
            ...(native
              ? { backend: "process" as const, composeProjects: "sequential" as const }
              : { image }),
            resources,
            name: hint.chain,
            workload,
            priority: hint.chain === "urgent" ? 1 : 0,
            network: false,
            command: ["true"],
            timeoutMin: 1,
          });
          expect(run.spec.workload).toEqual(workload);
          queued.push(run);
        }
        await expect
          .poll(
            async () =>
              (await client.ledger()).queued.filter((q) => q.reason?.includes("Docker concurrency"))
                .length,
            { timeout: 15000 },
          )
          .toBe(queued.length);
        for (const run of queued) {
          const waiting = await client.get(run.id);
          expect(waiting.state).toBe("queued");
          expect(waiting.reason).toContain("Docker concurrency");
        }
        writeFileSync(ready, "release");
        const done = await Promise.all([gate, ...queued].map((run) => finished(client, run.id)));
        for (const run of done) {
          expect(run).toMatchObject({
            state: "succeeded",
            exitCode: 0,
            cleanup: "done",
            lease: { state: "released", cpus: resources.cpus, memGB: resources.memGB, gpuIds: [] },
          });
          if (run.spec.backend === "docker") expect(run.containerId).toBeTruthy();
          if (run.containerId) expect(await inspectContainer(run.containerId)).toBeNull();
        }
        done.sort((a, b) => String(a.lease?.createdAt).localeCompare(String(b.lease?.createdAt)));
        expect(done.map((r) => r.spec.workload?.chain)).toEqual([undefined, ...order]);
        const first = done[2] as Run;
        const decisions = (await client.events(first.id)).filter((e) => e.kind === "scheduling");
        expect(decisions).toHaveLength(policy ? 1 : 0);
        if (policy) {
          const decision = JSON.parse(decisions[0]?.message ?? "{}");
          expect(decision).toMatchObject({
            id: first.id,
            policy,
            feasibleChains: 3,
            feasibleRuns: 3,
            slots: 1,
            choices: {
              fifo: queued[0]?.id,
              ...(policy === "caas-adapted"
                ? { "caas-adapted": queued[2]?.id }
                : {
                    "online-lpt": queued[1]?.id,
                    "feedback-first": queued[1]?.id,
                    lookahead: queued[2]?.id,
                  }),
            },
          });
          expect(decision.fallback).toBeUndefined();
          expect(decision.planningMs).toBeGreaterThanOrEqual(0);
        }
        for (const [i, run] of done.entries()) {
          if (i > 0)
            expect(Date.parse(String(run.lease?.createdAt))).toBeGreaterThanOrEqual(
              Date.parse(String(done[i - 1]?.lease?.releasedAt)),
            );
        }
        expect((await client.ledger()).leases).toEqual([]);
      } finally {
        await close();
      }
    },
    150_000,
  );
});
