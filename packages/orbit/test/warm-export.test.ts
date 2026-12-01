// Real filesystem, Store and HTTP/CLI paths; synthetic idle Run records, no Docker execution.
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { afterEach, expect, it, vi } from "vitest";
import { BenchmarkRegistry } from "../src/bench/registry.ts";
import { BenchService } from "../src/bench/service.ts";
import { registerWarm } from "../src/cli/warm.ts";
import { OrbitClient } from "../src/client/index.ts";
import { ensureHome, orbitPaths, runDirs } from "../src/config/paths.ts";
import { Run, WarmBundleExportRequest } from "../src/contracts/index.ts";
import { type AppDeps, createApp } from "../src/daemon/app.ts";
import * as bundles from "../src/lib/bundle.ts";
import { RunService } from "../src/runs/service.ts";
import { Store } from "../src/store/index.ts";

const cleanups: (() => void)[] = [];
function unlock(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat?.isDirectory()) return;
  chmodSync(path, 0o700);
  for (const name of readdirSync(path)) unlock(join(path, name));
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "orbit-warm-export-"));
  cleanups.push(() => {
    unlock(root);
    rmSync(root, { recursive: true, force: true });
  });
  const paths = orbitPaths({ ORBIT_HOME: join(root, "home") });
  ensureHome(paths);
  const store = new Store(paths.db);
  cleanups.push(() => store.close());
  const now = new Date().toISOString();
  const run = Run.parse({
    id: "warm-fixture",
    spec: { command: ["true"], image: "fixture", warm: {}, timeoutMin: 10 },
    state: "running",
    reason: null,
    exitCode: null,
    node: paths.node,
    image: "fixture",
    containerId: "synthetic-container",
    lease: null,
    code: null,
    cleanup: "pending",
    note: "",
    createdAt: now,
    startedAt: now,
    endedAt: null,
    warm: {
      startupMs: 1,
      readyAt: now,
      closing: false,
      steps: [
        {
          requestId: "initial",
          command: ["true"],
          index: 0,
          state: "succeeded",
          submittedAt: now,
          startedAt: now,
          endedAt: now,
          exitCode: 0,
          reason: null,
          output: "warm/0000",
        },
      ],
    },
  });
  store.putRun(run);
  const source = join(runDirs(paths, run.id).output, "warm/0000/output/bundle");
  mkdirSync(join(source, "skills"), { recursive: true });
  writeFileSync(join(source, "AGENTS.md"), "Use independent evidence.\n", { mode: 0o600 });
  writeFileSync(join(source, "skills/tool.sh"), "#!/bin/sh\necho tool\n", { mode: 0o751 });
  const runs = new RunService({ store, paths, probe: vi.fn() });
  const registry = new BenchmarkRegistry(paths.benchmarks);
  const bench = new BenchService({ store, paths, runs, registry });
  bench.stop();
  const app = createApp({
    token: "fixture",
    paths,
    runs,
    bench,
    store,
    benchmarks: registry,
    webDir: null,
  } as AppDeps);
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => app.request(url, init));
  const client = new OrbitClient({ url: "http://fixture.test", token: "fixture", pid: 0 });
  const out = join(root, "candidate");
  return { root, paths, source, store, run, runs, client, app, out };
}

it("captures identical bytes and executable bits, seals a separate directory and records its receipt", async () => {
  const f = fixture();
  const original = bundles.inspectBundle(f.source);
  const result = await f.client.exportWarmBundle(f.run.id, "initial", {
    out: f.out,
    expectedDigest: original.digest,
  });
  expect(result).toMatchObject({
    version: 1,
    runId: f.run.id,
    requestId: "initial",
    path: "bundle",
    out: f.out,
    directory: join(f.out, "bundle"),
    bundleDigest: original.digest,
    files: original.files,
    bytes: original.bytes,
  });
  expect(bundles.inspectBundle(result.directory)).toEqual(original);
  expect(JSON.parse(readFileSync(result.manifest, "utf8"))).toEqual(result);
  expect(lstatSync(result.directory).mode & 0o222).toBe(0);
  expect(lstatSync(join(result.directory, "AGENTS.md")).mode & 0o222).toBe(0);
  expect(lstatSync(join(result.directory, "skills/tool.sh")).mode & 0o111).toBe(0o111);
  expect(f.store.events(f.run.id).at(-1)).toMatchObject({
    kind: "warm_export",
    message: expect.stringContaining(result.bundleDigest),
  });
  writeFileSync(join(f.source, "AGENTS.md"), "Changed after export.\n");
  expect(bundles.inspectBundle(result.directory)).toEqual(original);
  await expect(f.client.exportWarmBundle(f.run.id, "initial", { out: f.out })).rejects.toThrow(
    /already exists/,
  );
  await expect(
    f.client.exportWarmBundle(f.run.id, "initial", {
      out: join(f.root, "changed"),
      expectedDigest: original.digest,
    }),
  ).rejects.toThrow(/expectedDigest/);
});

