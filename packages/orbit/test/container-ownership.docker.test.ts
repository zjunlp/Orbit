// Real CPU Docker and daemon restarts. Only the interrupted startup records are synthetic.
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempDisposableSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { orbitPaths } from "../src/config/paths.ts";
import { Lease, Run } from "../src/contracts/index.ts";
import { startDaemon } from "../src/daemon/server.ts";
import { cleanupServices } from "../src/executor/container/services.ts";
import * as docker from "../src/executor/docker.ts";
import { LABEL_ATTEMPT, LABEL_HOME, LABEL_PARENT, LABEL_RUN } from "../src/executor/layout.ts";
import { newId } from "../src/lib/ids.ts";
import { Store } from "../src/store/index.ts";

const image = "python:3.12-slim";
const live = it.runIf(process.env.ORBIT_E2E === "1");

live(
  "keeps a running main container with an inherited parent during another Run's cleanup",
  async () => {
    const homeLabel = randomUUID();
    const parent = newId();
    const other = newId();
    const store = new Store(":memory:");
    const created = new Set<string>();
    const remaining = () => docker.containersWithLabel(LABEL_PARENT, parent, homeLabel);
    function launch(name: string, run?: string) {
      const id = execFileSync(
        "docker",
        [
          "run",
          "-d",
          "--pull=never",
          "--name",
          name,
          "--network=none",
          "--label",
          `${LABEL_PARENT}=${parent}`,
          "--label",
          `${LABEL_HOME}=${homeLabel}`,
          ...(run ? ["--label", `${LABEL_RUN}=${run}`] : []),
          "-e",
          "NVIDIA_VISIBLE_DEVICES=void",
          image,
          "sleep",
          "300",
        ],
        { encoding: "utf8", timeout: 30_000 },
      ).trim();
      created.add(id);
      return id;
    }
    const at = new Date().toISOString();
    try {
      const main = launch(`orbit-${other}`, other);
      const sidecar = launch(`orbit-${parent}-db`, other);
      launch(`orbit-${parent}-child`);
      const run = Run.parse({
        id: parent,
        spec: { image, command: ["true"], services: [{ name: "db", image }] },
        state: "succeeded",
        reason: null,
        exitCode: 0,
        node: "fixture",
        image: null,
        containerId: null,
        lease: null,
        code: null,
        cleanup: "pending",
        note: "",
        services: [{ name: "db", containerId: sidecar, failure: null }],
        createdAt: at,
        startedAt: at,
        endedAt: at,
      });
      store.putRun(run);
      store.putRun({
        ...run,
        id: other,
        services: [],
        state: "running",
        containerId: main,
        endedAt: null,
        exitCode: null,
      });
      expect(await cleanupServices({ homeLabel, store, stopped: false }, run)).toBe(true);
      expect(await remaining()).toEqual([main]);
      expect(await docker.inspectContainer(main)).toMatchObject({ running: true });
    } finally {
      store.close();
      const ids = await remaining();
      expect(ids).not.toBeNull();
      for (const id of ids ?? []) {
        expect(created.has(id)).toBe(true);
        expect(await docker.removeContainer(id)).toBe(true);
      }
      expect(await remaining()).toEqual([]);
    }
  },
  120_000,
);

live(
  "does not adopt or remove another attempt's volume with the same name",
  async () => {
    const owner = randomUUID();
    const name = `orbit-volume-${owner}`;
    const first = { [LABEL_HOME]: owner, [LABEL_PARENT]: owner, [LABEL_ATTEMPT]: "17" };
    const list = (attempt: string) => docker.volumesWithLabel(LABEL_PARENT, owner, owner, attempt);
    try {
      expect(await docker.createVolume(name, first)).toBeNull();
      expect(await list("17")).toEqual([name]);
      for (const different of [{ [LABEL_ATTEMPT]: "18" }, { [LABEL_HOME]: randomUUID() }])
        expect(await docker.createVolume(name, { ...first, ...different })).toMatch(/ownership/);
      expect(await list("18")).toEqual([]);
      expect(await list("17")).toEqual([name]);
    } finally {
      if ((await list("17"))?.includes(name)) expect(await docker.removeVolume(name)).toBe(true);
    }
    expect(await list("17")).toEqual([]);
  },
  60_000,
);

