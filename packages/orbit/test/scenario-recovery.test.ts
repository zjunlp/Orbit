// Real files, SQLite and loopback HTTP. Only image pinning is a fixture; no Docker or Run executes.
import {
  chmodSync,
  cpSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type ServerType, serve } from "@hono/node-server";
import { afterEach, expect, it, vi } from "vitest";
import { BenchmarkRegistry } from "../src/bench/registry.ts";
import * as scenarios from "../src/bench/scenarios.ts";
import { BenchService } from "../src/bench/service.ts";
import { createProgram } from "../src/cli/program.ts";
import { OrbitClient } from "../src/client/index.ts";
import { ensureHome, orbitPaths } from "../src/config/paths.ts";
import { type ScenarioCreated, ScenarioDraft } from "../src/contracts/scenarios.ts";
import { type AppDeps, createApp } from "../src/daemon/app.ts";
import { RunService } from "../src/runs/service.ts";
import { Store } from "../src/store/index.ts";

const close: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of close.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});
const token = "scenario-recovery-fixture-token";
const image = `sha256:${"a".repeat(64)}`;
const evidenceFiles = ["benchmark.json", "scenario.json", "runtime.py"] as const;
const example = () =>
  ScenarioDraft.parse({
    version: 1,
    title: "Recover the published practice package",
    image: "synthetic/image-tag",
    tasks: [
      {
        id: "one",
        title: "Read a record",
        instruction: "Save the value as result.json",
        inputs: [{ path: "input.json", content: '{"value":7}' }],
        expected: [{ path: "result.json", format: "json", content: '{"value":7}' }],
      },
    ],
    provenance: { kind: "authored", note: "Explicit development fixture; never executed" },
  });
