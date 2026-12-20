// Multi-node building blocks without daemons: bundle hashing and transfer, placement rules, node
// configuration parsing and the dataset registry.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { gzipSync } from "node:zlib";
import { afterAll, describe, expect, it } from "vitest";
import { parseDataset } from "../src/cli/cluster.ts";
import { orbitPaths } from "../src/config/paths.ts";
import { SshHost } from "../src/contracts/cluster.ts";
import { type Lease, type NodeResources, type Run, RunSpec } from "../src/contracts/index.ts";
import { inspectBundle } from "../src/lib/bundle.ts";
import { tokenMatches } from "../src/lib/tokens.ts";
import { allocate } from "../src/resources/allocate.ts";
import { filterGpus } from "../src/resources/probe.ts";
import type { RunContext } from "../src/runs/context.ts";
import {
  holdsInference,
  inferenceSlots,
  joinReasons,
  nodeLeases,
  type RemoteNode,
  remoteBlocker,
  remoteStartBlocker,
  startBlocker,
} from "../src/runs/placement.ts";
import { startCheck } from "../src/runs/preflight.ts";
import { packBundle, receiveBundle, treeHash } from "../src/workspace/bundle.ts";
import { DatasetRegistry } from "../src/workspace/datasets.ts";

const tmp = mkdtempSync(join(tmpdir(), "orbit-cluster-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

function tree(name: string): string {
  const d = join(tmp, name);
  mkdirSync(join(d, "src"), { recursive: true });
  writeFileSync(join(d, "a.txt"), "hello\n");
  writeFileSync(join(d, "src", "run.sh"), "#!/bin/sh\necho hi\n");
  chmodSync(join(d, "src", "run.sh"), 0o755);
  symlinkSync("src/run.sh", join(d, "link"));
  return d;
}

describe("bundles", () => {
  it("hashes content, modes and links, not location", async () => {
    const a = tree("a");
    const b = tree("b");
    const h = await treeHash(a);
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(await treeHash(b)).toBe(h);
    chmodSync(join(b, "src", "run.sh"), 0o644);
    expect(await treeHash(b)).not.toBe(h);
    chmodSync(join(b, "src", "run.sh"), 0o755);
    writeFileSync(join(b, "a.txt"), "hello!\n");
    expect(await treeHash(b)).not.toBe(h);
    await expect(treeHash(a, 4)).rejects.toThrow(/exceeds/);
  });

  it("round-trips through tar and refuses content that does not match its hash", async () => {
    const src = tree("c");
    const h = await treeHash(src);
    const root = join(tmp, "cache");
    const dest = await receiveBundle(root, h, packBundle(src));
    expect(dest).toBe(join(root, h));
    expect(readFileSync(join(dest, "a.txt"), "utf8")).toBe("hello\n");
    expect(statSync(join(dest, "src", "run.sh")).mode & 0o100).toBeTruthy();
    // Idempotent: a second upload of the same bundle keeps the first.
    expect(await receiveBundle(root, h, packBundle(src))).toBe(dest);

    const wrong = "0".repeat(64);
    await expect(receiveBundle(root, wrong, packBundle(src))).rejects.toThrow(/mismatch/);
    expect(existsSync(join(root, wrong))).toBe(false);
    await expect(receiveBundle(root, "../x", packBundle(src))).rejects.toThrow(/bad bundle/);
  });

  it("keeps distinct executable masks in separate caches without reusing an old owner-bit entry", async () => {
    const source = join(tmp, "mode-source");
    const root = join(tmp, "mode-cache");
    const body = "#!/bin/sh\nexit 0\n";
    mkdirSync(source);
    writeFileSync(join(source, "skill.sh"), body, { mode: 0o755 });
    chmodSync(join(source, "skill.sh"), 0o755);
    const legacy = createHash("sha256")
      .update(`f "skill.sh" x ${createHash("sha256").update(body).digest("hex")}`)
      .digest("hex");
    const legacyEntry = join(root, legacy);
    mkdirSync(legacyEntry, { recursive: true });
    writeFileSync(join(legacyEntry, "skill.sh"), body, { mode: 0o700 });

    const hash = await treeHash(source);
    expect(hash).not.toBe(legacy);
    const first = await receiveBundle(root, hash, packBundle(source));
    expect(inspectBundle(first).digest).toBe(inspectBundle(source).digest);
    chmodSync(join(source, "skill.sh"), 0o700);
    const privateHash = await treeHash(source);
    expect(privateHash).not.toBe(hash);
    const second = await receiveBundle(root, privateHash, packBundle(source));
    expect(second).not.toBe(first);
    expect(inspectBundle(second).digest).toBe(inspectBundle(source).digest);
    expect(statSync(join(first, "skill.sh")).mode & 0o111).toBe(0o111);
    expect(statSync(join(legacyEntry, "skill.sh")).mode & 0o777).toBe(0o700);
  });

  it("preserves every executable mask through real tar extraction under a restrictive worker umask", async () => {
    const source = join(tmp, "umask-source");
    const root = join(tmp, "umask-cache");
    mkdirSync(source);
    const masks = [0o000, 0o001, 0o010, 0o011, 0o100, 0o101, 0o110, 0o111];
    for (const mode of masks) {
      const file = join(source, `mode-${mode.toString(8)}`);
      writeFileSync(file, "checked bytes\n");
      chmodSync(file, 0o600 | mode);
    }
    const hash = await treeHash(source);
    const moduleUrl = new URL("../src/workspace/bundle.ts", import.meta.url).href;
    execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { packBundle, receiveBundle } from ${JSON.stringify(moduleUrl)};
process.umask(0o077);
await receiveBundle(process.argv[1], process.argv[2], packBundle(process.argv[3]));`,
        root,
        hash,
        source,
      ],
      { stdio: "pipe" },
    );
    const received = join(root, hash);
    expect(inspectBundle(received).digest).toBe(inspectBundle(source).digest);
    for (const mode of masks)
      expect(statSync(join(received, `mode-${mode.toString(8)}`)).mode & 0o111).toBe(mode);
  });

  it("keeps a bundle that is read only after tar has exited", async () => {
    const src = tree("late");
    const h = await treeHash(src);
    const body = packBundle(src);
    // A small tree is packed in milliseconds; Node discards a finished child's unread output.
    await new Promise((r) => setTimeout(r, 300));
    expect(await receiveBundle(join(tmp, "late-cache"), h, body)).toBe(join(tmp, "late-cache", h));
  });

  it("drains delayed archive padding before completing an upload", async () => {
    const src = tree("trailing-padding");
    const hash = await treeHash(src);
    const archive = execFileSync("tar", ["-cf", "-", "-C", src, "."]);
    let drained = false;
    const body = Readable.from(
      (async function* () {
        yield gzipSync(archive);
        await new Promise((resolve) => setTimeout(resolve, 100));
        yield gzipSync(Buffer.alloc(1024));
        drained = true;
      })(),
    );
    const root = join(tmp, "padding-cache");
    expect(await receiveBundle(root, hash, body)).toBe(join(root, hash));
    expect(drained).toBe(true);
  });

  it("aborts oversized compressed uploads and removes staging", async () => {
    const root = join(tmp, "compressed-limit");
    const body = Readable.from([gzipSync("fixture"), Buffer.alloc(700), Buffer.alloc(700)]);
    await expect(receiveBundle(root, "1".repeat(64), body, 1024)).rejects.toThrow(
      /compressed bundle exceeds/,
    );
    expect(body.destroyed).toBe(true);
    expect(readdirSync(root)).toEqual([]);
  });

  it("also rejects oversized sparse trees even when the tar stream fits", async () => {
    const src = tree("sparse");
    const sparse = join(src, "sparse-file");
    writeFileSync(sparse, "");
    truncateSync(sparse, 128 * 1024);
    const archive = execFileSync("tar", ["--sparse", "-czf", "-", "-C", src, "."]);
    const root = join(tmp, "sparse-limit");
    await expect(
      receiveBundle(root, "4".repeat(64), Readable.from([archive]), 32 * 1024),
    ).rejects.toThrow(/bundle exceeds/);
    expect(readdirSync(root)).toEqual([]);
  });

  it("stops compressed expansion during extraction, before hashing, and removes staging", async () => {
    const src = tree("expansion");
    writeFileSync(join(src, "large"), Buffer.alloc(128 * 1024, 97));
    const root = join(tmp, "unpacked-limit");
    const body = packBundle(src);
    await expect(receiveBundle(root, "2".repeat(64), body, 32 * 1024)).rejects.toThrow(
      /unpacked bundle exceeds/,
    );
    expect(body.destroyed).toBe(true);
    expect(readdirSync(root)).toEqual([]);
  });

  it("accepts a bounded Web stream and does not hide upload errors", async () => {
    const src = tree("bounded");
    const hash = await treeHash(src);
    const body = Readable.toWeb(packBundle(src)) as ReadableStream<Uint8Array>;
    const dest = await receiveBundle(join(tmp, "bounded-cache"), hash, body, 32 * 1024);
    expect(await treeHash(dest)).toBe(hash);
    const root = join(tmp, "broken-upload");
    const broken = Readable.from(
      (async function* () {
        yield gzipSync("fixture").subarray(0, 5);
        throw new Error("fixture upload failed");
      })(),
    );
    await expect(receiveBundle(root, "3".repeat(64), broken)).rejects.toThrow(
      /fixture upload failed/,
    );
    expect(readdirSync(root)).toEqual([]);
  });
});

const gpu = (index: number, memGiB = 24) => ({
  index,
  uuid: `GPU-${index}`,
  name: "Test GPU",
  memTotalMiB: memGiB * 1024,
  memUsedMiB: 0,
  utilPct: 0,
  externalMemMiB: 0,
  available: true,
  processes: [],
});

const resources = (n: number): NodeResources => ({
  node: "w1",
  probedAt: "2026-09-30T00:00:00Z",
  gpus: Array.from({ length: n }, (_, i) => gpu(i)),
  gpuError: null,
  devices: [],
  cpu: { count: 16, load1: 0, busy: 0 },
  memory: { totalGB: 64, availableGB: 60 },
  disk: { path: "/", totalGB: 100, freeGB: 50 },
});

const worker = (over: Partial<RemoteNode> = {}): RemoteNode => ({
  name: "w1",
  online: true,
  resources: resources(4),
  leases: [],
  datasets: ["imagenet"],
  profiles: [{ name: "codex", harness: "codex", cli: true }],
  ...over,
});

const spec = (over: Record<string, unknown> = {}) =>
  RunSpec.parse({ command: ["true"], image: "python:3.12-slim", ...over });

describe("remote placement", () => {
  it("accepts a self-contained docker run and explains every rejection", () => {
    expect(remoteBlocker(spec({ resources: { gpus: 2 } }), worker())).toBeNull();
    expect(remoteBlocker(spec({ resources: { node: "w2" } }), worker())).toBe("pinned to w2");
    expect(remoteBlocker(spec(), worker({ resources: null }))).toBe("not reachable yet");
    expect(remoteBlocker(spec({ backend: "process", image: undefined }), worker())).toMatch(
      /process runs/,
    );
    expect(
      remoteBlocker(spec({ mounts: [{ source: "/data/x", target: "/x" }] }), worker()),
    ).toMatch(/host path mount \/data\/x/);
    expect(remoteBlocker(spec({ project: "/repo", snapshot: false }), worker())).toMatch(
      /without snapshot/,
    );
    expect(
      remoteBlocker(
        spec({
          mounts: [
            { dataset: "imagenet", target: "/d" },
            { dataset: "coco", target: "/c" },
          ],
        }),
        worker(),
      ),
    ).toBe("dataset coco not registered there");
    expect(remoteBlocker(spec({ auth: "claude" }), worker())).toMatch(/not configured there/);
    expect(
      remoteBlocker(
        spec({ auth: "codex" }),
        worker({ profiles: [{ name: "codex", harness: "codex", cli: false }] }),
      ),
    ).toBe("codex CLI not installed there");
    expect(remoteBlocker(spec({ resources: { gpus: 8 } }), worker())).toMatch(/needs 8 GPU/);
  });

  it("requires exactly one of source and dataset in a mount", () => {
    expect(() => spec({ mounts: [{ target: "/x" }] })).toThrow();
    expect(() => spec({ mounts: [{ source: "/a", dataset: "b", target: "/x" }] })).toThrow();
  });

  it("counts predicted leases of runs the node has not reported yet", () => {
    const lease = (runId: string): Lease => ({
      id: `l-${runId}`,
      runId,
      node: "w1",
      roles: [],
      gpuIds: ["GPU-0"],
      cpus: 1,
      memGB: 1,
      state: "active",
      createdAt: "2026-09-30T00:00:00Z",
      releasedAt: null,
    });
    const mirror = (id: string, node = "w1") => ({ id, node, lease: lease(id) }) as unknown as Run;
    const n = worker({ leases: [lease("a")] });
    expect(
      nodeLeases(n, [mirror("a"), mirror("b"), mirror("c", "w2")]).map((l) => l.runId),
    ).toEqual(["a", "b"]);
  });

  it("joins reasons per node", () => {
    expect(joinReasons([["w1", "busy"]])).toBe("busy");
    expect(
      joinReasons([
        ["local", "busy"],
        ["w1", "offline"],
      ]),
    ).toBe("local: busy; w1: offline");
  });
});

describe("node configuration", () => {
  it("reads the node name and GPU subset from the environment", () => {
    const p = orbitPaths({ ORBIT_HOME: tmp, ORBIT_NODE: "gpu-a", ORBIT_GPUS: " 0, 2 ," });
    expect(p.node).toBe("gpu-a");
    expect(p.gpus).toEqual(["0", "2"]);
    expect(orbitPaths({ ORBIT_HOME: tmp }).gpus).toBeNull();
    const gs = [gpu(0), gpu(1), gpu(2)];
    expect(filterGpus(gs, ["0", "GPU-2"]).map((g) => g.index)).toEqual([0, 2]);
    expect(filterGpus(gs, null)).toHaveLength(3);
  });

  it("accepts only literal SSH aliases and parses dataset flags", () => {
    expect(SshHost.parse("worker-01")).toBe("worker-01");
    for (const bad of [
      "-p",
      "x y",
      "user@host",
      "host:123",
      "a;echo",
      "x\n",
      "../x",
      "$(echo)",
      "*",
      "",
    ])
      expect(SshHost.safeParse(bad).success).toBe(false);
    expect(parseDataset("imagenet")).toEqual({
      dataset: "imagenet",
      target: "/data/imagenet",
      mode: "ro",
    });
    expect(parseDataset("w:/models/w:rw")).toEqual({
      dataset: "w",
      target: "/models/w",
      mode: "rw",
    });
    expect(() => parseDataset("a:b:x")).toThrow();
  });

  it("checks the bearer token", () => {
    expect(tokenMatches("Bearer orbit-node-abc", "orbit-node-abc")).toBe(true);
    expect(tokenMatches("Bearer orbit-node-abd", "orbit-node-abc")).toBe(false);
    expect(tokenMatches("orbit-node-abc", "orbit-node-abc")).toBe(false);
    expect(tokenMatches(undefined, "orbit-node-abc")).toBe(false);
  });

  it("registers datasets by name with a private file", () => {
    const file = join(tmp, "datasets.json");
    const reg = new DatasetRegistry(file);
    const dir = join(tmp, "data");
    mkdirSync(dir);
    expect(reg.put({ name: "d1", path: dir }).path).toBe(dir);
    expect(reg.path("d1")).toBe(dir);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(() => reg.put({ name: "d2", path: join(tmp, "missing") })).toThrow(/not found/);
    expect(() => reg.put({ name: "d3", path: "relative" })).toThrow();
    expect(reg.remove("d1")).toBe(true);
    expect(reg.list()).toEqual([]);
  });
});

it("does not explain away worker CPU use with an aged lease the worker never reported", () => {
  const n = worker();
  if (!n.resources) throw new Error("missing fixture resources");
  n.resources.cpu.busy = 8;
  const pending = {
    id: "pending",
    node: "w1",
    lease: {
      id: "lease-pending",
      runId: "pending",
      node: "w1",
      roles: [],
      gpuIds: [],
      cpus: 8,
      memGB: 1,
      state: "active",
      releasedAt: null,
      createdAt: new Date(Date.parse(n.resources.probedAt) - 3_600_000).toISOString(),
    },
  } as unknown as Run;
  const leases = nodeLeases(n, [pending]);
  expect(
    allocate(spec({ resources: { gpus: 0, cpus: 2, memGB: 1 } }).resources, n.resources, leases).ok,
  ).toBe(false);
});

it("enforces both limits in preflight and dispatch, charging unreported mirrors through cleanup", async () => {
  const r = resources(0);
  r.admission = {
    starting: 0,
    maxStarting: 2,
    reason: null,
    activeDockerRuns: 3,
    maxConcurrentDockerRuns: 8,
    activeInferenceRuns: 2,
    adaptive: {
      version: 4,
      limit: 8,
      ceiling: 8,
      initial: 8,
      windowSec: 60,
      step: 1,
      inference: { limit: 2, ceiling: 8, initial: 2 },
    },
  };
  const verify = spec({
    tags: { phase: "verify", bench: "swebench-verified" },
    inferenceFree: true,
  });
  const trusted = { spec: verify, inferenceFree: true } as Run;
  const ctx = {
    node: r.node,
    resources: async () => r,
    store: { queuedRuns: () => [] },
  } as unknown as RunContext;
  expect(await startCheck(ctx, verify, true, [])).toMatchObject({
    ok: true,
    warn: true,
    detail: expect.stringContaining("inference concurrency (2/2"),
  });
  expect(startBlocker(r, verify)).toContain("inference concurrency");
  expect(startBlocker(r, verify, trusted)).toBeNull();
  expect(startBlocker(r, verify, { ...trusted, origin: "primary" })).toContain(
    "inference concurrency",
  );
  expect(holdsInference({ ...trusted, remote: true })).toBe(true);
  const process = spec({ image: undefined, backend: "process" });
  expect(startBlocker(r, process)).toBeNull();
  expect(startBlocker(r, { ...process, composeProjects: "concurrent" })).toContain(
    "inference concurrency",
  );
  r.admission.activeDockerRuns = 8;
  expect(startBlocker(r, verify, trusted)).toContain("Docker concurrency");
  r.admission.activeDockerRuns = 3;
  r.admission.activeInferenceRuns = 1;
  const mirror = {
    ...trusted,
    id: "m",
    state: "failed",
    node: r.node,
    lease: { runId: "m", state: "active" },
  } as Run;
  const n = worker({ resources: r });
  expect(remoteStartBlocker(n, [mirror])).toContain("inference concurrency (2/2");
  n.leases = [mirror.lease as Lease];
  expect(remoteStartBlocker(n, [mirror])).toBeNull();
  delete r.admission.activeInferenceRuns;
  expect(inferenceSlots(r)).toBe(-1);
  delete r.admission.activeDockerRuns;
  expect(inferenceSlots(r)).toBe(0);
  delete r.admission.adaptive;
  expect(startBlocker(r, verify)).toBeNull();
});

it("counts unreported preparation once, with explicit legacy and offline behavior", () => {
  const n = worker();
  if (!n.resources) throw new Error("missing fixture resources");
  n.resources.admission = { starting: 1, maxStarting: 2, reason: null };
  const mirror = (id: string, state: Run["state"] = "starting", node = n.name) =>
    ({
      id,
      state,
      node,
      lease: { runId: id, state: "active" },
    }) as Run;
  const known = mirror("known");
  n.leases = [known.lease as Lease];
  const others = [
    known,
    mirror("running", "running"),
    mirror("cleanup", "failed"),
    mirror("other", "starting", "elsewhere"),
  ];
  expect(remoteStartBlocker(n, others)).toBeNull();
  expect(remoteStartBlocker(n, [...others, mirror("new")])).toContain("at most 2 start at once");
  delete n.resources.admission;
  expect(remoteStartBlocker(n, [...others, mirror("new")])).toBeNull();
  n.resources.disk.freeGB = 2;
  expect(remoteStartBlocker(n, [])).toContain("under 5 GB");
  n.online = false;
  expect(remoteStartBlocker(n, [])).toBe("offline");
});