it("exports after confirmed cleanup while retaining completed-step requirements", () => {
  const f = fixture();
  f.store.putRun({
    ...f.run,
    state: "succeeded",
    cleanup: "pending",
    endedAt: new Date().toISOString(),
  });
  expect(() => f.runs.exportWarmBundle(f.run.id, "initial", { out: f.out })).toThrow(
    /confirmed cleanup/,
  );
  f.store.putRun({
    ...f.run,
    state: "succeeded",
    cleanup: "done",
    endedAt: new Date().toISOString(),
  });
  expect(f.runs.exportWarmBundle(f.run.id, "initial", { out: f.out }).files).toBe(2);
});

it.each(["pending", "running", "lost", "failed", "cancelled"] as const)(
  "refuses %s command records",
  (state) => {
    const f = fixture();
    assert(f.run.warm?.steps[0]);
    f.run.warm.steps[0].state = state;
    f.store.putRun(f.run);
    expect(() => f.runs.exportWarmBundle(f.run.id, "initial", { out: f.out })).toThrow(
      /finish|uncertain|successful/,
    );
    expect(existsSync(f.out)).toBe(false);
  },
);

it("refuses active or uncertain later commands even for an earlier successful candidate", () => {
  const f = fixture();
  const first = f.run.warm?.steps[0];
  assert(first && f.run.warm);
  for (const state of ["pending", "running", "lost"] as const) {
    f.run.warm.steps = [
      first,
      { ...first, requestId: "next", index: 1, state, output: "warm/0001" },
    ];
    f.store.putRun(f.run);
    expect(() => f.runs.exportWarmBundle(f.run.id, "initial", { out: f.out })).toThrow(
      /finish|uncertain/,
    );
  }
});

it("rejects symlinks, hard links and paths outside the command output", () => {
  const f = fixture();
  const outside = join(f.root, "outside.md");
  writeFileSync(outside, "private");
  symlinkSync(outside, join(f.source, "linked.md"));
  expect(() => f.runs.exportWarmBundle(f.run.id, "initial", { out: f.out })).toThrow(/symlink/);
  rmSync(join(f.source, "linked.md"));
  linkSync(outside, join(f.source, "linked.md"));
  expect(() => f.runs.exportWarmBundle(f.run.id, "initial", { out: f.out })).toThrow(/hard link/);
  rmSync(join(f.source, "linked.md"));
  symlinkSync(f.root, join(f.source, "other"));
  expect(() =>
    f.runs.exportWarmBundle(f.run.id, "initial", { path: "bundle/other", out: f.out }),
  ).toThrow(/real directory/);
  for (const path of ["../bundle", "/bundle", "bundle/../other", "bundle//other", "bundle\\other"])
    expect(WarmBundleExportRequest.safeParse({ path, out: f.out }).success).toBe(false);
});

it("refuses protected or already existing destinations and nonexistent parent directories", () => {
  const f = fixture();
  for (const out of [join(f.paths.home, "copy"), join(f.paths.data, "copy")])
    expect(() => f.runs.exportWarmBundle(f.run.id, "initial", { out })).toThrow(/outside Orbit/);
  symlinkSync(f.paths.home, join(f.root, "home-link"));
  expect(() =>
    f.runs.exportWarmBundle(f.run.id, "initial", { out: join(f.root, "home-link/copy") }),
  ).toThrow(/outside Orbit/);
  expect(() =>
    f.runs.exportWarmBundle(f.run.id, "initial", { out: join(f.root, "missing/copy") }),
  ).toThrow(/parent must be/);
  mkdirSync(f.out);
  expect(() => f.runs.exportWarmBundle(f.run.id, "initial", { out: f.out })).toThrow(
    /already exists/,
  );
  expect(readdirSync(f.out)).toEqual([]);
});