async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "orbit-scenario-recovery-"));
  close.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = orbitPaths({ ORBIT_HOME: join(root, "home"), ORBIT_DATA: join(root, "data") });
  ensureHome(paths);
  const store = new Store(paths.db);
  close.push(() => store.close());
  const runs = new RunService({ store, paths, probe: vi.fn() });
  await runs.stop();
  close.push(() => runs.stop());
  const registry = new BenchmarkRegistry(paths.benchmarks);
  const bench = new BenchService({
    store,
    paths,
    runs,
    registry,
    self: [process.execPath, fileURLToPath(new URL("../src/bin.ts", import.meta.url))],
  });
  bench.stop();
  close.push(() => bench.stop());
  const execution = vi
    .spyOn(runs, "submit")
    .mockRejectedValue(new Error("Inspection must not submit a Run"));
  const submission = vi
    .spyOn(bench, "submit")
    .mockRejectedValue(new Error("Explicit test stops at calibration admission"));
  const register = vi.spyOn(bench, "register");
  const originalCreate = scenarios.createScenario;
  const pin = vi.fn(async () => image);
  vi.spyOn(scenarios, "createScenario").mockImplementation((paths, input) =>
    originalCreate(paths, input, pin),
  );
  const app = createApp({
    token,
    startedAt: new Date().toISOString(),
    paths,
    runs,
    bench,
    store,
    benchmarks: registry,
    webDir: null,
  } as AppDeps);
  let holdCreate = false;
  const committed = Promise.withResolvers<number>();
  const release = Promise.withResolvers<void>();
  const server = await new Promise<ServerType>((resolve) => {
    const listener = serve(
      {
        hostname: "127.0.0.1",
        port: 0,
        fetch: async (request, env) => {
          const response = await app.fetch(request, env);
          if (
            holdCreate &&
            request.method === "POST" &&
            new URL(request.url).pathname === "/api/v1/bench/scenarios"
          ) {
            holdCreate = false;
            committed.resolve(response.status);
            await release.promise;
          }
          return response;
        },
      },
      () => resolve(listener),
    );
  });
  close.push(async () => {
    release.resolve();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
      if ("closeAllConnections" in server) server.closeAllConnections();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Fixture did not listen");
  const url = `http://127.0.0.1:${address.port}`;
  const client = new OrbitClient({ url, token, pid: process.pid });
  writeFileSync(paths.daemonFile, JSON.stringify(client.info), { mode: 0o600 });
  const request = {
    name: "fixture",
    directory: join(root, "unrelated-directory-name"),
    draft: example(),
    expectedDigest: scenarios.previewScenario({ draft: example() }).digest,
  };
  const create = () => client.scenarioCreate(request);
  const unchanged = () => {
    expect(registry.list()).toEqual([]);
    expect(store.listRuns()).toEqual([]);
    expect(store.listJobs()).toEqual([]);
    expect(execution).not.toHaveBeenCalled();
    expect(submission).not.toHaveBeenCalled();
    expect(register).not.toHaveBeenCalled();
  };
  return {
    root,
    paths,
    store,
    registry,
    bench,
    runs,
    execution,
    submission,
    register,
    pin,
    client,
    url,
    request,
    create,
    unchanged,
    committed,
    release,
    hold: () => {
      holdCreate = true;
    },
  };
}
function post(
  url: string,
  path: string,
  body: unknown,
  authenticated = true,
  signal?: AbortSignal,
) {
  return fetch(`${url}/api/v1${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(authenticated ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
    signal,
  });
}
function snapshot(directory: string) {
  return readdirSync(directory)
    .sort()
    .map((name) => {
      const path = join(directory, name);
      const stat = lstatSync(path, { bigint: true });
      return {
        name,
        ino: stat.ino.toString(),
        mode: stat.mode.toString(),
        mtime: stat.mtimeNs.toString(),
        ctime: stat.ctimeNs.toString(),
        bytes: stat.isFile()
          ? readFileSync(path).toString("base64")
          : stat.isSymbolicLink()
            ? readlinkSync(path)
            : "directory",
      };
    });
}
function changeDefinition(created: ScenarioCreated, patch: Record<string, unknown>) {
  writeFileSync(
    join(created.directory, "benchmark.json"),
    `${JSON.stringify({ ...created.definition, ...patch })}\n`,
  );
}

it("recovers the actual published package after a lost Create response without changing or registering it", async () => {
  const f = await fixture();
  f.hold();
  const abort = new AbortController();
  const sent = post(f.url, "/bench/scenarios", f.request, true, abort.signal);
  expect(await f.committed.promise).toBe(201);
  const before = snapshot(f.request.directory);
  abort.abort();
  await expect(sent).rejects.toThrow();
  f.release.resolve();
  const recovered = await f.client.scenarioInspect({ directory: f.request.directory });
  expect(recovered.scenario).toMatchObject({
    name: f.request.name,
    directory: f.request.directory,
    image,
  });
  expect(recovered.preview.draft.tasks[0]?.expected).toEqual(f.request.draft.tasks[0]?.expected);
  expect(recovered.preview.digest).toBe(recovered.scenario.digest);
  expect(recovered.preview.digest).not.toBe(f.request.expectedDigest);
  expect(recovered.scenario.definition).toMatchObject({
    adapter: "scenario",
    path: f.request.directory,
    config: { digest: recovered.preview.digest },
  });
  expect([...recovered.scenario.files].sort()).toEqual([...evidenceFiles].sort());
  expect(recovered.scenario.nextSteps[0]).toContain("--create-only");
  expect(await f.client.scenarioInspect({ directory: f.request.directory })).toEqual(recovered);
  await expect(f.create()).rejects.toThrow("already exists");
  expect(f.pin).toHaveBeenCalledOnce();
  expect(snapshot(f.request.directory)).toEqual(before);
  f.unchanged();
});

it("requires authentication, disables caching and rejects malformed inspection input before reading", async () => {
  const f = await fixture();
  const created = await f.create();
  expect(
    (await post(f.url, "/bench/scenarios/inspect", { directory: created.directory }, false)).status,
  ).toBe(401);
  const response = await post(f.url, "/bench/scenarios/inspect", { directory: created.directory });
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.json()).toHaveProperty(
    "preview.draft.tasks.0.expected.0.content",
    '{"value":7}',
  );
  for (const body of [
    {},
    { directory: "" },
    { directory: created.directory, name: "guessed" },
    { directory: created.directory, expectedDigest: f.request.expectedDigest },
    { directory: 42 },
  ])
    expect((await post(f.url, "/bench/scenarios/inspect", body)).status).toBe(400);
  f.unchanged();
});

it("provides real CLI JSON and review instructions without creating registration or execution", async () => {
  const f = await fixture();
  const created = await f.create();
  const before = snapshot(created.directory);
  const output = vi.spyOn(console, "log").mockImplementation(() => {});
  const invoke = (...args: string[]) =>
    createProgram({ runDaemon: vi.fn() }, f.paths)
      .exitOverride()
      .parseAsync(["bench", "scenario", "inspect", ...args], { from: "user" });
  await invoke(created.directory, "--json");
  expect(JSON.parse(String(output.mock.calls.at(-1)?.[0]))).toMatchObject({
    scenario: { name: created.name, digest: created.digest },
    preview: { digest: created.digest },
  });
  await invoke(created.directory);
  expect(output.mock.calls.at(-1)?.[0]).toContain(
    "not confirmation of an earlier creation request",
  );
  expect(output.mock.calls.at(-1)?.[0]).toContain("--create-only");
  await expect(invoke(join(f.root, "missing"), "--json")).rejects.toThrow("Cannot inspect");
  expect(existsSync(join(f.root, "missing"))).toBe(false);
  expect(snapshot(created.directory)).toEqual(before);
  expect(f.pin).toHaveBeenCalledOnce();
  f.unchanged();
});

it("supports existing packages without a receipt or README and leaves explicit registration and calibration separate", async () => {
  const f = await fixture();
  const created = await f.create();
  rmSync(join(created.directory, "README.md"));
  const before = snapshot(created.directory);
  const recovered = await f.client.scenarioInspect({ directory: created.directory });
  expect(recovered.scenario.digest).toBe(created.digest);
  expect(snapshot(created.directory)).toEqual(before);
  f.unchanged();
  const registered = await f.client.benchmarkPut(recovered.scenario.definition, {
    createOnly: true,
  });
  expect(registered.name).toBe(created.name);
  expect((await f.client.scenarioDraft(created.name)).digest).toBe(created.digest);
  expect(await f.client.scenarioLatestCalibration(created.name)).toEqual({
    benchmark: created.name,
    digest: created.digest,
    latest: null,
  });
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  await expect(
    f.client.scenarioCalibrate(created.name, { sample: 1, expectedDigest: created.digest }),
  ).rejects.toThrow("Explicit test stops at calibration admission");
  error.mockRestore();
  expect(f.submission).toHaveBeenCalledWith(
    expect.objectContaining({
      benchmark: created.name,
      tasks: ["one"],
      methods: [
        { name: "empty", agent: "empty" },
        { name: "wrong", agent: "empty" },
        { name: "oracle", agent: "oracle" },
      ],
      calibration: { noOracle: [], rescore: true },
    }),
  );
  expect(f.execution).not.toHaveBeenCalled();
  expect(f.store.listJobs()).toEqual([]);
  expect(f.store.listRuns()).toEqual([]);
  expect(snapshot(created.directory)).toEqual(before);
});

it.each([
  { name: "adapter", patch: { adapter: "manifest" } },
  { name: "path", patch: { path: "/different/package" } },
  { name: "digest", patch: { config: { digest: "0".repeat(64) } } },
  { name: "config", patch: { config: { extra: "not allowed" } } },
  { name: "environment", patch: { env: { EXECUTE: "not allowed" } } },
  { name: "secret names", patch: { passEnv: ["PRIVATE_TOKEN"] } },
  { name: "resources", patch: { resources: "/different/resources.json" } },
  { name: "unknown field", patch: { command: ["touch", "not-executed"] } },
])(
  "rejects a package with conflicting $name definition without side effects",
  async ({ patch }) => {
    const f = await fixture();
    const created = await f.create();
    changeDefinition(created, patch);
    const before = snapshot(created.directory);
    const response = await post(f.url, "/bench/scenarios/inspect", {
      directory: created.directory,
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toHaveProperty(
      "error",
      expect.stringContaining("Cannot inspect"),
    );
    expect(snapshot(created.directory)).toEqual(before);
    f.unchanged();
  },
);

it("never executes a custom adapter declared by an untrusted package", async () => {
  const f = await fixture();
  const created = await f.create();
  const marker = join(f.root, "should-not-exist");
  const adapter = join(f.root, "untrusted-adapter");
  writeFileSync(adapter, `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o700 });
  changeDefinition(created, { adapter });
  await expect(f.client.scenarioInspect({ directory: created.directory })).rejects.toThrow(
    "no adapter is executed",
  );
  expect(existsSync(marker)).toBe(false);
  f.unchanged();
});

