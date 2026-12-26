// Two daemons in one process: a primary placing a run on a worker node over the cluster API. The
// `docker` on PATH is a fake that refuses every image, so the remote run fails at image preparation
// on the worker; this checks registration, authentication, code transfer, placement and mirroring
// without touching Docker. Real containers across nodes are an operator check (docs/guides/multi-node.md).
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type OrbitClient, tryConnect } from "../src/client/index.ts";
import { NodeClient } from "../src/cluster/client.ts";
import { orbitPaths } from "../src/config/paths.ts";
import { CLUSTER_PROTOCOL, isTerminal, NodeInfo, Run } from "../src/contracts/index.ts";
import { type StartedDaemon, startDaemon } from "../src/daemon/server.ts";
import { probeNode } from "../src/resources/probe.ts";

const home = mkdtempSync(join(tmpdir(), "orbit-cluster-daemon-"));
const bin = join(home, "bin");
mkdirSync(bin);
writeFileSync(
  join(bin, "docker"),
  `#!/bin/sh
case "$1:$2" in
  ps:*|rm:*) exit 0 ;;
  image:inspect) echo "Error: No such image: $5" >&2; exit 1 ;;
  inspect:*) echo "Error: No such object: $3" >&2; exit 1 ;;
esac
echo "fake docker: refused $1" >&2
exit 1
`,
);
chmodSync(join(bin, "docker"), 0o755);
process.env.PATH = `${bin}:${process.env.PATH}`;

const pPaths = orbitPaths({
  ORBIT_HOME: join(home, "primary"),
  ORBIT_NODE: "p0",
  ORBIT_GPUS: "none",
});
const wPaths = orbitPaths({
  ORBIT_HOME: join(home, "worker"),
  ORBIT_NODE: "w1",
  ORBIT_GPUS: "none",
});
const repo = join(home, "repo");
let primary: StartedDaemon;
let worker: StartedDaemon;
let client: OrbitClient;
let workerUrl: string;

let legacyUrl = "";
async function until<T>(f: () => Promise<T>, ok: (v: T) => boolean, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await f();
    if (ok(v) || Date.now() > end) return v;
    await new Promise((r) => setTimeout(r, 100));
  }
}

beforeAll(async () => {
  mkdirSync(repo);
  const git = (...a: string[]) => execFileSync("git", ["-C", repo, ...a], { stdio: "pipe" });
  git("init", "-q");
  writeFileSync(join(repo, "train.py"), "print('hi')\n");
  git("add", ".");
  git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init");

  // Resources are pinned so checks do not depend on the runner: a GitHub runner has 16 GB, less
  // than the default request of a test run.
  const opts = {
    port: 0,
    tickMs: 100,
    heartbeatMs: 200,
    syncMs: 200,
    probe: async () => ({
      ...(await probeNode(pPaths.data, { node: pPaths.node, gpus: pPaths.gpus })),
      cpu: { count: 8, load1: 0, busy: 0 },
      memory: { totalGB: 64, availableGB: 64 },
    }),
  };
  worker = await startDaemon(wPaths, opts);
  primary = await startDaemon(pPaths, {
    ...opts,
    link: async (host) =>
      new NodeClient(
        host === "legacy" ? legacyUrl : worker.url,
        host === "wrong" ? "wrong" : worker.cluster.workerToken(),
      ),
  });
  const c = await tryConnect(pPaths);
  if (!c) throw new Error("primary not reachable");
  client = c;
  workerUrl = worker.url;
});

afterAll(async () => {
  await primary?.stop();
  await worker?.stop();
  rmSync(home, { recursive: true, force: true });
});