it("rejects oversized and empty bundles before publishing any copy", () => {
  const f = fixture();
  const large = join(f.source, "large");
  writeFileSync(large, "");
  truncateSync(large, bundles.BUNDLE_MAX_BYTES + 1);
  expect(() => f.runs.exportWarmBundle(f.run.id, "initial", { out: f.out })).toThrow(/64 MiB/);
  rmSync(large);
  mkdirSync(join(f.source, "empty"));
  expect(() =>
    f.runs.exportWarmBundle(f.run.id, "initial", { path: "bundle/empty", out: f.out }),
  ).toThrow(/no files/);
  expect(existsSync(f.out)).toBe(false);
});

it("rejects changing source bytes and removes only its temporary copy", () => {
  const f = fixture();
  const inspect = bundles.inspectBundle;
  vi.spyOn(bundles, "inspectBundle").mockImplementationOnce((path, visit, options) => {
    const result = inspect(path, visit, options);
    writeFileSync(join(f.source, "AGENTS.md"), "Changed during capture.");
    return result;
  });
  expect(() => f.runs.exportWarmBundle(f.run.id, "initial", { out: f.out })).toThrow(
    /changed during capture/,
  );
  expect(existsSync(f.out)).toBe(false);
  expect(readdirSync(f.root).filter((name) => name.startsWith(".orbit-warm-export-"))).toEqual([]);
});

it("does not overwrite an output directory created during capture", () => {
  const f = fixture();
  const inspect = bundles.inspectBundle;
  vi.spyOn(bundles, "inspectBundle").mockImplementationOnce((path, visit, options) => {
    const result = inspect(path, visit, options);
    mkdirSync(f.out);
    writeFileSync(join(f.out, "keep"), "unrelated");
    return result;
  });
  expect(() => f.runs.exportWarmBundle(f.run.id, "initial", { out: f.out })).toThrow(/EEXIST/);
  expect(readFileSync(join(f.out, "keep"), "utf8")).toBe("unrelated");
  expect(readdirSync(f.root).filter((name) => name.startsWith(".orbit-warm-export-"))).toEqual([]);
});

it("preserves a published receipt when an event listener fails", () => {
  const f = fixture();
  const emit = vi.spyOn(f.runs, "emit").mockImplementationOnce(() => {
    throw new Error("fixture listener");
  });
  expect(() => f.runs.exportWarmBundle(f.run.id, "initial", { out: f.out })).toThrow(
    /fixture listener/,
  );
  expect(existsSync(join(f.out, "export.json"))).toBe(true);
  expect(bundles.inspectBundle(join(f.out, "bundle"))).toEqual(bundles.inspectBundle(f.source));
  emit.mockRestore();
  expect(f.runs.recoverWarmBundle(f.run.id, "initial", { out: f.out }).eventSeq).toBe(
    f.store.events(f.run.id).at(-1)?.seq,
  );
});

it("exposes export through the actual CLI and authenticated HTTP route", async () => {
  const f = fixture();
  const original = bundles.inspectBundle(f.source);
  const program = new Command();
  const print = vi.fn();
  registerWarm(program, async () => f.client, print);
  await program.parseAsync(
    [
      "warm",
      "export-bundle",
      f.run.id,
      "initial",
      "--out",
      f.out,
      "--expect-digest",
      original.digest,
      "--json",
    ],
    { from: "user" },
  );
  expect(print).toHaveBeenCalledWith(
    true,
    expect.objectContaining({ bundleDigest: original.digest }),
    expect.any(Function),
  );
  const response = await f.app.request(
    `/api/v1/runs/${f.run.id}/warm/steps/initial/export-bundle`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ out: join(f.root, "denied") }),
    },
  );
  expect(response.status).toBe(401);
  expect(existsSync(join(f.root, "denied"))).toBe(false);
});