it.each(["scenario", "runtime", "unpinned image", "malformed UTF-8"])(
  "rejects %s drift in the source package",
  async (kind) => {
    const f = await fixture();
    const created = await f.create();
    if (kind === "runtime")
      writeFileSync(join(created.directory, "runtime.py"), "print('untrusted runtime')\n");
    else if (kind === "malformed UTF-8")
      writeFileSync(join(created.directory, "scenario.json"), Buffer.from([0xff, 0xfe]));
    else {
      const draft = JSON.parse(readFileSync(join(created.directory, "scenario.json"), "utf8"));
      if (kind === "scenario") draft.title = "Different published content";
      else {
        draft.image = "python:3.12-slim";
        changeDefinition(created, {
          config: { digest: scenarios.scenarioDigest(ScenarioDraft.parse(draft)) },
        });
      }
      writeFileSync(join(created.directory, "scenario.json"), JSON.stringify(draft));
    }
    const before = snapshot(created.directory);
    await expect(f.client.scenarioInspect({ directory: created.directory })).rejects.toThrow(
      "Cannot inspect",
    );
    expect(snapshot(created.directory)).toEqual(before);
    f.unchanged();
  },
);

it.each(
  evidenceFiles.flatMap((file) =>
    ["symlink", "hardlink", "directory", "oversized"].map((kind) => ({ file, kind })),
  ),
)(
  "rejects $kind $file without reading linked evidence or changing the package",
  async ({ file, kind }) => {
    const f = await fixture();
    const created = await f.create();
    const target = join(created.directory, file);
    const original = readFileSync(target);
    const outside = join(f.root, `outside-${file}`);
    writeFileSync(outside, original);
    rmSync(target);
    if (kind === "symlink") symlinkSync(outside, target);
    else if (kind === "hardlink") linkSync(outside, target);
    else if (kind === "directory") mkdirSync(target);
    else {
      writeFileSync(target, "");
      truncateSync(target, (file === "scenario.json" ? 4 * 1024 * 1024 : 65536) + 1);
    }
    const before = snapshot(created.directory);
    await expect(f.client.scenarioInspect({ directory: created.directory })).rejects.toThrow(
      "Cannot inspect",
    );
    expect(readFileSync(outside)).toEqual(original);
    expect(snapshot(created.directory)).toEqual(before);
    f.unchanged();
  },
);