live(
  "recovers interrupted creates without starting them or removing a same-name container from another owner",
  async () => {
    using home = mkdtempDisposableSync(join(tmpdir(), "orbit-container-owner-"));
    const paths = orbitPaths({ ORBIT_HOME: home.path, ORBIT_GPUS: "none" });
    const owner = createHash("sha256").update(realpathSync(home.path)).digest("hex").slice(0, 12);
    const fixture = randomUUID();
    const containers = new Set<string>();
    const cases = ["created", "cancelled", "foreign", "previous", "legacy"] as const;
    const start = () => startDaemon(paths, { port: 0 });
    const records = [];
    expect(await docker.imageExists(image)).toBe(true);
    const first = await start();
    try {
      for (const mode of cases) {
        const run = await first.runs.submit({
          image,
          command: ["false"],
          manual: true,
          network: false,
          resources: { gpus: 0, cpus: 1, memGB: 0.25 },
        });
        expect(run.state).toBe("queued");
        records.push({ mode, run });
      }
    } finally {
      await first.stop();
    }
    const remaining = () => docker.containersWithLabel("orbit.fixture", fixture);
    try {
      const keep: string[] = [];
      const store = new Store(paths.db);
      try {
        for (const { mode, run } of records) {
          const lease = Lease.parse({
            id: `lease-${run.id}`,
            runId: run.id,
            node: paths.node,
            gpuIds: [],
            cpus: 1,
            memGB: 0.25,
            state: "active",
            createdAt: new Date().toISOString(),
            releasedAt: null,
          });
          store.putLease(lease);
          store.putRun({
            ...run,
            lease,
            state: "starting",
            stopRequested: mode === "cancelled" ? "cancel" : null,
          });
          if (mode !== "legacy") store.addEvent(run.id, "docker_prepare", "fixture");
          const attempt = store.addEvent(run.id, "container_start", "fixture");
          const id = execFileSync(
            "docker",
            [
              "create",
              "--pull=never",
              "--name",
              `orbit-${run.id}`,
              "--network=none",
              "--label",
              `orbit.fixture=${fixture}`,
              "--label",
              `${LABEL_HOME}=${mode === "foreign" ? fixture : owner}`,
              "--label",
              `${LABEL_RUN}=${run.id}`,
              ...(mode === "legacy"
                ? []
                : [
                    "--label",
                    `${LABEL_ATTEMPT}=${mode === "previous" ? attempt.seq - 1 : attempt.seq}`,
                  ]),
              "-e",
              "NVIDIA_VISIBLE_DEVICES=void",
              image,
              "false",
            ],
            { encoding: "utf8", timeout: 30_000 },
          ).trim();
          containers.add(id);
          if (mode === "foreign" || mode === "previous") keep.push(id);
        }
      } finally {
        store.close();
      }
      const second = await start();
      try {
        for (const { mode, run } of records) {
          expect(second.runs.get(run.id), mode).toMatchObject({
            state: mode === "cancelled" ? "cancelled" : "lost",
            exitCode: null,
            startedAt: null,
            cleanup: "done",
            lease: { state: "released" },
          });
        }
        expect((await remaining())?.sort()).toEqual(keep.sort());
        for (const id of keep) expect((await docker.inspectContainer(id))?.status).toBe("created");
      } finally {
        await second.stop();
      }
    } finally {
      const ids = await remaining();
      expect(ids).not.toBeNull();
      for (const id of ids ?? []) {
        expect(containers.has(id)).toBe(true);
        expect(await docker.removeContainer(id)).toBe(true);
      }
      expect(await remaining()).toEqual([]);
    }
  },
  180_000,
);
