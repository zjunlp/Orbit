// Local worker handlers, bound data paths and real archives. No scheduler or container is started.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import { afterEach, expect, it, vi } from "vitest";
import { createWorkerApp } from "../src/cluster/worker.ts";
import { bindDataDirectory, ensureHome, orbitPaths } from "../src/config/paths.ts";
import { CLUSTER_PREFIX } from "../src/contracts/index.ts";
import { RunService } from "../src/runs/service.ts";
import { Store } from "../src/store/index.ts";
import { packBundle, treeHash } from "../src/workspace/bundle.ts";
import { DatasetRegistry } from "../src/workspace/datasets.ts";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});

async function fixture() {
  const home = mkdtempSync(join(tmpdir(), "orbit-worker-storage-"));
  const unbound = orbitPaths({ ORBIT_HOME: home, ORBIT_NODE: "worker" });
  ensureHome(unbound);
  const paths = bindDataDirectory(unbound);
  const store = new Store(paths.db);
  const runs = new RunService({
    paths,
    store,
    probe: async () => {
      throw new Error("unexpected probe");
    },
  });
  cleanup.push(async () => {
    await runs.stop();
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  const app = createWorkerApp({
    runs,
    datasets: new DatasetRegistry(paths.datasets),
    bundles: paths.bundles,
    token: () => "fixture",
    profiles: async () => [],
  });
  const source = join(home, "source");
  mkdirSync(source);
  writeFileSync(join(source, "main"), "worker code");
  const hash = await treeHash(source);
  const bytes = new Uint8Array(await buffer(packBundle(source)));
  const headers = { authorization: "Bearer fixture" };
  const url = `${CLUSTER_PREFIX}/bundles/${hash}`;
  const head = () => app.request(url, { method: "HEAD", headers });
  const put = (body: RequestInit["body"] = bytes) =>
    app.request(url, { method: "PUT", headers, body, ...{ duplex: "half" } });
  const moved = join(home, "original");
  const swap = () => {
    renameSync(paths.data, moved);
    mkdirSync(paths.data);
  };
  const restore = () => {
    renameSync(paths.data, join(home, "replacement"));
    renameSync(moved, paths.data);
  };
  return { head, put, app, headers, hash, paths, swap, restore, bytes };
}

it("refuses probes, uploads and cached submissions on a replacement data disk", async () => {
  const { app, head, put, headers, hash, paths, swap, restore, bytes } = await fixture();
  expect((await head()).status).toBe(404);
  expect(readdirSync(paths.data)).toEqual([]);
  swap();
  const cancel = vi.fn();
  const unused = new ReadableStream<Uint8Array>(
    {
      cancel,
      pull(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    },
    { highWaterMark: 0 },
  );
  const failed = await put(unused);
  expect(failed.status).toBe(503);
  expect(await failed.text()).toContain("Restore the original data disk");
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(readdirSync(paths.data)).toEqual([]);

  const foreign = join(paths.bundles, hash);
  mkdirSync(foreign, { recursive: true });
  writeFileSync(join(foreign, "main"), "unrelated");
  expect((await head()).status).toBe(503);
  expect((await put()).status).toBe(503);
  const rejected = await app.request(`${CLUSTER_PREFIX}/runs`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      id: "candidate",
      origin: "primary",
      spec: { image: "test", command: ["true"] },
      workspace: hash,
      dockerfile: null,
      agentBundle: null,
      code: null,
    }),
  });
  expect(rejected.status).toBe(503);
  expect(await rejected.text()).toContain("Restore the original data disk");
  expect(readFileSync(join(foreign, "main"), "utf8")).toBe("unrelated");
  expect(existsSync(paths.runs)).toBe(false);
  restore();
  expect((await put()).status).toBe(200);
  expect((await head()).status).toBe(200);
});

it("refuses to publish through a data path replaced during upload", async () => {
  const { put, paths, swap, restore, bytes } = await fixture();
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        swap();
        controller.enqueue(bytes);
        controller.close();
      },
    },
    { highWaterMark: 0 },
  );
  expect((await put(body)).status).toBe(503);
  expect(readdirSync(paths.data)).toEqual([]);
  restore();
  expect((await put()).status).toBe(200);
});
