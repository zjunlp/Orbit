// Real local Docker resources with isolated owners. No pulls or external services.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { orbitPaths } from "../src/config/paths.ts";
import { Lease } from "../src/contracts/index.ts";
import { type StartedDaemon, startDaemon } from "../src/daemon/server.ts";
import {
  containersWithLabel,
  imageId,
  removeContainer,
  removeImage,
  removeVolume,
  snapshotImages,
} from "../src/executor/docker.ts";
import { LABEL_HOME, LABEL_PARENT } from "../src/executor/layout.ts";
import { reconcile } from "../src/runs/reconcile.ts";
import { Store } from "../src/store/index.ts";

it.runIf(process.env.ORBIT_E2E === "1")(
  "removes a native process volume after reopening a linked home by its real path",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "orbit-linked-cleanup-"));
    const home = join(root, "state");
    const alias = join(root, "linked");
    mkdirSync(home);
    symlinkSync(home, alias);
    const testLabel = `orbit.fixture=${randomUUID()}`;
    const release = join(root, "release");
    const volumes = () =>
      execFileSync(
        "docker",
        [
          "volume",
          "ls",
          "--filter",
          `label=${testLabel}`,
          "--format",
          `{{.Name}} {{.Label "${LABEL_HOME}"}} {{.Label "${LABEL_PARENT}"}}`,
        ],
        { encoding: "utf8", timeout: 15_000 },
      ).trim();
    const boot = (path: string) =>
      startDaemon(orbitPaths({ ORBIT_HOME: path, ORBIT_GPUS: "none" }), {
        port: 0,
        tickMs: 200,
        self: [process.execPath, fileURLToPath(new URL("../src/bin.ts", import.meta.url))],
      });
    let daemon: StartedDaemon | undefined;
    let id: string | undefined;
    try {
      daemon = await boot(alias);
      const run = await daemon.runs.submit({
        backend: "process",
        snapshot: false,
        timeoutMin: 1,
        resources: { cpus: 1, memGB: 0.25, gpus: 0 },
        env: { ORBIT_FIXTURE: testLabel, ORBIT_RELEASE: release },
        command: [
          "sh",
          "-ec",
          'docker volume create --label "$ORBIT_FIXTURE"; while [ ! -f "$ORBIT_RELEASE" ]; do sleep 0.1; done',
        ],
      });
      id = run.id;
      await expect
        .poll(volumes, { timeout: 15_000, interval: 250 })
        .toMatch(/^\S+ [a-f0-9]{12} \S+$/);
      expect(volumes().split(" ").at(-1)).toBe(id);
      await daemon.stop();
      daemon = undefined;
      daemon = await boot(home);
      writeFileSync(release, "");
      await expect
        .poll(() => daemon?.runs.get(run.id), { timeout: 45_000, interval: 200 })
        .toMatchObject({ state: "succeeded", cleanup: "done", lease: { state: "released" } });
      expect(volumes()).toBe("");
    } finally {
      writeFileSync(release, "");
      if (id && daemon?.runs.get(id)?.state === "running") await daemon.runs.cancel(id);
      await daemon?.stop();
      for (const line of volumes().split("\n")) {
        const [volume, owner, parent] = line.split(" ");
        if (volume && owner && parent === id) await removeVolume(volume);
      }
      rmSync(root, { recursive: true, force: true });
    }
  },
  90_000,
);