it("pages capture history before limiting and preserves legacy text without reading exported files", async () => {
  const f = fixture();
  const receipt = await f.client.exportWarmBundle(f.run.id, "initial", { out: f.out });
  const first = f.store.events(f.run.id).at(-1)?.seq;
  const legacy = f.store.addEvent(f.run.id, "warm_export", "Legacy text; paths are not guessed");
  for (let i = 0; i < 120; i++) f.store.addEvent(f.run.id, "warm", `unrelated ${i}`);
  f.store.addEvent("other-run", "warm_export", JSON.stringify(receipt));
  const last = f.store.addEvent(f.run.id, "warm_export", "{ malformed receipt");
  unlock(f.out);
  rmSync(f.out, { recursive: true });
  const page = await f.client.warmBundleExports(f.run.id, { limit: 2 });
  expect(page.entries.map((entry) => entry.seq)).toEqual([last.seq, legacy.seq]);
  expect(page.entries.map((entry) => entry.receipt)).toEqual([null, null]);
  expect(page.entries[1]?.message).toBe(legacy.message);
  expect(page.nextBefore).toBe(legacy.seq);
  const older = await f.client.warmBundleExports(f.run.id, { limit: 2, before: legacy.seq });
  expect(older.entries).toEqual([
    { seq: first, at: expect.any(String), message: JSON.stringify(receipt), receipt },
  ]);
  expect(older.nextBefore).toBeNull();
  await expect(f.client.warmBundleExports(f.run.id, { limit: 101 })).rejects.toThrow();
  await expect(f.client.warmBundleExports("missing")).rejects.toThrow(/not found/);
});

it("recovers without writing state during later commands, after lost execution and after restart", async () => {
  const f = fixture();
  const receipt = await f.client.exportWarmBundle(f.run.id, "initial", { out: f.out });
  const eventSeq = (await f.client.warmBundleExports(f.run.id)).entries[0]?.seq;
  rmSync(f.source, { recursive: true });
  for (const state of ["running", "lost", "cancelled"] as const) {
    const run = structuredClone(f.run);
    assert(run.warm?.steps[0]);
    run.state = state;
    run.cleanup = state === "running" ? "pending" : "failed";
    run.warm.steps.push({
      ...run.warm.steps[0],
      requestId: "later",
      index: 1,
      state: state === "running" ? "running" : "lost",
    });
    f.store.putRun(run);
    const before = f.store.events(run.id);
    expect(await f.client.recoverWarmBundle(run.id, "initial", { out: f.out, eventSeq })).toEqual({
      receipt,
      eventSeq,
      checkedAt: expect.any(String),
    });
    expect(f.store.getRun(run.id)).toEqual(run);
    expect(f.store.events(run.id)).toEqual(before);
  }
  const restarted = new RunService({ store: f.store, paths: f.paths, probe: vi.fn() });
  expect(restarted.recoverWarmBundle(f.run.id, "initial", { out: f.out }).receipt).toEqual(receipt);
});

it("recovers a published receipt when event persistence fails, without inventing history", async () => {
  const f = fixture();
  vi.spyOn(f.store, "addEvent").mockImplementationOnce(() => {
    throw new Error("fixture event write failed");
  });
  await expect(f.client.exportWarmBundle(f.run.id, "initial", { out: f.out })).rejects.toThrow(
    /event write/,
  );
  expect((await f.client.warmBundleExports(f.run.id)).entries).toEqual([]);
  const recovered = await f.client.recoverWarmBundle(f.run.id, "initial", { out: f.out });
  expect(recovered.eventSeq).toBeNull();
  expect(recovered.receipt.bundleDigest).toBe(bundles.inspectBundle(f.source).digest);
  expect(f.store.events(f.run.id)).toEqual([]);
  await expect(f.client.exportWarmBundle(f.run.id, "initial", { out: f.out })).rejects.toThrow(
    /already exists/,
  );
});