describe("multi-node", () => {
  it("serves the cluster API only with the node token", async () => {
    expect((await fetch(`${workerUrl}/cluster/v1/info`)).status).toBe(401);
    const res = await fetch(`${workerUrl}/cluster/v1/info`, {
      headers: { authorization: `Bearer ${worker.cluster.workerToken()}` },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ name: "w1", protocol: CLUSTER_PROTOCOL });
    // The daemon API token is not a cluster token.
    const other = await fetch(`${workerUrl}/cluster/v1/info`, {
      headers: { authorization: `Bearer ${worker.token}` },
    });
    expect(other.status).toBe(401);
  });

  it("rejects an older cluster protocol before registering or sending work to the node", async () => {
    const res = await fetch(`${workerUrl}/cluster/v1/info`, {
      headers: { authorization: `Bearer ${worker.cluster.workerToken()}` },
    });
    const info = NodeInfo.parse(await res.json());
    let protocol = CLUSTER_PROTOCOL - 1;
    let workRequests = 0;
    const legacy = createHttpServer((request, response) => {
      if (request.url !== "/cluster/v1/info") workRequests++;
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ ...info, name: "legacy", protocol }));
    });
    await new Promise<void>((resolve) => legacy.listen(0, "127.0.0.1", resolve));
    try {
      const address = legacy.address();
      if (!address || typeof address === "string") throw new Error("fixture listener unavailable");
      legacyUrl = `http://127.0.0.1:${address.port}`;
      await expect(client.nodeAdd("legacy")).rejects.toThrow(
        `cluster protocol ${protocol}, this node ${CLUSTER_PROTOCOL}; upgrade Orbit on both`,
      );
      expect((await client.ledger()).nodes).toHaveLength(0);
      protocol = CLUSTER_PROTOCOL;
      await client.nodeAdd("legacy");
      protocol = CLUSTER_PROTOCOL - 1;
      // Recovery dispatches unconfirmed Runs directly, without placement's heartbeat check.
      const run = Run.parse({
        id: "protocol-recovery-fixture",
        node: "legacy",
        spec: {
          command: ["true"],
          image: "fixture/must-not-start",
          auth: "fixture",
          agentBundle: "/fixture/must-not-be-packed",
          agentBundleDigest: "a".repeat(64),
        },
        state: "starting",
        reason: null,
        exitCode: null,
        image: null,
        containerId: null,
        lease: null,
        code: null,
        cleanup: "pending",
        remote: true,
        note: "",
        createdAt: "2026-01-01T00:00:00Z",
        startedAt: null,
        endedAt: null,
      });
      expect(await primary.cluster.dispatch(run)).toMatchObject({
        ok: false,
        kind: "rejected",
        message: expect.stringContaining("upgrade Orbit on both"),
      });
      expect(workRequests).toBe(0);
      expect(primary.cluster.nodeStatus().find((node) => node.name === "legacy")?.online).toBe(
        false,
      );
    } finally {
      primary.cluster.removeNode("legacy");
      await new Promise<void>((resolve, reject) =>
        legacy.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });

  it("registers an SSH alias with authenticated worker transport", async () => {
    await expect(client.nodeAdd("wrong")).rejects.toThrow();
    await expect(client.nodeAdd("-F")).rejects.toThrow(/SSH host alias/);
    await expect(client.nodeAdd("http://old-host")).rejects.toThrow(/SSH host alias/);
    const n = await client.nodeAdd("w1");
    expect(n).toMatchObject({ url: "ssh://w1", mode: "execute", observeOnly: false });
    expect(JSON.stringify(n)).not.toContain(worker.cluster.workerToken());
    expect(n).toMatchObject({ name: "w1", online: true });
    expect(n.info?.resources.gpus).toEqual([]);
    const ledger = await client.ledger();
    expect(ledger.nodes.map((x) => x.name)).toEqual(["w1"]);
  });

  it("rejects runs no node can take, with a reason per node", async () => {
    const base = { command: ["true"], image: "orbit-test/none:1" };
    await expect(client.submit({ ...base, resources: { node: "nowhere" } })).rejects.toThrow(
      /pinned to nowhere/,
    );
    const data = join(home, "data");
    mkdirSync(data);
    await client.datasetPut({ name: "only-here", path: data });
    await expect(
      client.submit({
        ...base,
        resources: { node: "w1" },
        mounts: [{ dataset: "only-here", target: "/d", mode: "ro" }],
      }),
    ).rejects.toThrow(/dataset only-here not registered there/);
  });

  it("checks a run before submitting it, without creating one", async () => {
    const before = (await client.list()).length;
    const base = { command: ["true"], image: "orbit-test/none:1" };
    const ok = await client.check({
      ...base,
      mounts: [{ dataset: "only-here", target: "/d", mode: "ro" }],
    });
    const byName = Object.fromEntries(ok.checks.map((c) => [c.name, c]));
    expect(ok.ok).toBe(true);
    expect(byName["mount /d"]?.detail).toMatch(/dataset only-here \(ro\) on p0:/);
    expect(byName.image).toMatchObject({ ok: true, warn: true });
    expect(byName.output?.detail).toContain(pPaths.runs);
    expect(byName.placement?.detail).toMatch(/^resources fit on p0/);

    const pinned = await client.check({
      ...base,
      resources: { node: "w1" },
      mounts: [{ dataset: "only-here", target: "/d", mode: "ro" }],
    });
    expect(pinned.ok).toBe(false);
    expect(pinned.checks.find((c) => !c.ok)?.detail).toMatch(
      /w1: dataset only-here not registered/,
    );

    const missing = await client.check({
      ...base,
      mounts: [{ dataset: "absent", target: "/d", mode: "ro" }],
    });
    expect(missing.checks.find((c) => c.name === "mount /d")).toMatchObject({
      ok: false,
      detail: "dataset absent is not registered on any node",
    });

    const bad = await client.check({ ...base, project: join(home, "no-such-repo") });
    expect(bad).toMatchObject({ ok: false, checks: [{ name: "spec", ok: false }] });
    await expect(client.submit({ ...base, project: join(home, "no-such-repo") })).rejects.toThrow(
      /project not found/,
    );
    expect((await client.list()).length).toBe(before);
  });

  it("sends the code snapshot, places the run on the worker and mirrors its outcome", async () => {
    const input = {
      requestId: randomUUID(),
      spec: {
        command: ["python", "train.py"],
        image: "orbit-test/none:1",
        project: repo,
        resources: { node: "w1", cpus: 1, memGB: 1 },
      },
    };
    const r = await client.submit(input);
    const done = await until(
      () => client.get(r.id),
      (x: Run) => isTerminal(x.state) && x.cleanup !== "pending",
    );
    expect(done).toMatchObject({ remote: true, node: "w1", state: "failed", origin: null });
    expect(done.submission).toEqual(r.submission);
    expect(done.submission?.requestId).toBe(input.requestId);
    expect((await client.runSubmission(input.requestId)).run?.id).toBe(r.id);
    expect((await client.submit(input)).id).toBe(r.id);
    expect(done.reason).toMatch(/image|pull|fake docker/);
    expect(done.lease?.state).not.toBe("active");
    const events = (await client.events(r.id)).map((e) => e.kind);
    expect(events).toContain("placed");
    expect(events).toContain("dispatched");

    // The worker holds the same run, marked with its origin, and the code bundle it received.
    const w = worker.runs.get(r.id);
    expect(w).toMatchObject({ origin: "p0", node: "w1", remote: false });
    expect(w?.submission).toBeUndefined();
    expect(done.code?.commit).toBeTruthy();
    expect(w?.code?.commit).toBe(done.code?.commit);
    expect(existsSync(join(wPaths.runs, r.id, "workspace", "train.py"))).toBe(true);
  });

  it("forgets a node", async () => {
    await client.nodeRemove("w1");
    expect((await client.nodes()).length).toBe(0);
  });
});