it.runIf(process.env.ORBIT_E2E === "1")(
  "reconciles orphan leases and preserves snapshots and volumes from a second home",
  async () => {
    const home = `orbit-test-${randomUUID()}`;
    const otherHome = `orbit-test-${randomUUID()}`;
    const first = randomUUID();
    const second = randomUUID();
    const absent = randomUUID();
    const images = new Set<string>();
    const volumes = new Set<string>();
    const docker = (...args: string[]) =>
      execFileSync("docker", args, { encoding: "utf8", timeout: 30_000 }).trim();
    const volume = (owner: string) => {
      const name = docker(
        "volume",
        "create",
        "--label",
        `${LABEL_HOME}=${owner}`,
        "--label",
        `${LABEL_PARENT}=${first}`,
      );
      volumes.add(name);
      return name;
    };
    const snapshot = async (parent: string, owner = home) => {
      const container = docker(
        "create",
        "--pull=never",
        "--network=none",
        "--label",
        `${LABEL_HOME}=${owner}`,
        "--label",
        `${LABEL_PARENT}=${parent}`,
        "python:3.12-slim",
        "true",
      );
      try {
        expect(await containersWithLabel(LABEL_PARENT, parent, home)).toEqual(
          owner === home ? [container] : [],
        );
        const id = docker("commit", "--change", "VOLUME /scratch", container);
        images.add(id);
        return id;
      } finally {
        expect(await removeContainer(container)).toBe(true);
      }
    };
    const store = new Store(":memory:");
    try {
      const a = await snapshot(first);
      const b = await snapshot(second);
      const other = await snapshot(randomUUID());
      const anotherHome = await snapshot(first, otherHome);
      expect(await snapshotImages([first], home)).toEqual(new Map([[first, [a]]]));
      const found = await snapshotImages([first, second, absent], home);
      expect(found).toEqual(
        new Map([
          [first, [a]],
          [second, [b]],
          [absent, []],
        ]),
      );
      const ownVolume = volume(home);
      const unrelated = volume(otherHome);
      const bind = mkdtempSync(join(tmpdir(), "orbit-volume-"));
      try {
        writeFileSync(join(bind, "keep"), "record");
        const child = docker(
          "create",
          "--pull=never",
          "--network=none",
          "--mount",
          `type=volume,source=${ownVolume},target=/shared`,
          "--mount",
          `type=bind,source=${bind},target=/record`,
          a,
          "true",
        );
        let scratch: string;
        try {
          const mounts: { Destination: string; Name: string }[] = JSON.parse(
            docker("container", "inspect", "--format", "{{json .Mounts}}", child),
          );
          scratch = mounts.find((m) => m.Destination === "/scratch")?.Name ?? "";
          expect(scratch).toMatch(/^[a-f0-9]{64}$/);
          expect(mounts.find((m) => m.Destination === "/shared")?.Name).toBe(ownVolume);
          expect(docker("volume", "ls", "-q", "--filter", `name=${scratch}`)).toBe(scratch);
        } finally {
          expect(await removeContainer(child)).toBe(true);
        }
        expect(docker("volume", "ls", "-q", "--filter", `name=${scratch}`)).toBe("");
        expect(docker("volume", "ls", "-q", "--filter", `name=${ownVolume}`)).toBe(ownVolume);
        expect(readFileSync(join(bind, "keep"), "utf8")).toBe("record");
      } finally {
        rmSync(bind, { recursive: true, force: true });
      }
      for (const runId of [first, second]) {
        store.putLease(
          Lease.parse({
            id: `lease-${runId}`,
            runId,
            node: "fixture",
            gpuIds: [],
            cpus: 1,
            memGB: 1,
            state: "active",
            createdAt: new Date().toISOString(),
            releasedAt: null,
          }),
        );
      }
      const result = await reconcile({ homeLabel: home, store, active: new Map(), stopped: false });
      expect(result).toMatchObject({ skipped: false, failed: [] });
      expect(result.removed.sort()).toEqual(
        [`volume:${ownVolume}`, `image:${a}`, `image:${b}`].sort(),
      );
      expect(result.released.sort()).toEqual([`lease-${first}`, `lease-${second}`].sort());
      expect(store.activeLeases()).toEqual([]);
      expect(await imageId(a)).toBeNull();
      expect(await imageId(b)).toBeNull();
      expect(
        docker(
          "volume",
          "ls",
          "--filter",
          `label=${LABEL_PARENT}=${first}`,
          "--format",
          "{{.Name}}",
        ),
      ).toBe(unrelated);
      expect(await imageId(other)).toBe(other);
      expect(await imageId(anotherHome)).toBe(anotherHome);
    } finally {
      store.close();
      const removed = await Promise.all([
        ...Array.from(images, removeImage),
        ...Array.from(volumes, removeVolume),
      ]);
      expect(removed.every(Boolean)).toBe(true);
    }
  },
  180_000,
);