it("binds a receipt to its Run, command, directory and recorded event", async () => {
  const f = fixture();
  const receipt = await f.client.exportWarmBundle(f.run.id, "initial", { out: f.out });
  const eventSeq = (await f.client.warmBundleExports(f.run.id)).entries[0]?.seq;
  chmodSync(receipt.manifest, 0o600);
  for (const changed of [
    { runId: "other" },
    { requestId: "other" },
    {
      out: join(f.root, "other"),
      directory: join(f.root, "other/bundle"),
      manifest: join(f.root, "other/export.json"),
    },
  ]) {
    writeFileSync(receipt.manifest, JSON.stringify({ ...receipt, ...changed }));
    await expect(f.client.recoverWarmBundle(f.run.id, "initial", { out: f.out })).rejects.toThrow(
      /does not match/,
    );
  }
  writeFileSync(
    receipt.manifest,
    JSON.stringify({ ...receipt, capturedAt: "2025-01-01T00:00:00.000Z" }),
  );
  await expect(f.client.recoverWarmBundle(f.run.id, "initial", { out: f.out })).rejects.toThrow(
    /recorded capture event/,
  );
  writeFileSync(receipt.manifest, JSON.stringify(receipt));
  await expect(
    f.client.recoverWarmBundle(f.run.id, "initial", { out: f.out, eventSeq: (eventSeq ?? 0) + 1 }),
  ).rejects.toThrow(/event not found/);
  await expect(f.client.recoverWarmBundle(f.run.id, "missing", { out: f.out })).rejects.toThrow(
    /command not found/,
  );
});

it.each(["bytes", "executable", "extra-file"])(
  "refuses a saved bundle with changed %s",
  async (change) => {
    const f = fixture();
    const receipt = await f.client.exportWarmBundle(f.run.id, "initial", { out: f.out });
    const file = join(receipt.directory, "AGENTS.md");
    if (change === "bytes") {
      chmodSync(file, 0o600);
      writeFileSync(file, "changed candidate");
    }
    if (change === "executable") chmodSync(file, 0o500);
    if (change === "extra-file") {
      chmodSync(receipt.directory, 0o700);
      writeFileSync(join(receipt.directory, "extra"), "extra");
    }
    await expect(f.client.recoverWarmBundle(f.run.id, "initial", { out: f.out })).rejects.toThrow(
      /content differs/,
    );
  },
);

it.each(["files", "bytes"])("checks receipt %s even without an event", async (field) => {
  const f = fixture();
  vi.spyOn(f.store, "addEvent").mockImplementationOnce(() => {
    throw new Error("fixture lost event");
  });
  await expect(f.client.exportWarmBundle(f.run.id, "initial", { out: f.out })).rejects.toThrow();
  const file = join(f.out, "export.json");
  const receipt = JSON.parse(readFileSync(file, "utf8"));
  chmodSync(file, 0o600);
  writeFileSync(file, JSON.stringify({ ...receipt, [field]: receipt[field] + 1 }));
  await expect(f.client.recoverWarmBundle(f.run.id, "initial", { out: f.out })).rejects.toThrow(
    /content differs/,
  );
});

it.each([
  "manifest-link",
  "manifest-hardlink",
  "oversized",
  "directory-link",
  "bundle-link",
  "bundle-hardlink",
])("rejects unsafe recovery with %s", async (kind) => {
  const f = fixture();
  const receipt = await f.client.exportWarmBundle(f.run.id, "initial", { out: f.out });
  unlock(f.out);
  if (kind === "manifest-link") {
    const outside = join(f.root, "outside.json");
    writeFileSync(outside, JSON.stringify(receipt));
    rmSync(receipt.manifest);
    symlinkSync(outside, receipt.manifest);
  } else if (kind === "manifest-hardlink") linkSync(receipt.manifest, join(f.root, "linked.json"));
  else if (kind === "oversized") {
    chmodSync(receipt.manifest, 0o600);
    writeFileSync(receipt.manifest, " ".repeat(33 * 1024));
  } else if (kind === "directory-link") {
    const link = join(f.root, "linked-directory");
    symlinkSync(f.out, link);
    await expect(f.client.recoverWarmBundle(f.run.id, "initial", { out: link })).rejects.toThrow(
      /canonical|symlink/,
    );
    return;
  } else if (kind === "bundle-link") {
    rmSync(receipt.directory, { recursive: true });
    symlinkSync(f.source, receipt.directory);
  } else linkSync(join(receipt.directory, "AGENTS.md"), join(f.root, "linked-agent"));
  await expect(f.client.recoverWarmBundle(f.run.id, "initial", { out: f.out })).rejects.toThrow(
    /link|regular|32 KiB|ELOOP/,
  );
});

