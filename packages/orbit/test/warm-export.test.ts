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
