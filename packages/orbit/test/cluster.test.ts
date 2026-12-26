// Multi-node building blocks without daemons: bundle hashing and transfer, placement rules, node
// configuration parsing and the dataset registry.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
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
  type RemoteNode,
  remoteAdmission,
  remoteBlocker,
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

  it("keeps the root, directory and file permissions of each uploaded revision", async () => {
    const src = tree("permission-source");
    const alias = join(tmp, "permission-alias");
    const root = join(tmp, "permission-cache");
    symlinkSync(src, alias);
    const changes = [
      ["", 0o755, 0o710],
      ["src", 0o755, 0o700],
      ["a.txt", 0o644, 0o600],
    ] as const;
    for (const [file, before] of changes) chmodSync(join(src, file), before);
    const original = await treeHash(src);
    expect(await treeHash(alias)).toBe(original);
    const previous = await receiveBundle(root, original, packBundle(src));
    for (const [file, before, after] of changes) {
      chmodSync(join(src, file), after);
      const hash = await treeHash(src);
      expect(hash).not.toBe(original);
      const received = await receiveBundle(root, hash, packBundle(alias));
      expect(statSync(join(received, file)).mode & 0o777).toBe(after);
      expect(statSync(join(previous, file)).mode & 0o777).toBe(before);
      chmodSync(join(src, file), before);
    }
  });

  it("tracks links inside the tree without including inode numbers or external aliases", async () => {
    const src = tree("link-source");
    const file = join(src, "a.txt");
    const other = join(src, "src", "alias");
    const initial = await treeHash(src);
    linkSync(file, join(tmp, "unpacked-alias"));
    expect(await treeHash(src)).toBe(initial);
    linkSync(file, other);
    const linked = await treeHash(src);
    const root = join(tmp, "link-cache");
    const received = await receiveBundle(root, linked, packBundle(src));
    expect(statSync(join(received, "src", "alias")).ino).toBe(
      statSync(join(received, "a.txt")).ino,
    );
    rmSync(other);
    copyFileSync(file, other);
    const copied = await treeHash(src);
    expect(copied).not.toBe(linked);
    const copy = await receiveBundle(root, copied, packBundle(src));
    expect(statSync(join(copy, "src", "alias")).ino).not.toBe(statSync(join(copy, "a.txt")).ino);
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

  it("closes unused upload bodies on cache hits and early errors", async () => {
    const src = tree("reused");
    const hash = await treeHash(src);
    const root = join(tmp, "reuse-cache");
    const dest = await receiveBundle(root, hash, packBundle(src));
    const node = new PassThrough();
    expect(await receiveBundle(root, hash, node)).toBe(dest);
    expect(node.destroyed).toBe(true);
    let cancelled = 0;
    const web = () =>
      new ReadableStream<Uint8Array>({
        cancel() {
          cancelled++;
        },
      });
    expect(await receiveBundle(root, hash, web())).toBe(dest);
    await expect(receiveBundle(root, "invalid", web())).rejects.toThrow(/bad bundle hash/);
    expect(cancelled).toBe(2);
    expect(readdirSync(root)).toEqual([hash]);
  });

  it("discards duplicate and invalid uploads containing read-only directories", async () => {
    const src = tree("readonly-source");
    const root = join(tmp, "readonly-cache");
    const external = join(tmp, "external");
    mkdirSync(external);
    writeFileSync(join(external, "keep"), "unchanged");
    symlinkSync(external, join(src, "elsewhere"));
    const protect = (dir: string) => {
      chmodSync(join(dir, "src"), 0o555);
      chmodSync(dir, 0o555);
    };
    protect(src);
    chmodSync(external, 0o555);
    try {
      const hash = await treeHash(src);
      const destination = join(root, hash);
      const results = await Promise.allSettled([
        receiveBundle(root, hash, packBundle(src)),
        receiveBundle(root, hash, packBundle(src)),
      ]);
      expect(results).toEqual(Array(2).fill({ status: "fulfilled", value: destination }));
      await expect(receiveBundle(root, "0".repeat(64), packBundle(src))).rejects.toThrow(
        /mismatch/,
      );
      expect(readdirSync(root)).toEqual([hash]);
      for (const dir of [src, destination]) {
        expect(statSync(dir).mode & 0o777).toBe(0o555);
        expect(statSync(join(dir, "src")).mode & 0o777).toBe(0o555);
      }
      expect(statSync(external).mode & 0o777).toBe(0o555);
      expect(readFileSync(join(external, "keep"), "utf8")).toBe("unchanged");
    } finally {
      chmodSync(external, 0o700);
      const copies = existsSync(root) ? readdirSync(root).map((name) => join(root, name)) : [];
      for (const dir of [src, ...copies]) {
        chmodSync(dir, 0o700);
        if (existsSync(join(dir, "src"))) chmodSync(join(dir, "src"), 0o700);
      }
    }
  });

  it("does not leave tar waiting for a locked Web stream", () => {
    const root = join(tmp, "locked-cache");
    const moduleUrl = new URL("../src/workspace/bundle.ts", import.meta.url).href;
    // A leaked extractor keeps this isolated process alive past the timeout.
    execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import assert from "node:assert/strict";
import { receiveBundle } from ${JSON.stringify(moduleUrl)};
const body = new ReadableStream();
const reader = body.getReader();
await assert.rejects(receiveBundle(process.argv[1], "a".repeat(64), body), /locked/);
reader.releaseLock();`,
        root,
      ],
      { timeout: 5000 },
    );
    expect(existsSync(root)).toBe(false);
  });

  it("settles overlapping extractions without replacing a completed bundle or leaking staging", async () => {
    const src = tree("overlap");
    const hash = await treeHash(src);
    const root = join(tmp, "overlap-cache");
    const a = new PassThrough();
    const b = new PassThrough();
    const first = receiveBundle(root, hash, a);
    const second = receiveBundle(root, hash, b);
    await Promise.all([once(a, "resume"), once(b, "resume")]);
    const archive = execFileSync("tar", ["-czf", "-", "-C", src, "."]);
    a.end(archive);
    const dest = await first;
    const inode = statSync(dest).ino;
    b.end(archive);
    expect(await second).toBe(dest);
    expect(statSync(dest).ino).toBe(inode);
    expect(readdirSync(root)).toEqual([hash]);
  });

  it("preserves a destination replaced by a file during upload", async () => {
    const src = tree("replaced");
    const hash = await treeHash(src);
    const root = join(tmp, "replaced-cache");
    const body = new PassThrough();
    const upload = receiveBundle(root, hash, body);
    await once(body, "resume");
    const dest = join(root, hash);
    writeFileSync(dest, "unrelated");
    body.end(execFileSync("tar", ["-czf", "-", "-C", src, "."]));
    await expect(upload).rejects.toThrow(/real bundle directory/);
    expect(readFileSync(dest, "utf8")).toBe("unrelated");
    expect(readdirSync(root)).toEqual([hash]);
  });

  it("only cleans up the staging directory it created", async () => {
    const root = join(tmp, "moved-staging");
    const body = new PassThrough();
    const upload = receiveBundle(root, "a".repeat(64), body);
    await once(body, "resume");
    const staging = join(root, readdirSync(root)[0] ?? "");
    renameSync(staging, join(tmp, "moved"));
    mkdirSync(staging);
    const replacement = join(staging, "unrelated");
    writeFileSync(replacement, "keep");
    body.destroy(new Error("cancelled transfer"));
    await expect(upload).rejects.toThrow(/cancelled transfer/);
    expect(readFileSync(replacement, "utf8")).toBe("keep");
  });

  it("does not extract into a replacement staging directory", async () => {
    const root = join(tmp, "staging-upload");
    const source = tree("staging-source");
    const bytes = await buffer(packBundle(source));
    const body = new PassThrough();
    const upload = receiveBundle(root, await treeHash(source), body);
    await once(body, "resume");
    const staging = join(root, readdirSync(root)[0] ?? "");
    renameSync(staging, join(tmp, "original-stage"));
    mkdirSync(staging);
    const replacement = join(staging, "a.txt");
    writeFileSync(replacement, "unrelated");
    body.end(bytes);
    await expect(upload).rejects.toThrow();
    expect(readFileSync(replacement, "utf8")).toBe("unrelated");
    expect(readdirSync(staging)).toEqual(["a.txt"]);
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
    const early = new PassThrough();
    const receiving = receiveBundle(root, hash, early);
    early.destroy(new Error("failed before extraction"));
    await expect(receiving).rejects.toThrow(/failed before extraction/);
    expect(readdirSync(root)).toEqual([]);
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
    expect(remoteAdmission(n, [mirror("a"), mirror("b"), mirror("c", "w2")])).toMatchObject({
      leases: [{ runId: "a" }, { runId: "b" }],
    });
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
  const admission = remoteAdmission(n, [pending]);
  if (typeof admission === "string") throw new Error(admission);
  expect(
    allocate(
      spec({ resources: { gpus: 0, cpus: 2, memGB: 1 } }).resources,
      n.resources,
      admission.leases,
    ).ok,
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
    store: { queuedCount: () => 0 },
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
  expect(remoteAdmission(n, [mirror])).toContain("inference concurrency (2/2");
  n.leases = [mirror.lease as Lease];
  expect(remoteAdmission(n, [mirror])).toHaveProperty("leases");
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
  expect(remoteAdmission(n, others)).toHaveProperty("leases");
  expect(remoteAdmission(n, [...others, mirror("new")])).toContain("at most 2 start at once");
  delete n.resources.admission;
  expect(remoteAdmission(n, [...others, mirror("new")])).toHaveProperty("leases");
  n.resources.disk.freeGB = 2;
  expect(remoteAdmission(n, [])).toContain("under 5 GB");
  n.online = false;
  expect(remoteAdmission(n, [])).toBe("offline");
});
