// Real temporary paths and handoff files. Process initiation, Agent and Docker checks are doubles.
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { bindStateHome, orbitPaths, runDirs } from "../src/config/paths.ts";
import { Run } from "../src/contracts/index.ts";
import * as docker from "../src/executor/docker.ts";
import { cleanupProcess, launchProcess } from "../src/executor/process/backend.ts";
import { spawnProcess } from "../src/executor/process/group.ts";
import { Redactor } from "../src/lib/redact.ts";

vi.mock("../src/executor/container/services.ts", () => ({
  cleanupServices: vi.fn(async () => true),
}));
vi.mock("../src/executor/process/group.ts", async (original) => ({
  ...(await original<typeof import("../src/executor/process/group.ts")>()),
  spawnProcess: vi.fn(() => {
    throw new Error("synthetic spawn failure");
  }),
}));
vi.mock("../src/executor/docker.ts", async (original) => ({
  ...(await original<typeof docker>()),
  snapshotImages: vi.fn(async (ids: string[]) => new Map(ids.map((id) => [id, []]))),
}));

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  vi.clearAllMocks();
});

const secret = "synthetic-private-value";
const input = { TEST_KEY: secret };
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "orbit-env-owner-"));
  roots.push(root);
  const paths = bindStateHome(
    orbitPaths({ ORBIT_HOME: join(root, "home"), ORBIT_DATA: join(root, "data") }),
  );
  const at = new Date().toISOString();
  const run = Run.parse({
    id: "native",
    spec: { backend: "process", command: ["true"], auth: "fixture" },
    state: "starting",
    reason: null,
    exitCode: null,
    node: "fixture",
    image: null,
    containerId: null,
    lease: {
      id: "lease",
      runId: "native",
      node: "fixture",
      gpuIds: [],
      cpus: 1,
      memGB: 1,
      state: "active",
      createdAt: at,
      releasedAt: null,
    },
    code: null,
    note: "",
    cleanup: "pending",
    createdAt: at,
    startedAt: null,
    endedAt: null,
  });
  const container = Run.parse({
    ...run,
    spec: { image: "fixture", command: ["true"], passEnv: ["TEST_KEY"] },
  });
  const dirs = runDirs(paths, run.id);
  const event = vi.fn();
  const ctx = {
    paths,
    dirs: () => dirs,
    homeLabel: "fixture",
    store: { addEvent: event },
    active: new Map(),
    shim: ["fixture"],
    mustGet: () => run,
    prepareAgent: async () => ({ secretEnv: input, pathDirs: [], env: {}, mounts: [] }),
    redactor: () => new Redactor([secret]),
    finalize: vi.fn(),
  } as unknown as Parameters<typeof launchProcess>[0];
  const prepare = () => launchProcess(ctx, run, dirs, {});
  const file = join(paths.tmp, `${run.id}.env`);
  return { root, paths, ctx, run, container, dirs, event, prepare, file };
}

it("does not delete an unrelated file named after an unauthenticated process Run", async () => {
  const { ctx, run, paths, file } = fixture();
  mkdirSync(paths.tmp, { mode: 0o700 });
  writeFileSync(file, "preserve", { mode: 0o600 });
  const unauthenticated = Run.parse({ ...run, spec: { backend: "process", command: ["true"] } });
  expect(await cleanupProcess(ctx, unauthenticated)).toBe(true);
  expect(readFileSync(file, "utf8")).toBe("preserve");
});

it("does not require an intact temporary directory for a queued cancellation", async () => {
  const { ctx, run, container, paths, root } = fixture();
  symlinkSync(root, paths.tmp);
  const cancelled = { state: "cancelled", lease: null } as const;
  expect(await cleanupProcess(ctx, { ...run, ...cancelled })).toBe(true);
  expect(docker.clearContainerEnv(paths, { ...container, ...cancelled })).toBe(true);
});

it.each(["home", "tmp"] as const)(
  "refuses writes and cleanup after replacing the %s directory",
  async (kind) => {
    const { ctx, root, paths, file, run, container, prepare } = fixture();
    await prepare();
    const original = readFileSync(file);
    const moved = join(root, "moved");
    renameSync(paths[kind], moved);
    mkdirSync(paths.tmp, { recursive: true, mode: 0o700 });
    writeFileSync(file, original, { mode: 0o600 });
    const start = vi.fn();
    expect(() => docker.writeProcessEnv(paths, "other", input)).toThrow();
    await expect(docker.withContainerEnv(paths, run.id, "main", input, start)).rejects.toThrow();
    expect(start).not.toHaveBeenCalled();
    expect(docker.clearContainerEnv(paths, container)).toBe(false);
    expect(await cleanupProcess(ctx, run)).toBe(false);
    expect(readFileSync(file)).toEqual(original);
    renameSync(paths[kind], join(root, "replacement"));
    renameSync(moved, paths[kind]);
    expect(await cleanupProcess(ctx, run)).toBe(true);
    expect(existsSync(file)).toBe(false);
  },
);