it.each([
  "root symlink",
  "ancestor symlink",
  "Orbit home",
  "Orbit data",
  "relative",
  "missing",
  "file",
])("rejects %s as a recovery directory without treating existence as success", async (kind) => {
  const f = await fixture();
  const created = await f.create();
  let directory: string;
  if (kind === "root symlink") {
    directory = join(f.root, "alias");
    symlinkSync(created.directory, directory);
  } else if (kind === "ancestor symlink") {
    const alias = join(f.root, "parent-alias");
    symlinkSync(f.root, alias);
    directory = join(alias, "unrelated-directory-name");
  } else if (kind === "Orbit home" || kind === "Orbit data") {
    directory = join(kind === "Orbit home" ? f.paths.home : f.paths.data, "source-package");
    cpSync(created.directory, directory, { recursive: true });
    changeDefinition({ ...created, directory }, { path: directory });
  } else if (kind === "relative") directory = "relative/source";
  else if (kind === "file") directory = join(created.directory, "scenario.json");
  else directory = join(f.root, "absent-directory");
  await expect(f.client.scenarioInspect({ directory })).rejects.toThrow("Cannot inspect");
  f.unchanged();
});

it("keeps the existing registered root alias compatible while inspection requires a real directory", async () => {
  const f = await fixture();
  const created = await f.create();
  const alias = join(f.root, "registered-alias");
  symlinkSync(created.directory, alias);
  expect(scenarios.readScenario({ path: alias, config: { digest: created.digest } }).digest).toBe(
    created.digest,
  );
  await expect(f.client.scenarioInspect({ directory: alias })).rejects.toThrow("symlink");
  chmodSync(join(created.directory, "scenario.json"), 0o400);
  expect((await f.client.scenarioInspect({ directory: created.directory })).scenario.digest).toBe(
    created.digest,
  );
  f.unchanged();
});

it.each(["empty", "partial"])(
  "refuses an existing %s directory instead of inferring a successful earlier Create",
  async (kind) => {
    const f = await fixture();
    mkdirSync(f.request.directory);
    if (kind === "partial")
      writeFileSync(join(f.request.directory, "scenario.json"), JSON.stringify(example()));
    const before = snapshot(f.request.directory);
    await expect(f.client.scenarioInspect({ directory: f.request.directory })).rejects.toThrow(
      "Cannot inspect",
    );
    await expect(f.create()).rejects.toThrow("already exists");
    expect(snapshot(f.request.directory)).toEqual(before);
    expect(f.pin).not.toHaveBeenCalled();
    f.unchanged();
  },
);

it("accepts bounded JSON at the inclusive byte limits and preserves its exact on-disk bytes", async () => {
  const f = await fixture();
  const created = await f.create();
  for (const [file, limit] of [
    ["benchmark.json", 65536],
    ["scenario.json", 4 * 1024 * 1024],
  ] as const) {
    const path = join(created.directory, file);
    const original = readFileSync(path);
    writeFileSync(path, Buffer.concat([original, Buffer.alloc(limit - original.length, " ")]));
  }
  const before = snapshot(created.directory);
  const inspected = await f.client.scenarioInspect({ directory: created.directory });
  expect(inspected.scenario.digest).toBe(created.digest);
  expect(inspected.preview.draft.tasks[0]?.expected).toEqual(f.request.draft.tasks[0]?.expected);
  expect(snapshot(created.directory)).toEqual(before);
  f.unchanged();
});