it("rejects protected paths and remote Runs, and authenticates both recovery endpoints", async () => {
  const f = fixture();
  await f.client.exportWarmBundle(f.run.id, "initial", { out: f.out });
  await expect(
    f.client.recoverWarmBundle(f.run.id, "initial", { out: `${f.out}/../candidate` }),
  ).rejects.toThrow(/canonical/);
  await expect(
    f.client.recoverWarmBundle(f.run.id, "initial", { out: f.paths.home }),
  ).rejects.toThrow(/outside Orbit/);
  for (const [route, method] of [
    ["exports", "GET"],
    ["steps/initial/recover-bundle", "POST"],
  ]) {
    const response = await f.app.request(`/api/v1/runs/${f.run.id}/warm/${route}`, {
      method,
      ...(method === "POST"
        ? { headers: { "content-type": "application/json" }, body: JSON.stringify({ out: f.out }) }
        : {}),
    });
    expect(response.status).toBe(401);
  }
  f.store.putRun({ ...f.run, remote: true });
  await expect(f.client.warmBundleExports(f.run.id)).rejects.toThrow(/local warm/);
  await expect(f.client.recoverWarmBundle(f.run.id, "initial", { out: f.out })).rejects.toThrow(
    /local warm/,
  );
});

it("lists and recovers through the actual CLI parser and authenticated HTTP", async () => {
  const f = fixture();
  const receipt = await f.client.exportWarmBundle(f.run.id, "initial", { out: f.out });
  for (const args of [
    ["exports", f.run.id, "--limit", "1", "--json"],
    ["recover-bundle", f.run.id, "initial", "--out", f.out, "--json"],
  ]) {
    const program = new Command();
    const print = vi.fn();
    registerWarm(program, async () => f.client, print);
    await program.parseAsync(["warm", ...args], { from: "user" });
    expect(print).toHaveBeenCalledWith(
      true,
      args[0] === "exports"
        ? expect.objectContaining({ entries: [expect.objectContaining({ receipt })] })
        : expect.objectContaining({ receipt, eventSeq: expect.any(Number) }),
      expect.any(Function),
    );
  }
});

it("lists an empty history for a queued warm Run before its first command exists", async () => {
  const f = fixture();
  f.store.putRun({ ...f.run, state: "queued", warm: undefined });
  expect(await f.client.warmBundleExports(f.run.id)).toEqual({ entries: [], nextBefore: null });
});

it("rejects a receipt changed while its bundle is being verified", async () => {
  const f = fixture();
  const receipt = await f.client.exportWarmBundle(f.run.id, "initial", { out: f.out });
  const inspect = bundles.inspectBundle;
  vi.spyOn(bundles, "inspectBundle").mockImplementationOnce((path, visit, options) => {
    chmodSync(receipt.manifest, 0o600);
    writeFileSync(
      receipt.manifest,
      JSON.stringify({ ...receipt, capturedAt: "2025-01-01T00:00:00.000Z" }),
    );
    return inspect(path, visit, options);
  });
  await expect(f.client.recoverWarmBundle(f.run.id, "initial", { out: f.out })).rejects.toThrow(
    /changed during verification/,
  );
});

it("does not expose invalid receipt contents in API errors", async () => {
  const f = fixture();
  const receipt = await f.client.exportWarmBundle(f.run.id, "initial", { out: f.out });
  chmodSync(receipt.manifest, 0o600);
  writeFileSync(receipt.manifest, "sensitive-fixture-value that is not JSON");
  await expect(f.client.recoverWarmBundle(f.run.id, "initial", { out: f.out })).rejects.toThrow(
    "candidate receipt is not a valid Orbit export receipt",
  );
});