it.each(["home", "tmp"] as const)(
  "stops cleanup if %s becomes a link during Docker startup",
  async (kind) => {
    const { paths, root, container } = fixture();
    const moved = join(root, "moved");
    let file = "";
    await expect(
      docker.withContainerEnv(paths, container.id, "main", input, async (path) => {
        file = path ?? "";
        renameSync(paths[kind], moved);
        symlinkSync(moved, paths[kind]);
      }),
    ).rejects.toThrow();
    expect(docker.clearContainerEnv(paths, container)).toBe(false);
    expect(existsSync(file)).toBe(true);
    rmSync(paths[kind]);
    renameSync(moved, paths[kind]);
    expect(docker.clearContainerEnv(paths, container)).toBe(true);
    expect(existsSync(file)).toBe(false);
  },
);

it.each(["marked", "legacy"])(
  "recovers a %s process input with the original handoff path after restart",
  async (kind) => {
    const { paths, ctx, run, dirs, prepare, file } = fixture();
    await prepare();
    expect(spawnProcess).toHaveBeenCalledOnce();
    expect(statSync(file).mode & 0o777).toBe(0o600);
    for (const name of ["agent.json", "shim.json"]) {
      const record = readFileSync(join(dirs.root, name), "utf8");
      expect(record).not.toContain(secret);
      expect(record).toContain(file);
    }
    const lines = readFileSync(file, "utf8")
      .split("\n")
      .filter((line) => line.includes("="));
    expect(lines).toEqual([`TEST_KEY=${secret}`]);
    if (kind === "legacy") writeFileSync(file, docker.envFileText(input));
    const reopened = { ...ctx, paths: bindStateHome(paths) };
    expect(await cleanupProcess(reopened, run)).toBe(true);
    expect(existsSync(file)).toBe(false);
  },
);

it.each(["hard link", "copied marker", "invalid shim", "unknown credential"])(
  "preserves a process input with %s and reports it without the contents",
  async (kind) => {
    const { ctx, run, root, prepare, file, dirs, event } = fixture();
    await prepare();
    event.mockClear();
    if (kind === "hard link") linkSync(file, join(root, "linked"));
    else if (kind === "copied marker") {
      const moved = join(root, "moved");
      renameSync(file, moved);
      writeFileSync(file, readFileSync(moved), { mode: 0o600 });
    } else if (kind === "invalid shim") {
      writeFileSync(file, docker.envFileText(input));
      writeFileSync(join(dirs.root, "shim.json"), `{${secret}`);
    } else writeFileSync(file, "TEST_KEY=unrelated-value\n");
    const original = readFileSync(file);
    expect(await cleanupProcess(ctx, run)).toBe(false);
    expect(await cleanupProcess(ctx, { ...run, cleanup: "failed" })).toBe(false);
    expect(readFileSync(file)).toEqual(original);
    expect(event).toHaveBeenCalledExactlyOnceWith(
      run.id,
      "cleanup",
      expect.stringContaining("ORBIT_HOME/tmp"),
    );
    expect(JSON.stringify(event.mock.calls)).not.toMatch(/synthetic-private-value|unrelated-value/);
  },
);

it("refuses to overwrite an existing process input or create one without secrets", async () => {
  const { ctx, paths, run, file, prepare } = fixture();
  expect(docker.writeProcessEnv(paths, run.id, {})).toBeNull();
  expect(existsSync(paths.tmp)).toBe(false);
  const existing = await docker.withContainerEnv(paths, run.id, "main", input, async () => {
    writeFileSync(file, "existing", { mode: 0o600 });
    return readFileSync(file, "utf8");
  });
  await prepare();
  expect(spawnProcess).not.toHaveBeenCalled();
  expect(ctx.finalize).toHaveBeenCalledWith(run, "failed", null, expect.stringContaining("EEXIST"));
  expect(readFileSync(file, "utf8")).toBe(existing);
});
